import { describe, expect, test } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTaskTokenEvents } from "../stores/file-token-usage-store.js";

describe("task token usage history", () => {
  test("converts cumulative activity snapshots into non-duplicated deltas", async () => {
    const root = await mkdtemp(join(tmpdir(), "polpo-token-history-"));
    const logs = join(root, "logs");
    await mkdir(logs, { recursive: true });
    await writeFile(join(logs, "run-test.jsonl"), [
      JSON.stringify({ ts: "2026-07-01T10:00:00.000Z", event: "activity", data: { totalTokens: 0 } }),
      JSON.stringify({ ts: "2026-07-01T10:01:00.000Z", event: "activity", data: { totalTokens: 100 } }),
      JSON.stringify({ ts: "2026-07-01T10:02:00.000Z", event: "activity", data: { totalTokens: 100 } }),
      JSON.stringify({ ts: "2026-07-01T10:03:00.000Z", event: "activity", data: { totalTokens: 250 } }),
      "",
    ].join("\n"));

    try {
      expect(await readTaskTokenEvents(root)).toEqual([
        { timestamp: "2026-07-01T10:01:00.000Z", totalTokens: 100 },
        { timestamp: "2026-07-01T10:03:00.000Z", totalTokens: 150 },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test("many logs and concurrent callers: one shared scan reads every log, a few at a time", async () => {
    const root = await mkdtemp(join(tmpdir(), "polpo-token-history-"));
    const logs = join(root, "logs");
    await mkdir(logs, { recursive: true });
    for (let i = 0; i < 40; i++) {
      await writeFile(join(logs, `run-${i}.jsonl`), JSON.stringify({ ts: `2026-07-01T10:00:${String(i).padStart(2, "0")}.000Z`, event: "activity", data: { totalTokens: 10 } }) + "\n");
    }
    try {
      const first = readTaskTokenEvents(root);
      expect(readTaskTokenEvents(root)).toBe(first);
      expect((await first).length).toBe(40);
      expect((await readTaskTokenEvents(root)).length).toBe(40);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("GET /token-usage: range and taskId", () => {
  test("honors range (1h included), filters by task, and refuses an unknown range", async () => {
    const { tokenUsageRoutes } = await import("../server/routes/token-usage.js");
    const { FileTokenUsageStore } = await import("../stores/file-token-usage-store.js");
    const root = await mkdtemp(join(tmpdir(), "polpo-token-route-"));
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const MIN = 60_000;
    try {
      const store = new FileTokenUsageStore(root);
      const rec = (o: Record<string, unknown>) => ({ inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 10, cost: 0.01, ...o }) as any;
      await store.record(rec({ timestamp: ago(10 * MIN), source: "agent_harness", sessionId: "task-a", cost: 0.05 }));
      await store.record(rec({ timestamp: ago(3 * 60 * MIN), source: "agent_harness", sessionId: "task-a", cost: 0.02 }));
      await store.record(rec({ timestamp: ago(5 * MIN), source: "agent_harness", sessionId: "task-b", cost: 0.1 }));
      await store.record(rec({ timestamp: ago(5 * MIN), source: "agent_chat", sessionId: "chat-1", cost: 0.3 }));
      const logs = join(root, "logs");
      await mkdir(logs, { recursive: true });
      const runLog = (taskId: string, at: number, total: number) => [
        JSON.stringify({ _run: true, runId: `r-${taskId}`, taskId, agentName: "ada", startedAt: ago(at) }),
        JSON.stringify({ ts: ago(at), event: "activity", data: { totalTokens: total } }), "",
      ].join("\n");
      await writeFile(join(logs, "run-r-task-a.jsonl"), runLog("task-a", 10 * MIN, 500));
      await writeFile(join(logs, "run-r-task-b.jsonl"), runLog("task-b", 5 * MIN, 900));
      const app = tokenUsageRoutes(() => root, () => ({ getActiveRuns: async () => [], getTerminalRuns: async () => [] }) as any);
      const get = async (q: string) => { const r = await app.request(`/?${q}`); return { status: r.status, body: await r.json() as any }; };

      const all7d = (await get("")).body.data;
      expect(all7d).toMatchObject({ range: "7d", harnessCost: 0.17, taskTokens: 1400, calls: 4 });
      expect(all7d.cost).toBeCloseTo(0.47);

      const taskA = (await get("taskId=task-a")).body.data;
      // the harness records' split counts (their total is in taskTokens, never twice)
      expect(taskA).toMatchObject({ range: "7d", taskId: "task-a", taskTokens: 500, totalTokens: 500, calls: 2, inputTokens: 20 });
      expect(taskA.harnessCost).toBeCloseTo(0.07);
      expect(taskA.cost).toBeCloseTo(0.07);

      const taskA1h = (await get("taskId=task-a&range=1h")).body.data;
      expect(taskA1h).toMatchObject({ range: "1h", taskTokens: 500, calls: 1, harnessCost: 0.05 });

      expect(all7d).toMatchObject({ inputTokens: 40, totalTokens: 1410 });

      const bad = await get("range=1y");
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatch(/1h, today, yesterday, 24h, 7d, 30d, all/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a harness run's usage split (from the AI SDK finish usage) shows in the per-task view", async () => {
    const { tokenUsageRoutes } = await import("../server/routes/token-usage.js");
    const { FileTokenUsageStore } = await import("../stores/file-token-usage-store.js");
    const { mapUsage } = await import("../harness/sdk.js");
    const root = await mkdtemp(join(tmpdir(), "polpo-token-harness-"));
    try {
      // the finish part's totalUsage, as the AI SDK stream gives it (a live Claude Code turn on Bedrock)
      const u = mapUsage({
        inputTokens: 185_554, outputTokens: 335, totalTokens: 185_889,
        inputTokenDetails: { noCacheTokens: 18, cacheReadTokens: 138_849, cacheWriteTokens: 46_687 },
        outputTokenDetails: { textTokens: 335, reasoningTokens: 0 },
      });
      expect(u).toEqual({ inputTokens: 185_554, outputTokens: 335, cacheReadTokens: 138_849, cacheWriteTokens: 46_687, totalTokens: 185_889 });
      // the provider-level shape maps to the same numbers
      expect(mapUsage({
        inputTokens: { total: 185_554, noCache: 18, cacheRead: 138_849, cacheWrite: 46_687 },
        outputTokens: { total: 335, text: 335, reasoning: 0 },
      })).toEqual(u);
      await new FileTokenUsageStore(root).record({
        timestamp: new Date().toISOString(), source: "agent_harness", provider: "claude-code", model: "haiku", sessionId: "task-x", ...u, cost: 0.0739,
      } as any);
      const app = tokenUsageRoutes(() => root, () => ({ getActiveRuns: async () => [], getTerminalRuns: async () => [{ taskId: "task-x", updatedAt: new Date().toISOString(), activity: { totalTokens: 185_889 } }] }) as any);
      const data = ((await (await app.request("/?taskId=task-x&range=1h")).json()) as any).data;
      expect(data).toMatchObject({
        taskId: "task-x", inputTokens: 185_554, outputTokens: 335, cacheReadTokens: 138_849, cacheWriteTokens: 46_687,
        totalTokens: 185_889, taskTokens: 185_889, calls: 1,
      });
      expect(data.cost).toBeCloseTo(0.0739);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("yesterday: a closed window", () => {
  test("core range: from yesterday's local midnight to today's (exclusive); the other ranges run to now", async () => {
    const { tokenUsageRangeStart, tokenUsageRangeEnd, tokenUsageWindow, inTokenUsageWindow, TOKEN_USAGE_RANGES } = await import("@polpo-ai/core/token-usage");
    const now = new Date(2026, 11, 6, 15, 30).getTime();
    const today = new Date(2026, 11, 6).getTime();
    const yesterday = new Date(2026, 11, 5).getTime();
    expect(TOKEN_USAGE_RANGES).toContain("yesterday");
    expect(tokenUsageRangeStart("yesterday", now)).toBe(yesterday);
    expect(tokenUsageRangeEnd("yesterday", now)).toBe(today);
    expect(tokenUsageWindow("yesterday", now)).toEqual({ start: yesterday, end: today });
    // the existing ranges are unchanged: no end
    expect(tokenUsageWindow("today", now)).toEqual({ start: today });
    expect(tokenUsageWindow("7d", now)).toEqual({ start: now - 7 * 86_400_000 });
    const w = tokenUsageWindow("yesterday", now);
    expect(inTokenUsageWindow(yesterday, w)).toBe(true);
    expect(inTokenUsageWindow(today - 1, w)).toBe(true);
    expect(inTokenUsageWindow(today, w)).toBe(false);
    expect(inTokenUsageWindow(yesterday - 1, w)).toBe(false);
  });

  test("GET /token-usage: range=yesterday and explicit since/until count only that window", async () => {
    const { tokenUsageRoutes } = await import("../server/routes/token-usage.js");
    const { FileTokenUsageStore } = await import("../stores/file-token-usage-store.js");
    const root = await mkdtemp(join(tmpdir(), "polpo-token-yesterday-"));
    try {
      const store = new FileTokenUsageStore(root);
      const rec = (timestamp: string, cost: number) => ({ timestamp, source: "agent_chat", inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1, cost }) as any;
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
      const at = (base: Date, ms: number) => new Date(base.getTime() + ms).toISOString();
      await store.record(rec(at(yesterday, -1), 1)); // the day before yesterday, 23:59:59.999
      await store.record(rec(at(yesterday, 0), 2)); // yesterday 00:00
      await store.record(rec(at(today, -1), 4)); // yesterday 23:59:59.999
      await store.record(rec(at(today, 0), 8)); // today 00:00
      const app = tokenUsageRoutes(() => root, () => ({ getActiveRuns: async () => [], getTerminalRuns: async () => [] }) as any);
      const get = async (q: string) => { const r = await app.request(`/?${q}`); return { status: r.status, body: await r.json() as any }; };

      const y = (await get("range=yesterday")).body.data;
      expect(y).toMatchObject({ range: "yesterday", calls: 2, since: yesterday.toISOString(), until: today.toISOString() });
      expect(y.cost).toBeCloseTo(6);
      // today keeps running to now (no end)
      const t = (await get("range=today")).body.data;
      expect(t).toMatchObject({ calls: 1, since: today.toISOString() });
      expect(t.until).toBeUndefined();

      // the viewer's own bounds win over the server's calendar day
      const pinned = (await get(`range=yesterday&since=${at(yesterday, -1)}&until=${at(yesterday, 1)}`)).body.data;
      expect(pinned).toMatchObject({ calls: 2 });
      expect(pinned.cost).toBeCloseTo(3);

      expect((await get("range=yesterday&since=nope")).status).toBe(400);
      expect((await get(`since=${today.toISOString()}&until=${yesterday.toISOString()}`)).status).toBe(400);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("task list filter: updatedBefore / createdBefore close the window", () => {
  test("taskMatchesFilter keeps [since, before)", async () => {
    const { taskMatchesFilter } = await import("@polpo-ai/core/task-facets");
    const task = (updatedAt: string, createdAt = updatedAt) => ({ id: "t", status: "done", updatedAt, createdAt }) as any;
    const f = { updatedSince: "2026-12-05T00:00:00.000Z", updatedBefore: "2026-12-06T00:00:00.000Z" };
    expect(taskMatchesFilter(task("2026-12-05T00:00:00.000Z"), f)).toBe(true);
    expect(taskMatchesFilter(task("2026-12-05T23:59:59.999Z"), f)).toBe(true);
    expect(taskMatchesFilter(task("2026-12-06T00:00:00.000Z"), f)).toBe(false);
    expect(taskMatchesFilter(task("2026-12-04T23:59:59.999Z"), f)).toBe(false);
    expect(taskMatchesFilter(task("2026-12-06T10:00:00.000Z", "2026-12-05T10:00:00.000Z"), { createdBefore: "2026-12-06T00:00:00.000Z" })).toBe(true);
    expect(taskMatchesFilter(task("2026-12-06T10:00:00.000Z"), { createdBefore: "2026-12-06T00:00:00.000Z" })).toBe(false);
  });
});
