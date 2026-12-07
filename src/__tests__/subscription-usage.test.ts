/**
 * Subscription usage (core subscription-usage.ts): reading what the official programs print
 * (Claude Code's /usage and rate_limit_event, Codex's account/rateLimits), the rules and their
 * evaluation, merging a run's report.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_USAGE_RULES, evaluateUsageRules, mergeUsage, parseClaudeRateLimitEvent, parseClaudeResetTime, parseClaudeUsageOutput, parseCodexRateLimits,
  parseSubscriptionUsageSettings, parseUsageAccountKey, parseUsageRules, reachedUsageRules, usageAsOfNow, usageAtOrOver, usageHighest, usageResetAt, usageRulesFor,
  UsageRuleError,
} from "@polpo-ai/core";

const NOW = new Date("2026-12-04T08:00:00.000Z");

// what `claude -p "/usage" --output-format json` printed on 2026-12-04 (the spike), trimmed
const CLAUDE_USAGE_JSON = JSON.stringify({
  is_error: false, duration_api_ms: 0, num_turns: 0, total_cost_usd: 0, local_command: "usage", type: "result",
  result: "You are currently using your subscription to power your Claude Code usage\n\nCurrent session: 0% used · resets Dec 4, 12:40pm (UTC)\nCurrent week (all models): 8% used · resets Dec 5, 3pm (UTC)\nCurrent week (Fable): 3% used · resets Dec 5, 3pm (UTC)",
  credential_expires_at: "2026-12-24T04:55:12.289Z",
});

// Codex's account/rateLimits/read on Nina's ChatGPT Pro plan (the spike)
const CODEX_READ = {
  rateLimits: { limitId: "codex", limitName: null, primary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: 1796893229 }, secondary: null, credits: { hasCredits: false, unlimited: false, balance: "0" }, planType: "pro", rateLimitReachedType: null },
  rateLimitsByLimitId: { codex: { limitId: "codex", primary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: 1796893229 }, secondary: null, planType: "pro" } },
  rateLimitResetCredits: { availableCount: 2 },
};

describe("reading", () => {
  it("Claude Code's /usage: session, week, week per model, reset times and the sign-in's expiry", () => {
    const u = parseClaudeUsageOutput(CLAUDE_USAGE_JSON, "cli:claude-alessio", NOW);
    expect(u).toMatchObject({ account: "cli:claude-alessio", cli: "claude", status: "allowed", source: "read", loginExpiresAt: "2026-12-24T04:55:12.289Z" });
    expect(u.windows.map((w) => [w.id, w.usedPercent, w.resetsAt])).toEqual([
      ["five_hour", 0, "2026-12-04T12:40:00.000Z"],
      ["week", 8, "2026-12-05T15:00:00.000Z"],
      ["week:fable", 3, "2026-12-05T15:00:00.000Z"],
    ]);
    expect(u.error).toBeUndefined();
  });

  it("an output it does not understand keeps the text and says so", () => {
    const u = parseClaudeUsageOutput(JSON.stringify({ result: "Something new" }), "cli:x", NOW);
    expect(u.windows).toEqual([]);
    expect(u.raw).toBe("Something new");
    expect(u.error).toMatch(/not understood/);
  });

  it("reset times: another time zone, no minutes, a date in January read in December, relative", () => {
    expect(parseClaudeResetTime("Dec 5, 3pm (Europe/Rome)", NOW)).toBe("2026-12-05T14:00:00.000Z");
    expect(parseClaudeResetTime("Jan 2, 9am (UTC)", new Date("2026-12-30T10:00:00Z"))).toBe("2027-01-02T09:00:00.000Z");
    expect(parseClaudeResetTime("in 2h 10m", NOW)).toBe("2026-12-04T10:10:00.000Z");
    expect(parseClaudeResetTime("whenever", NOW)).toBeUndefined();
  });

  it("Claude Code's rate_limit_event during a run (utilization 0–1)", () => {
    const u = parseClaudeRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", resetsAt: 1796388000, rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization: 0, resetsAt: 1796388000, status: "allowed" }, seven_day: { utilization: 0.07, resetsAt: 1796482800, status: "allowed" } } },
    }, "cli:claude-alessio", NOW)!;
    expect(u.source).toBe("run");
    expect(u.windows.map((w) => [w.id, w.usedPercent])).toEqual([["five_hour", 0], ["week", 7]]);
    expect(parseClaudeRateLimitEvent({ type: "assistant" }, "cli:x")).toBeUndefined();
    expect(parseClaudeRateLimitEvent({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day", resetsAt: 1796482800 } }, "cli:x")).toMatchObject({ status: "limited", windows: [{ id: "week", usedPercent: 100 }] });
  });

  it("Codex's rate limits: the weekly window, the plan, the free resets; a notification's params too", () => {
    const u = parseCodexRateLimits(CODEX_READ, "gateway:chatgpt-nina", { now: NOW })!;
    expect(u).toMatchObject({ cli: "codex", plan: "pro", resetCredits: 2, status: "allowed", source: "read" });
    expect(u.windows).toEqual([{ id: "week", label: "Week", usedPercent: 41, resetsAt: "2026-12-10T09:00:29.000Z", windowMinutes: 10080 }]);
    const n = parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1796400000 }, secondary: { usedPercent: 45, windowDurationMins: 10080 } } }, "gateway:g", { source: "run" })!;
    expect(n.windows.map((w) => w.id)).toEqual(["five_hour", "week"]);
    expect(parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 100, windowDurationMins: 10080 }, rateLimitReachedType: "primary" } }, "gateway:g")!.status).toBe("limited");
    expect(parseCodexRateLimits(null, "gateway:g")).toBeUndefined();
  });

  it("a run's report replaces its windows and keeps the rest (plan, the other windows, the sign-in expiry)", () => {
    const read = parseClaudeUsageOutput(CLAUDE_USAGE_JSON, "cli:a", NOW);
    const run = parseClaudeRateLimitEvent({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.5, resetsAt: 1796482800 } } } }, "cli:a", NOW)!;
    const m = mergeUsage(read, run);
    expect(m.windows.find((w) => w.id === "week")!.usedPercent).toBe(50);
    expect(m.windows.find((w) => w.id === "week:fable")!.usedPercent).toBe(3);
    expect(m.loginExpiresAt).toBe("2026-12-24T04:55:12.289Z");
    expect(m.source).toBe("run");
    expect(usageHighest(m)!.id).toBe("week");
  });
});

describe("rules", () => {
  it("validation: threshold, window, action, profileId only for switch-profile, autoResume only for pauses", () => {
    expect(parseUsageRules([{ threshold: 95, window: "week", action: "pause-new", autoResume: true }])).toEqual([{ threshold: 95, window: "week", action: "pause-new", autoResume: true }]);
    expect(parseUsageRules([{ threshold: 80, action: "notify" }])[0]!.window).toBe("any");
    expect(() => parseUsageRules([{ threshold: 0, action: "notify" }])).toThrow(UsageRuleError);
    expect(() => parseUsageRules([{ threshold: 90, action: "stop" }])).toThrow(/action/);
    expect(() => parseUsageRules([{ threshold: 90, action: "switch-profile" }])).toThrow(/profileId/);
    expect(() => parseUsageRules([{ threshold: 90, action: "notify", profileId: "x" }])).toThrow(/only for action/);
    expect(() => parseUsageRules([{ threshold: 90, action: "notify", autoResume: true }])).toThrow(/pause actions/);
    expect(() => parseUsageRules([{ threshold: 90, window: "month", action: "notify" }])).toThrow(/window/);
    expect(() => parseSubscriptionUsageSettings({ accounts: { "nina": { rules: [] } } })).toThrow(/not an account/);
    expect(parseUsageAccountKey("cli:claude-max-01")).toEqual({ kind: "cli", id: "claude-max-01" });
    expect(parseUsageAccountKey("gateway:chatgpt-nina")).toEqual({ kind: "gateway", id: "chatgpt-nina" });
  });

  it("no rules of its own: the defaults only notify, at 85% and 100%", () => {
    const r = usageRulesFor({}, "cli:a");
    expect(r.defaults).toBe(true);
    expect(r.rules).toEqual(DEFAULT_USAGE_RULES);
    expect(r.rules.every((x) => x.action === "notify")).toBe(true);
  });

  it("the matching rule with the highest threshold decides; at the same threshold the most severe action", () => {
    const rules = parseUsageRules([
      { threshold: 85, action: "notify" },
      { threshold: 95, window: "week", action: "pause-new", autoResume: true },
      { threshold: 95, window: "five_hour", action: "continue" },
      { threshold: 99, window: "week:fable", action: "switch-profile", profileId: "sonnet" },
    ]);
    const usage = { windows: [{ id: "five_hour", label: "s", usedPercent: 97 }, { id: "week", label: "w", usedPercent: 96 }, { id: "week:fable", label: "f", usedPercent: 50 }] };
    const d = evaluateUsageRules(usage, rules)!;
    expect(d.rule.action).toBe("pause-new");
    expect(d.window.id).toBe("week");
    expect(evaluateUsageRules({ windows: [{ id: "week", label: "w", usedPercent: 10 }] }, rules)).toBeUndefined();
    expect(reachedUsageRules(usage, rules).map((x) => x.rule.threshold)).toEqual([85, 95, 95]);
    expect(usageAtOrOver(usage, "week", 95)).toBe(true);
    expect(usageAtOrOver(usage, "week", 97)).toBe(false);
    expect(usageResetAt({ windows: [{ id: "week", label: "w", usedPercent: 99, resetsAt: "2026-12-10T09:00:00.000Z" }] }, "any", 95)).toBe("2026-12-10T09:00:00.000Z");
  });
});

describe("usageAsOfNow", () => {
  const reading = { readAt: "2026-12-06T04:54:00.000Z", windows: [
    { id: "five_hour", label: "Current session", usedPercent: 99, resetsAt: "2026-12-06T06:29:00.000Z" },
    { id: "week", label: "Current week", usedPercent: 14, resetsAt: "2026-12-12T15:00:00.000Z" },
  ] };
  it("a window past its reset since the reading is at 0%; the others unchanged", () => {
    const now = usageAsOfNow(reading, Date.parse("2026-12-06T08:12:00.000Z"));
    expect(now.windows.find((w) => w.id === "five_hour")).toMatchObject({ usedPercent: 0 });
    expect(now.windows.find((w) => w.id === "five_hour")!.resetsAt).toBeUndefined();
    expect(now.windows.find((w) => w.id === "week")).toMatchObject({ usedPercent: 14 });
    expect(usageAtOrOver(now, "any", 95)).toBe(false);
  });
  it("before the reset it is left as it is", () => {
    expect(usageAsOfNow(reading, Date.parse("2026-12-06T06:00:00.000Z"))).toBe(reading);
  });
  it("a reading taken just after the reset that still reports the old window has reset too", () => {
    // Claude read 33 s after a 20:20 reset: still 100%, resets 20:20 (the old window)
    const late = { readAt: "2026-12-07T20:20:33.000Z", windows: [{ id: "five_hour", label: "Current session", usedPercent: 100, resetsAt: "2026-12-07T20:20:00.000Z" }] };
    expect(usageAtOrOver(usageAsOfNow(late, Date.parse("2026-12-07T20:44:00.000Z")), "five_hour", 95)).toBe(false);
  });
});
