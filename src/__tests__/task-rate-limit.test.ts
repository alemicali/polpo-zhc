/**
 * Provider rate limits (429) do not burn a task's retries. Seen live (2026-11-30): OpenCode runs on
 * Cloudflare Workers AI failed with "Too Many Requests … rate limiting: inference request per min
 * rate reached (code 3021)"; the error was retryable, the runner retried at once and spent both
 * retries within seconds, so the task failed and blocked its chain.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rmSync, existsSync } from "node:fs";
import {
  RATE_LIMIT_MAX_DELAY_MS, RATE_LIMIT_MAX_RETRIES, classifyCliError, failureKind, isRateLimitError, isRateLimitedResult,
  rateLimitCooldownsOf, rateLimitDelayMs, rateLimitKey, retryAfterMsOf,
} from "@polpo-ai/core";
import { classifyHarnessError } from "../harness/errors.js";
import { runResult } from "../adapters/engine.js";
import { Orchestrator } from "../core/orchestrator.js";
import { InMemoryTaskStore, InMemoryRunStore, createTestAgent } from "./fixtures.js";
import type { Task } from "../core/types.js";

const WORKERS_AI = 'OpenCode: {"name":"APIError","data":{"message":"Too Many Requests: {\\"errors\\":[{\\"message\\":\\"AiError: AiError: rate limiting: inference request per min rate reached (8f3c…)\\",\\"code\\":3021}],\\"success\\":false}","statusCode":429,"isRetryable":true}}';
const WORKERS_AI_UNKNOWN = 'OpenCode: {"name":"APIError","data":{"message":"Too Many Requests: {\\"errors\\":[{\\"message\\":\\"AiError: Unknown error\\",\\"code\\":3021}]}"}}';

describe("rate-limit detection", () => {
  it.each([
    ["Workers AI per-minute limit", WORKERS_AI],
    ["Workers AI unknown error with Too Many Requests", WORKERS_AI_UNKNOWN],
    ["Anthropic 429", 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}'],
    ["OpenAI 429", "429 Rate limit reached for gpt-6 in organization org-x on requests per min (RPM): Limit 500, Used 500"],
    ["Bedrock throttling", "ThrottlingException: Too many tokens, please wait before trying again."],
    ["Vertex quota per minute", "RESOURCE_EXHAUSTED: Quota exceeded for aiplatform.googleapis.com/online_prediction_requests_per_base_model per minute"],
    ["HTTP status", 'AI_APICallError: {"statusCode":429}'],
  ])("%s is a rate limit", (_label, text) => {
    expect(isRateLimitError(text)).toBe(true);
  });

  it.each([
    ["OpenAI billing quota", "429 You exceeded your current quota, please check your plan and billing details (insufficient_quota)"],
    ["402", "API Error: 402 payment required"],
    ["CLI plan usage limit", "Claude AI usage limit reached|1767225600"],
    ["a crash", "ECONNRESET socket hang up"],
    ["a model error", 'API Error: 403 anthropic.claude-sonnet-5-5 is not available for this account'],
    ["a number with 429 in it", "wrote 14290 bytes then crashed"],
  ])("%s is not", (_label, text) => {
    expect(isRateLimitError(text)).toBe(false);
  });

  it("backs off 60s, 120s, 240s … capped at 10 minutes, with at most 20% jitter, never below what the provider asked", () => {
    const zero = () => 0;
    expect([1, 2, 3, 4, 5, 6, 8].map((n) => rateLimitDelayMs(n, { random: zero }))).toEqual([60_000, 120_000, 240_000, 480_000, 600_000, 600_000, 600_000]);
    expect(rateLimitDelayMs(1, { random: () => 0.999 })).toBeLessThanOrEqual(72_000);
    expect(rateLimitDelayMs(1, { random: () => 0.5 })).toBe(66_000);
    expect(rateLimitDelayMs(6, { random: () => 0.999 })).toBe(RATE_LIMIT_MAX_DELAY_MS);
    expect(rateLimitDelayMs(1, { random: zero, retryAfterMs: 90_000 })).toBe(90_000);
    expect(retryAfterMsOf("Rate limited, retry after 30 seconds")).toBe(30_000);
    expect(retryAfterMsOf("Please try again in 2m")).toBe(120_000);
    expect(retryAfterMsOf("no hint")).toBeUndefined();
  });

  it("keys cool-downs on the engine and the model (the task's model override wins)", () => {
    expect(rateLimitKey({ engine: { harness: "opencode", model: "workers-ai/@cf/kimi" } })).toBe("opencode|workers-ai/@cf/kimi");
    expect(rateLimitKey({ model: "anthropic:claude-sonnet-5-5" })).toBe("polpo|anthropic:claude-sonnet-5-5");
    expect(rateLimitKey({ engine: { type: "cli", cli: "codex" } })).toBe("codex-cli|default");
    expect(rateLimitKey({ engine: { harness: "claude-code", model: "a" } }, "b")).toBe("claude-code|b");
  });

  it("labels harness failures (Claude Code, Codex, OpenCode) as rate limited and retryable", () => {
    const f = classifyHarnessError(WORKERS_AI, { harnessName: "OpenCode", provider: "other", providerLabel: "Cloudflare Workers AI" });
    expect(f).toMatchObject({ retryable: true, rateLimited: true, provider: "Cloudflare Workers AI" });
    expect(f.message).toMatch(/^Cloudflare Workers AI: rate limited/);
    expect(classifyHarnessError("API Error: 429 rate_limit_error", { harnessName: "Claude Code", provider: "anthropic" })).toMatchObject({ rateLimited: true, provider: "Anthropic" });
    expect(classifyHarnessError("stream error: 429 Too Many Requests", { harnessName: "Codex", provider: "openai" })).toMatchObject({ rateLimited: true, provider: "OpenAI" });
    // not a rate limit: unchanged
    expect(classifyHarnessError("ECONNRESET", { harnessName: "OpenCode" })).toEqual({ message: "OpenCode: ECONNRESET", retryable: true });
    expect(classifyHarnessError("API Error: 402 payment required", { harnessName: "Claude Code", provider: "anthropic" }).retryable).toBe(false);
  });

  it("labels CLI and Polpo engine failures; a plan's usage limit stays non-retryable", () => {
    expect(classifyCliError("claude", "API Error: 429 Too Many Requests")).toMatchObject({ kind: "rate-limit", retryable: true, rateLimited: true });
    expect(classifyCliError("claude", "Claude AI usage limit reached|1767225600")).toMatchObject({ kind: "usage-limit", retryable: false });
    const r = runResult([{ role: "assistant", stopReason: "error", errorMessage: "429 status code (no body): Too Many Requests" }]);
    expect(r).toMatchObject({ exitCode: 1, rateLimited: true });
    expect(runResult([{ role: "assistant", stopReason: "error", errorMessage: "500 Internal Server Error" }]).rateLimited).toBeUndefined();
  });

  it("recognises a rate-limited result by its flag or its error, never a non-retryable or successful one", () => {
    expect(isRateLimitedResult({ exitCode: 1, stderr: "x", rateLimited: true })).toBe(true);
    expect(isRateLimitedResult({ exitCode: 1, stderr: WORKERS_AI })).toBe(true);
    expect(isRateLimitedResult({ exitCode: 1, stderr: WORKERS_AI, retryable: false })).toBe(false);
    expect(isRateLimitedResult({ exitCode: 0, stderr: WORKERS_AI })).toBe(false);
    expect(failureKind("Rate limited by Cloudflare Workers AI 9 times in a row: gave up")).toBe("rate_limit");
  });

  it("cool-downs: the latest retryAt per key among waiting tasks", () => {
    const now = Date.now();
    const at = (ms: number) => new Date(now + ms).toISOString();
    const rl = (ms: number, key?: string) => ({ retries: 1, retryAt: at(ms), provider: "p", at: at(0), ...(key ? { key } : {}) });
    const m = rateLimitCooldownsOf([
      { id: "a", status: "pending", rateLimit: rl(60_000, "k") },
      { id: "b", status: "pending", rateLimit: rl(120_000, "k") },
      { id: "c", status: "pending", rateLimit: rl(-1_000, "k2") },
      { id: "d", status: "in_progress", rateLimit: rl(60_000, "k3") },
      { id: "e", status: "pending", rateLimit: rl(30_000) },
    ], now);
    expect([...m.keys()].sort()).toEqual(["k", "task:e"]);
    expect(m.get("k")).toBe(now + 120_000);
  });
});

describe("rate-limit text on the MCP surfaces", () => {
  it("polpo_tasks_list / polpo_task_get say who rate limited it and when it runs again", async () => {
    const { rateLimitText, taskLine } = await import("../server/mcp-server/tasks.js");
    const rateLimit = { retries: 3, retryAt: new Date(Date.now() + 240_000).toISOString(), provider: "Cloudflare Workers AI", at: new Date().toISOString() };
    expect(rateLimitText({ status: "pending", rateLimit })).toBe(`rate limited by Cloudflare Workers AI, retry at ${rateLimit.retryAt} (3/${RATE_LIMIT_MAX_RETRIES}, not counted as a retry)`);
    expect(taskLine({ id: "t1", title: "Upload", status: "pending", rateLimit })).toContain("· rate limited by Cloudflare Workers AI");
    expect(rateLimitText({ status: "in_progress", rateLimit })).toBe("");
  });
});

const WORK_DIR = "/tmp/polpo-test-rate-limit";

describe("a rate-limited run waits instead of burning a retry", () => {
  let store: InMemoryTaskStore;
  let runStore: InMemoryRunStore;
  let orchestrator: Orchestrator;
  let spawned: Array<{ taskId: string; runId: string }>;

  beforeEach(async () => {
    store = new InMemoryTaskStore();
    runStore = new InMemoryRunStore();
    spawned = [];
    orchestrator = new Orchestrator({
      workDir: WORK_DIR,
      store,
      runStore,
      spawner: {
        spawn: async (config: { taskId: string; runId: string }) => {
          spawned.push({ taskId: config.taskId, runId: config.runId });
          return { pid: 4242, configPath: "/tmp/run.json" };
        },
        isAlive: () => true,
        kill: () => {},
      } as never,
      assessFn: async () => ({ passed: true, checks: [], metrics: [], timestamp: new Date().toISOString() }),
    });
    await orchestrator.initInteractive("test-project", {
      name: "team",
      agents: [
        createTestAgent({ name: "kimi", engine: { harness: "opencode", model: "workers-ai/@cf/kimi" } as never }),
        createTestAgent({ name: "kimi-2", engine: { harness: "opencode", model: "workers-ai/@cf/kimi" } as never }),
        createTestAgent({ name: "other", engine: { harness: "opencode", model: "workers-ai/@cf/qwen" } as never }),
      ],
    });
  });

  afterEach(() => {
    if (existsSync(WORK_DIR)) rmSync(WORK_DIR, { recursive: true, force: true });
  });

  async function finishRun(runId: string, result: { exitCode: number; stderr: string; rateLimited?: boolean; rateLimitProvider?: string }): Promise<void> {
    const run = (await runStore.getRun(runId))!;
    await runStore.upsertRun({ ...run, status: result.exitCode === 0 ? "completed" : "failed", result: { stdout: "", duration: 10, ...result } });
  }

  async function tickUntil(check: () => Promise<boolean>, max = 50): Promise<void> {
    for (let i = 0; i < max; i++) {
      await orchestrator.tick();
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`condition never reached (tasks: ${(await store.getAllTasks()).map((t) => `${t.title}:${t.status}`).join(", ")})`);
  }

  const get = async (id: string) => (await store.getTask(id))!;
  /** Make a waiting task due now (as if its retryAt had passed). */
  const due = async (t: Task) => {
    const cur = await get(t.id);
    await store.updateTask(t.id, { rateLimit: { ...cur.rateLimit!, retryAt: new Date(Date.now() - 1000).toISOString() } });
  };

  it("goes back to pending with a retryAt, no retry counted, not started before it, then runs again", async () => {
    const task = await orchestrator.addTask({ title: "Upload 05.4", description: "Upload it", assignTo: "kimi", maxRetries: 2 });
    const events: Array<{ provider: string; attempt: number; delayMs: number }> = [];
    orchestrator.on("task:rate-limited", (e) => events.push(e));

    await orchestrator.tick();
    expect(spawned).toHaveLength(1);
    await finishRun(spawned[0]!.runId, { exitCode: 1, stderr: `Cloudflare Workers AI: rate limited — ${WORKERS_AI}`, rateLimited: true, rateLimitProvider: "Cloudflare Workers AI" });

    await tickUntil(async () => !!(await get(task.id)).rateLimit && (await get(task.id)).status === "pending");
    const t = await get(task.id);
    expect(t.retries).toBe(0);
    expect(t.rateLimit).toMatchObject({ retries: 1, provider: "Cloudflare Workers AI", key: "opencode|workers-ai/@cf/kimi" });
    const wait = Date.parse(t.rateLimit!.retryAt) - Date.now();
    expect(wait).toBeGreaterThan(50_000);
    expect(wait).toBeLessThanOrEqual(72_000);
    expect(events).toEqual([expect.objectContaining({ provider: "Cloudflare Workers AI", attempt: 1, maxAttempts: RATE_LIMIT_MAX_RETRIES })]);

    // waiting: not started, and not a deadlock (not force-failed)
    for (let i = 0; i < 3; i++) await orchestrator.tick();
    expect(spawned).toHaveLength(1);
    expect((await get(task.id)).status).toBe("pending");

    await due(task);
    await orchestrator.tick();
    expect(spawned).toHaveLength(2);

    // a run that is not rate limited ends the streak
    await finishRun(spawned[1]!.runId, { exitCode: 0, stderr: "" });
    await tickUntil(async () => (await get(task.id)).status === "done");
    expect((await get(task.id)).rateLimit).toBeUndefined();
    expect((await get(task.id)).retries).toBe(0);
  });

  it("recognises a rate limit in an unlabelled error (Polpo's engine) and doubles the wait", async () => {
    const task = await orchestrator.addTask({ title: "QA 06.1", description: "Check it", assignTo: "kimi" });
    await orchestrator.tick();
    await finishRun(spawned[0]!.runId, { exitCode: 1, stderr: "Model error: 429 Too Many Requests" });
    await tickUntil(async () => !!(await get(task.id)).rateLimit);
    await due(task);
    await orchestrator.tick();
    expect(spawned).toHaveLength(2);
    await finishRun(spawned[1]!.runId, { exitCode: 1, stderr: "Model error: 429 Too Many Requests" });
    await tickUntil(async () => (await get(task.id)).rateLimit?.retries === 2 && (await get(task.id)).status === "pending");
    const t = await get(task.id);
    expect(t.retries).toBe(0);
    const wait = Date.parse(t.rateLimit!.retryAt) - Date.now();
    expect(wait).toBeGreaterThan(110_000);
    expect(t.rateLimit!.provider).toBe("workers-ai");
  });

  it(`fails with a clear message after ${RATE_LIMIT_MAX_RETRIES} rate limits in a row`, async () => {
    const task = await orchestrator.addTask({ title: "Fix 06.6b", description: "Fix it", assignTo: "kimi", maxRetries: 2 });
    await store.updateTask(task.id, { rateLimit: { retries: RATE_LIMIT_MAX_RETRIES, retryAt: new Date(Date.now() - 1000).toISOString(), provider: "Cloudflare Workers AI", at: new Date().toISOString() } });
    await orchestrator.tick();
    expect(spawned).toHaveLength(1);
    await finishRun(spawned[0]!.runId, { exitCode: 1, stderr: WORKERS_AI, rateLimited: true, rateLimitProvider: "Cloudflare Workers AI" });
    await tickUntil(async () => (await get(task.id)).status === "failed");
    const t = await get(task.id);
    expect(t.retries).toBe(0);
    expect(t.rateLimit).toBeUndefined();
    expect(t.result).toMatchObject({ retryable: false });
    expect(t.result!.stderr).toMatch(/^Rate limited by Cloudflare Workers AI 9 times in a row: gave up/);

    // a person's retry starts afresh
    await orchestrator.retryTask(task.id);
    expect((await get(task.id)).status).toBe("pending");
  });

  it("holds new runs on the same engine and model while one of its tasks waits (others run)", async () => {
    const a = await orchestrator.addTask({ title: "A", description: "a", assignTo: "kimi" });
    await orchestrator.tick();
    await finishRun(spawned[0]!.runId, { exitCode: 1, stderr: WORKERS_AI, rateLimited: true, rateLimitProvider: "Cloudflare Workers AI" });
    await tickUntil(async () => !!(await get(a.id)).rateLimit);

    const b = await orchestrator.addTask({ title: "B", description: "b", assignTo: "kimi-2" });
    const c = await orchestrator.addTask({ title: "C", description: "c", assignTo: "other" });
    await orchestrator.tick();
    expect(spawned.map((s) => s.taskId)).toEqual([a.id, c.id]);
    expect((await get(b.id)).status).toBe("pending");

    // the cool-down ends with the wait: both start
    await due(a);
    await orchestrator.tick();
    expect(spawned.map((s) => s.taskId).sort()).toEqual([a.id, a.id, b.id, c.id].sort());
  });
});
