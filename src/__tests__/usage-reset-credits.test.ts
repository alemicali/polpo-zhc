/**
 * Codex / ChatGPT reset credits: reading them (each read lists them), spending one (fakes only —
 * never against a real account: it spends a credit), the idempotency key reused by a retry, the
 * opt-in use-reset-credit rule (and falling through without a credit), the expiry notice.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  availableResetCredits, buildEngineCatalog, evaluateUsageRules, parseCodexRateLimits, parseResetCreditOutcome, parseUsageRules, resetCreditCount,
  type AgentConfig, type Task,
} from "@polpo-ai/core";
import { SubscriptionUsageService } from "../usage/service.js";
import { codexRateLimitsCommand, CODEX_RATE_LIMITS_SCRIPT } from "../usage/readers.js";

const NOW = Date.parse("2026-12-04T08:00:00.000Z");
const CREDITS = [
  { id: "RateLimitResetCredit_late", resetType: "codexRateLimits", status: "available", grantedAt: 1795672701, expiresAt: 1798264701, title: "Full reset", description: "x" },
  { id: "RateLimitResetCredit_soon", resetType: "codexRateLimits", status: "available", grantedAt: 1794522383, expiresAt: 1797114383, title: "Full reset", description: "x" },
];
const read = (used: number, credits = CREDITS) => ({
  rateLimits: { limitId: "codex", primary: { usedPercent: used, windowDurationMins: 10080, resetsAt: 1796893229 }, secondary: null, planType: "pro" },
  rateLimitResetCredits: { availableCount: credits.filter((c) => c.status === "available").length, credits },
});

describe("reset credits: reading", () => {
  it("each read lists them, available first and the soonest to expire first; the count and outcome parse", () => {
    const u = parseCodexRateLimits(read(41), "gateway:chatgpt-nina", { now: new Date(NOW) })!;
    expect(u.resetCredits).toBe(2);
    expect(u.resetCreditList!.map((c) => c.id)).toEqual(["RateLimitResetCredit_soon", "RateLimitResetCredit_late"]);
    expect(u.resetCreditList![0]).toMatchObject({ status: "available", expiresAt: "2026-12-12T22:26:23.000Z", title: "Full reset" });
    expect(JSON.stringify(u)).not.toContain("description");
    expect(availableResetCredits(u, NOW)).toHaveLength(2);
    expect(resetCreditCount(u, Date.parse("2026-12-20T00:00:00.000Z"))).toBe(1);
    expect(parseResetCreditOutcome({ outcome: "reset" })).toBe("reset");
    expect(parseResetCreditOutcome({ outcome: "weird" })).toBeUndefined();
  });

  it("the rule action is valid; a reached use-reset-credit rule is skipped by the gate decision", () => {
    const rules = parseUsageRules([{ threshold: 100, window: "any", action: "use-reset-credit" }, { threshold: 95, window: "any", action: "pause-new" }]);
    const u = parseCodexRateLimits(read(100), "gateway:x")!;
    expect(evaluateUsageRules(u, rules)!.rule.action).toBe("use-reset-credit");
    expect(evaluateUsageRules(u, rules, { skip: (r) => r.action === "use-reset-credit" })!.rule.action).toBe("pause-new");
    expect(() => parseUsageRules([{ threshold: 100, action: "use-reset-credit", autoResume: true }])).toThrow(/autoResume/);
  });

  it("the script: consume params only when asked, base64, with the idempotency key", () => {
    expect(codexRateLimitsCommand(undefined)).not.toContain("POLPO_CODEX_CONSUME");
    const cmd = codexRateLimitsCommand(undefined, [], { idempotencyKey: "k-1", creditId: "c1" });
    const b64 = /POLPO_CODEX_CONSUME='([^']+)'/.exec(cmd)![1]!;
    expect(JSON.parse(Buffer.from(b64, "base64").toString("utf8"))).toEqual({ creditId: "c1", idempotencyKey: "k-1" });
    expect(CODEX_RATE_LIMITS_SCRIPT).toContain("account/rateLimitResetCredit/consume");
  });
});

// ── the service, with a fake Codex on this server ─────────────────────

function service(o: { outcome?: string | (() => string); used?: () => number; consumeFails?: () => boolean; settings?: Record<string, unknown> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "polpo-credits-"));
  const events: Array<[string, Record<string, unknown>]> = [];
  const consumes: Array<Record<string, unknown>> = [];
  let credits = [...CREDITS];
  let settings: Record<string, unknown> = {
    harnesses: { cli: { accounts: [{ id: "codex-alessio", cli: "codex", computer: "host", configDir: "~/.polpo-cli/codex/codex-alessio", owner: "instance" }] } },
    ...(o.settings ?? {}),
  };
  const agents = [{ name: "dev", role: "x", engine: { type: "cli", cli: "codex", account: "codex-alessio" } } as unknown as AgentConfig];
  let now = NOW;
  const svc = new SubscriptionUsageService({
    polpoDir: () => dir,
    settings: () => settings as never,
    agents: async () => agents,
    tasks: async () => [],
    catalog: async (agent) => buildEngineCatalog({ settings: settings as never, agents: agent ? [agent] : agents }),
    hostRun: async (command) => {
      const m = /POLPO_CODEX_CONSUME='([^']+)'/.exec(command);
      if (!m) return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: read(o.used?.() ?? 41, credits) }), stderr: "" };
      const params = JSON.parse(Buffer.from(m[1]!, "base64").toString("utf8")) as Record<string, unknown>;
      consumes.push(params);
      if (o.consumeFails?.()) return { exitCode: 1, stdout: "", stderr: "network down" };
      const outcome = typeof o.outcome === "function" ? o.outcome() : o.outcome ?? "reset";
      if (outcome === "reset") credits = credits.filter((c) => c.id !== params.creditId);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, outcome, result: read(outcome === "reset" ? 0 : o.used?.() ?? 41, credits) }), stderr: "" };
    },
    onComputer: async () => undefined,
    hostEnv: () => ({}),
    remotePrefix: () => "",
    saveSettings: async (v) => { settings = { ...settings, subscriptionUsage: v }; },
    emit: (e, p) => events.push([e, p]),
    pauseTask: async () => undefined,
    now: () => now,
  });
  return { svc, events, consumes, setNow: (t: number) => { now = t; }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("reset credits: the service", () => {
  it("the list shows the credits of a Codex account (none for Claude); spending one picks the soonest to expire, reads again, announces it", async () => {
    const s = service();
    await s.svc.refresh("cli:codex-alessio");
    const before = await s.svc.get("cli:codex-alessio");
    expect(before.resetCredits).toMatchObject({ available: 2, expiryNoticeDays: 3 });
    const r = await s.svc.useResetCredit("cli:codex-alessio", { by: "alessio@example.com" });
    expect(r).toMatchObject({ outcome: "reset", creditId: "RateLimitResetCredit_soon", retried: false });
    expect(s.consumes[0]).toMatchObject({ creditId: "RateLimitResetCredit_soon" });
    expect(typeof s.consumes[0]!.idempotencyKey).toBe("string");
    expect(r.account.resetCredits).toMatchObject({ available: 1, lastAttempt: { outcome: "reset", by: "alessio@example.com" } });
    expect(r.account.resetCredits!.pending).toBeUndefined();
    expect(r.account.highest!.usedPercent).toBe(0);
    expect(s.events.find(([e]) => e === "usage:reset-credit")![1]).toMatchObject({ outcome: "reset", remaining: 1, by: "alessio@example.com" });
    s.cleanup();
  });

  it("an attempt with no answer keeps its idempotency key: the retry reuses it (never two credits)", async () => {
    let fail = true;
    const s = service({ consumeFails: () => fail });
    await s.svc.refresh("cli:codex-alessio");
    await expect(s.svc.useResetCredit("cli:codex-alessio", { by: "a" })).rejects.toThrow();
    expect((await s.svc.get("cli:codex-alessio")).resetCredits).toMatchObject({ pending: { by: "a" }, lastAttempt: { outcome: "failed" } });
    expect(s.events.some(([e, p]) => e === "usage:reset-credit" && p.outcome === "failed")).toBe(true);
    fail = false;
    const r = await s.svc.useResetCredit("cli:codex-alessio", { by: "a" });
    expect(r.retried).toBe(true);
    expect(s.consumes).toHaveLength(2);
    expect(s.consumes[1]!.idempotencyKey).toBe(s.consumes[0]!.idempotencyKey);
    s.cleanup();
  });

  it("a Claude Code account has no reset credits: refused, and the rule action is refused for it", async () => {
    const s = service({ settings: { harnesses: { cli: { accounts: [
      { id: "codex-alessio", cli: "codex", computer: "host", configDir: "~/c", owner: "instance" },
      { id: "claude-max-01", cli: "claude", computer: "host", configDir: "~/d", owner: "instance" },
    ] } } } });
    await expect(s.svc.useResetCredit("cli:claude-max-01", { by: "a" })).rejects.toThrow(/only Codex/);
    await expect(s.svc.setRules("cli:claude-max-01", [{ threshold: 100, window: "any", action: "use-reset-credit" }])).rejects.toThrow(/only for Codex/);
    expect((await s.svc.get("cli:claude-max-01")).resetCredits).toBeUndefined();
    s.cleanup();
  });

  it("a use-reset-credit rule at 100% spends a credit before the run; without a credit the other rules decide", async () => {
    let used = 100;
    const s = service({ used: () => used });
    await s.svc.setRules("cli:codex-alessio", [{ threshold: 100, window: "any", action: "use-reset-credit" }, { threshold: 95, window: "any", action: "pause-new" }]);
    await s.svc.refresh("cli:codex-alessio");
    const agent = { name: "dev", role: "x", engine: { type: "cli", cli: "codex", account: "codex-alessio" } } as unknown as AgentConfig;
    const d = await s.svc.gate({ task: {} as Task, agent });
    expect(s.consumes).toHaveLength(1);
    expect(d.action).toBe("run");
    // a second account state: no credits left, still at 100% → the pause rule decides
    const s2 = service({ used: () => used, outcome: "noCredit" });
    await s2.svc.setRules("cli:codex-alessio", [{ threshold: 100, window: "any", action: "use-reset-credit" }, { threshold: 95, window: "any", action: "pause-new" }]);
    await s2.svc.refresh("cli:codex-alessio");
    const d2 = await s2.svc.gate({ task: {} as Task, agent });
    expect(d2.action).toBe("pause");
    expect(s2.events.some(([e, p]) => e === "usage:reset-credit" && p.outcome === "noCredit" && p.by === "rule")).toBe(true);
    used = 0;
    s.cleanup(); s2.cleanup();
  });

  it("an unused credit is announced N days before it expires, once; 0 days turns it off", async () => {
    const s = service();
    await s.svc.refresh("cli:codex-alessio");
    expect(await s.svc.checkCreditExpiry()).toBe(0);
    s.setNow(Date.parse("2026-12-10T12:00:00.000Z"));
    expect(await s.svc.checkCreditExpiry()).toBe(1);
    const e = s.events.find(([n]) => n === "usage:reset-credit-expiring")![1];
    expect(e).toMatchObject({ account: "cli:codex-alessio", creditId: "RateLimitResetCredit_soon", days: 2, available: 2 });
    expect(await s.svc.checkCreditExpiry()).toBe(0);
    await s.svc.setRules("cli:codex-alessio", undefined, { creditExpiryNoticeDays: 0 });
    s.setNow(Date.parse("2026-12-24T12:00:00.000Z"));
    expect(await s.svc.checkCreditExpiry()).toBe(0);
    expect((await s.svc.get("cli:codex-alessio")).resetCredits!.expiryNoticeDays).toBe(0);
    s.cleanup();
  });
});
