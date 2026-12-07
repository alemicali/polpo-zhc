/**
 * Subscription usage: how much of a person's plan (Claude Max / Pro through the official Claude
 * Code CLI, a ChatGPT plan through Codex) an ACCOUNT has used, per window, and the rules that say
 * what Polpo does about it.
 *
 * - Accounts: a CLI plan account (settings.harnesses.cli.accounts, key "cli:<id>") or a ChatGPT
 *   subscription gateway used by Codex (key "gateway:<id>"). The limits are the account's, so the
 *   usage lives there; profiles and agents show the usage of the account they run on.
 * - Reading: only what the official programs print (`claude -p "/usage"`, Codex's app server
 *   `account/rateLimits/read`), plus what they report during runs (Claude's stream-json
 *   `rate_limit_event`, Codex's `account/rateLimits/updated`). Polpo never reads a credential file.
 * - Rules (settings.subscriptionUsage.accounts[key].rules): { threshold %, window, action,
 *   autoResume }. Nothing is automatic by default: without rules an account only notifies at 85%
 *   and 100% (DEFAULT_USAGE_RULES).
 * - Reset credits (Codex / ChatGPT plans only): free full resets of the limits the plan grants.
 *   Each read lists them (id, expiry); `account/rateLimitResetCredit/consume` spends one, only
 *   when a person asks (confirmed) or an opt-in "use-reset-credit" rule says so. An unused credit
 *   is announced creditExpiryNoticeDays (default 3) before it expires.
 *
 * Pure: parsing, validation and rule evaluation. The server reads, stores and acts (src/usage/).
 */

/** "cli:<account id>" or "gateway:<gateway id>". */
export type UsageAccountKey = string;

export const cliUsageAccount = (id: string): UsageAccountKey => `cli:${id}`;
export const gatewayUsageAccount = (id: string): UsageAccountKey => `gateway:${id}`;

export function parseUsageAccountKey(key: string): { kind: "cli" | "gateway"; id: string } | undefined {
  const m = /^(cli|gateway):([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/.exec(key);
  return m ? { kind: m[1] as "cli" | "gateway", id: m[2]! } : undefined;
}

/** One limit window: "five_hour", "week", "week:<model>" (e.g. "week:fable"), or "window:<minutes>". */
export interface UsageWindow {
  id: string;
  /** As the program names it ("Current session", "Current week (Fable)"…). */
  label: string;
  /** 0–100 (may exceed 100 briefly). */
  usedPercent: number;
  /** When the window resets (ISO), if known. */
  resetsAt?: string;
  windowMinutes?: number;
}

export type UsageStatus = "allowed" | "limited";

/** A free full reset of a Codex / ChatGPT plan's limits (account/rateLimits/read → rateLimitResetCredits.credits). */
export interface UsageResetCredit {
  /** Opaque id (what consume takes). */
  id: string;
  /** "available", or what the backend says otherwise. */
  status: string;
  /** "codexRateLimits". */
  resetType?: string;
  grantedAt?: string;
  /** When it expires unused (ISO). */
  expiresAt?: string;
  title?: string;
}

/** What spending a reset credit did (Codex's account/rateLimitResetCredit/consume). */
export type ResetCreditOutcome = "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";
export const RESET_CREDIT_OUTCOMES: readonly ResetCreditOutcome[] = ["reset", "nothingToReset", "noCredit", "alreadyRedeemed"];

/** Days before an unused reset credit expires that it is announced (settings: creditExpiryNoticeDays; 0: never). */
export const DEFAULT_CREDIT_EXPIRY_NOTICE_DAYS = 3;

/** An account's usage as last read or reported. */
export interface SubscriptionUsage {
  account: UsageAccountKey;
  /** "claude" or "codex": the program it was read with. */
  cli?: "claude" | "codex";
  windows: UsageWindow[];
  /** The plan, as the program says it ("pro", "max"…), if it does. */
  plan?: string;
  status: UsageStatus;
  /** Codex: free full resets of the limits still available. */
  resetCredits?: number;
  /** Codex: the reset credits one by one (available first, the soonest to expire first). */
  resetCreditList?: UsageResetCredit[];
  /** When the program's sign-in expires (Claude: credential_expires_at). */
  loginExpiresAt?: string;
  /** When it was read / reported (ISO). */
  readAt: string;
  /** "read": a deliberate read; "run": reported by a run. */
  source: "read" | "run";
  /** The last read failed (the windows are from before, if any). */
  error?: string;
  /** The program's own text when it could not be parsed (Claude's /usage). */
  raw?: string;
}

// ── Windows ─────────────────────────────────────────────────────────────

export function usageWindowLabel(id: string): string {
  if (id === "five_hour") return "5 hours";
  if (id === "week") return "Week";
  if (id.startsWith("week:")) return `Week (${id.slice(5)})`;
  if (id.startsWith("window:")) return `${id.slice(7)} min`;
  return id;
}

/** The highest used percent of an account (0 without windows). */
export function usageHighest(u: Pick<SubscriptionUsage, "windows"> | undefined): UsageWindow | undefined {
  let best: UsageWindow | undefined;
  for (const w of u?.windows ?? []) if (!best || w.usedPercent > best.usedPercent) best = w;
  return best;
}

const MINUTES_ID: Record<number, string> = { 300: "five_hour", 10080: "week" };
function windowIdForMinutes(mins: number | undefined, suffix?: string): string {
  const base = mins !== undefined && MINUTES_ID[mins] ? MINUTES_ID[mins]! : mins !== undefined ? `window:${mins}` : "window";
  return suffix && base === "week" ? `week:${suffix}` : suffix ? `${base}:${suffix}` : base;
}

const pct = (n: unknown): number | undefined => (typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.round(n * 10) / 10) : undefined);
const iso = (epochSeconds: unknown): string | undefined =>
  typeof epochSeconds === "number" && Number.isFinite(epochSeconds) && epochSeconds > 0 ? new Date(epochSeconds * 1000).toISOString() : undefined;

// ── Claude Code: `claude -p "/usage" --output-format json` ──────────────

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/** The offset (minutes, local − UTC) of a time zone at a moment; 0 for UTC or an unknown zone. */
function zoneOffsetMinutes(zone: string, at: Date): number {
  if (/^(utc|gmt|z)$/i.test(zone)) return 0;
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(at);
    const v = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const local = Date.UTC(v("year"), v("month") - 1, v("day"), v("hour") % 24, v("minute"));
    return Math.round((local - at.getTime()) / 60000);
  } catch { return 0; }
}

/**
 * A reset time as Claude Code prints it: "Dec 4, 12:40pm (UTC)", "Dec 5, 3pm (Europe/Rome)",
 * "3pm (UTC)" (today), or "in 2h 10m". No year: the next such date from `now`.
 */
export function parseClaudeResetTime(text: string, now: Date = new Date()): string | undefined {
  const t = text.trim();
  const rel = /^in\s+(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?/i.exec(t);
  if (rel && (rel[1] || rel[2] || rel[3])) {
    const ms = ((Number(rel[1] ?? 0) * 24 + Number(rel[2] ?? 0)) * 60 + Number(rel[3] ?? 0)) * 60_000;
    return new Date(now.getTime() + ms).toISOString();
  }
  const m = /^(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([^)]+)\))?/i.exec(t);
  if (!m) return undefined;
  let hour = Number(m[3]);
  const minute = Number(m[4] ?? 0);
  const ampm = m[5]?.toLowerCase();
  if (ampm === "pm" && hour < 12) hour += 12;
  if (ampm === "am" && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return undefined;
  const zone = m[6]?.trim() || "UTC";
  const monthKey = m[1]?.toLowerCase().slice(0, 3);
  const build = (year: number, month: number, day: number) => {
    const guess = new Date(Date.UTC(year, month, day, hour, minute));
    return new Date(guess.getTime() - zoneOffsetMinutes(zone, guess) * 60_000);
  };
  let d: Date;
  if (monthKey !== undefined) {
    const month = MONTHS[monthKey];
    if (month === undefined) return undefined;
    const day = Number(m[2]);
    d = build(now.getUTCFullYear(), month, day);
    // no year: a date well in the past is next year's (December → January)
    if (d.getTime() < now.getTime() - 2 * 86_400_000) d = build(now.getUTCFullYear() + 1, month, day);
  } else {
    d = build(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    if (d.getTime() < now.getTime() - 60_000) d = new Date(d.getTime() + 86_400_000);
  }
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** One line of Claude's /usage: "Current session: 0% used · resets Dec 4, 12:40pm (UTC)". */
function claudeUsageLine(line: string, now: Date): UsageWindow | undefined {
  const m = /^\s*(Current\s+(session|week)(?:\s*\(([^)]+)\))?)\s*:\s*(\d+(?:\.\d+)?)\s*%\s*used(?:\s*[·•|-]\s*resets\s+(.+))?\s*$/i.exec(line);
  if (!m) return undefined;
  const kind = m[2]!.toLowerCase();
  const scope = m[3]?.trim();
  let id: string;
  if (kind === "session") id = "five_hour";
  else if (!scope || /^all\b/i.test(scope)) id = "week";
  else id = `week:${scope.toLowerCase().replace(/[^a-z0-9.-]+/g, "-")}`;
  const resetsAt = m[5] ? parseClaudeResetTime(m[5], now) : undefined;
  return { id, label: m[1]!.trim(), usedPercent: Number(m[4]), ...(resetsAt ? { resetsAt } : {}), ...(id === "five_hour" ? { windowMinutes: 300 } : id.startsWith("week") ? { windowMinutes: 10080 } : {}) };
}

/**
 * The output of `claude -p "/usage" --output-format json` (a local command: no tokens). Its
 * `result` is text; lines that are not understood are kept in `raw` (and say so in `error` when
 * nothing was understood).
 */
export function parseClaudeUsageOutput(stdout: string, account: UsageAccountKey, now: Date = new Date()): SubscriptionUsage {
  const readAt = now.toISOString();
  let text = stdout;
  let loginExpiresAt: string | undefined;
  let isError = false;
  const jsonStart = stdout.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const j = JSON.parse(stdout.slice(jsonStart)) as Record<string, unknown>;
      if (typeof j.result === "string") text = j.result;
      if (typeof j.credential_expires_at === "string") loginExpiresAt = j.credential_expires_at;
      isError = j.is_error === true;
    } catch { /* plain text */ }
  }
  const windows: UsageWindow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const w = claudeUsageLine(line, now);
    if (w && !windows.some((x) => x.id === w.id)) windows.push(w);
  }
  const limited = windows.some((w) => w.usedPercent >= 100) || /limit reached|rate limited/i.test(text);
  const out: SubscriptionUsage = { account, cli: "claude", windows, status: limited ? "limited" : "allowed", readAt, source: "read", ...(loginExpiresAt ? { loginExpiresAt } : {}) };
  if (!windows.length) {
    out.raw = text.slice(0, 2000);
    out.error = isError ? `Claude Code: ${text.trim().slice(0, 300) || "error"}` : /api key|not using.*subscription/i.test(text)
      ? "This account is not on a subscription (Claude Code says it uses an API key): no plan usage to read"
      : "Claude Code's /usage output was not understood";
  }
  return out;
}

/**
 * Claude Code's stream-json `rate_limit_event` (during a run): rate_limit_info.unifiedWindows
 * { five_hour, seven_day, … } with utilization (0–1), resetsAt (epoch s), status.
 */
export function parseClaudeRateLimitEvent(event: unknown, account: UsageAccountKey, now: Date = new Date()): SubscriptionUsage | undefined {
  const e = event as { type?: unknown; rate_limit_info?: Record<string, unknown> } | undefined;
  if (!e || e.type !== "rate_limit_event" || !e.rate_limit_info || typeof e.rate_limit_info !== "object") return undefined;
  const info = e.rate_limit_info;
  const windows: UsageWindow[] = [];
  const unified = (info.unifiedWindows ?? {}) as Record<string, { utilization?: unknown; resetsAt?: unknown; status?: unknown }>;
  for (const [key, w] of Object.entries(unified)) {
    if (!w || typeof w !== "object") continue;
    const u = typeof w.utilization === "number" ? w.utilization : undefined;
    if (u === undefined) continue;
    const id = key === "five_hour" ? "five_hour" : key === "seven_day" ? "week" : key.startsWith("seven_day_") ? `week:${key.slice(10)}` : key;
    const usedPercent = pct(u <= 1 ? u * 100 : u)!;
    const resetsAt = iso(w.resetsAt);
    windows.push({ id, label: usageWindowLabel(id), usedPercent, ...(resetsAt ? { resetsAt } : {}), ...(id === "five_hour" ? { windowMinutes: 300 } : id.startsWith("week") ? { windowMinutes: 10080 } : {}) });
  }
  if (!windows.length && typeof info.rateLimitType === "string") {
    // older shape: one window and its status, no utilization
    const id = info.rateLimitType === "five_hour" ? "five_hour" : info.rateLimitType === "seven_day" ? "week" : String(info.rateLimitType);
    const resetsAt = iso(info.resetsAt);
    if (info.status === "rejected") windows.push({ id, label: usageWindowLabel(id), usedPercent: 100, ...(resetsAt ? { resetsAt } : {}) });
  }
  if (!windows.length) return undefined;
  const limited = info.status === "rejected" || windows.some((w) => w.usedPercent >= 100);
  return { account, cli: "claude", windows, status: limited ? "limited" : "allowed", readAt: now.toISOString(), source: "run" };
}

// ── Codex: app server `account/rateLimits/read`, `account/rateLimits/updated` ──

interface CodexWindowRaw { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown }
interface CodexSnapshotRaw {
  limitId?: unknown; limitName?: unknown; primary?: CodexWindowRaw | null; secondary?: CodexWindowRaw | null;
  planType?: unknown; rateLimitReachedType?: unknown;
}

function codexWindows(s: CodexSnapshotRaw, out: UsageWindow[]): void {
  const suffix = typeof s.limitId === "string" && s.limitId && s.limitId !== "codex" ? s.limitId.toLowerCase() : undefined;
  for (const w of [s.primary, s.secondary]) {
    if (!w || typeof w !== "object") continue;
    const usedPercent = pct(w.usedPercent);
    if (usedPercent === undefined) continue;
    const mins = typeof w.windowDurationMins === "number" ? w.windowDurationMins : undefined;
    const id = windowIdForMinutes(mins, suffix);
    if (out.some((x) => x.id === id)) continue;
    const resetsAt = iso(w.resetsAt);
    const name = typeof s.limitName === "string" && s.limitName ? ` (${s.limitName})` : suffix ? ` (${suffix})` : "";
    out.push({ id, label: `${usageWindowLabel(windowIdForMinutes(mins))}${name}`, usedPercent, ...(resetsAt ? { resetsAt } : {}), ...(mins !== undefined ? { windowMinutes: mins } : {}) });
  }
}

/**
 * Codex's `account/rateLimits/read` result ({ rateLimits, rateLimitsByLimitId?, rateLimitResetCredits? })
 * or an `account/rateLimits/updated` notification's params ({ rateLimits } or the snapshot itself).
 */
export function parseCodexRateLimits(result: unknown, account: UsageAccountKey, o: { source?: "read" | "run"; now?: Date } = {}): SubscriptionUsage | undefined {
  if (!result || typeof result !== "object") return undefined;
  const r = result as { rateLimits?: CodexSnapshotRaw; rateLimitsByLimitId?: Record<string, CodexSnapshotRaw>; rateLimitResetCredits?: { availableCount?: unknown; credits?: unknown } } & CodexSnapshotRaw;
  const main: CodexSnapshotRaw | undefined = r.rateLimits ?? (r.primary !== undefined || r.secondary !== undefined ? r : undefined);
  if (!main) return undefined;
  const windows: UsageWindow[] = [];
  codexWindows(main, windows);
  for (const s of Object.values(r.rateLimitsByLimitId ?? {})) if (s && typeof s === "object") codexWindows(s, windows);
  const plan = typeof main.planType === "string" && main.planType ? main.planType : undefined;
  const limited = (typeof main.rateLimitReachedType === "string" && !!main.rateLimitReachedType) || windows.some((w) => w.usedPercent >= 100);
  const list = parseCodexResetCredits(r.rateLimitResetCredits?.credits);
  const counted = r.rateLimitResetCredits?.availableCount;
  const credits = typeof counted === "number" ? counted : list ? list.filter((c) => c.status === "available").length : undefined;
  return {
    account, cli: "codex", windows, status: limited ? "limited" : "allowed",
    ...(plan ? { plan } : {}),
    ...(typeof credits === "number" ? { resetCredits: credits } : {}),
    ...(list ? { resetCreditList: list } : {}),
    readAt: (o.now ?? new Date()).toISOString(), source: o.source ?? "read",
  };
}

/** rateLimitResetCredits.credits: [{ id, status, resetType, grantedAt, expiresAt (epoch s), title }] (descriptions are dropped). */
export function parseCodexResetCredits(raw: unknown): UsageResetCredit[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: UsageResetCredit[] = [];
  for (const c of raw) {
    if (!c || typeof c !== "object") continue;
    const x = c as Record<string, unknown>;
    if (typeof x.id !== "string" || !x.id) continue;
    const grantedAt = iso(x.grantedAt);
    const expiresAt = iso(x.expiresAt);
    out.push({
      id: x.id.slice(0, 200), status: typeof x.status === "string" && x.status ? x.status : "available",
      ...(typeof x.resetType === "string" ? { resetType: x.resetType } : {}),
      ...(grantedAt ? { grantedAt } : {}), ...(expiresAt ? { expiresAt } : {}),
      ...(typeof x.title === "string" && x.title ? { title: x.title.slice(0, 120) } : {}),
    });
  }
  return sortResetCredits(out);
}

/** Available first, then the soonest to expire first. */
export function sortResetCredits(list: UsageResetCredit[]): UsageResetCredit[] {
  return [...list].sort((a, b) => {
    const av = a.status === "available" ? 0 : 1;
    const bv = b.status === "available" ? 0 : 1;
    if (av !== bv) return av - bv;
    return (a.expiresAt ?? "9999").localeCompare(b.expiresAt ?? "9999");
  });
}

/** The available reset credits of an account, the soonest to expire first (none known: []). */
export function availableResetCredits(u: Pick<SubscriptionUsage, "resetCreditList"> | undefined, now = Date.now()): UsageResetCredit[] {
  return (u?.resetCreditList ?? []).filter((c) => c.status === "available" && (!c.expiresAt || Date.parse(c.expiresAt) > now));
}

/** How many reset credits an account has, as far as is known (undefined: never read, or not a Codex plan). */
export function resetCreditCount(u: Pick<SubscriptionUsage, "resetCredits" | "resetCreditList"> | undefined, now = Date.now()): number | undefined {
  if (u?.resetCreditList) return availableResetCredits(u, now).length;
  return u?.resetCredits;
}

/** Codex's consume answer: { outcome }. */
export function parseResetCreditOutcome(raw: unknown): ResetCreditOutcome | undefined {
  const o = (raw as { outcome?: unknown } | undefined)?.outcome;
  return typeof o === "string" && (RESET_CREDIT_OUTCOMES as readonly string[]).includes(o) ? o as ResetCreditOutcome : undefined;
}

/**
 * A run's report merged into what is known: its windows replace the same windows, the others are
 * kept (a run reports only what the program sent), plan / credits / sign-in expiry are kept.
 */
export function mergeUsage(prev: SubscriptionUsage | undefined, next: SubscriptionUsage): SubscriptionUsage {
  if (!prev || next.source === "read") return next;
  const byId = new Map(prev.windows.map((w) => [w.id, w]));
  for (const w of next.windows) byId.set(w.id, w);
  const windows = [...byId.values()];
  const status: UsageStatus = next.status === "limited" || windows.some((w) => w.usedPercent >= 100) ? "limited" : "allowed";
  return {
    ...prev, ...next, windows, status,
    ...(prev.plan && !next.plan ? { plan: prev.plan } : {}),
    ...(prev.resetCredits !== undefined && next.resetCredits === undefined ? { resetCredits: prev.resetCredits } : {}),
    ...(prev.resetCreditList && !next.resetCreditList ? { resetCreditList: prev.resetCreditList } : {}),
    ...(prev.loginExpiresAt && !next.loginExpiresAt ? { loginExpiresAt: prev.loginExpiresAt } : {}),
    error: undefined, raw: undefined,
  };
}

// ── Rules ───────────────────────────────────────────────────────────────

export type UsageRuleAction = "notify" | "continue" | "pause-new" | "switch-profile" | "pause-running" | "use-reset-credit";
export const USAGE_RULE_ACTIONS: readonly UsageRuleAction[] = ["notify", "continue", "pause-new", "switch-profile", "pause-running", "use-reset-credit"];

/**
 * How severe an action is (ties at the same threshold: the most severe wins). "use-reset-credit"
 * (Codex plans only, opt-in) is not a gate decision: it spends a credit first, then the rules are
 * evaluated again on what Codex reports; without a credit the other rules decide.
 */
const SEVERITY: Record<UsageRuleAction, number> = { continue: 0, notify: 1, "use-reset-credit": 2, "switch-profile": 3, "pause-new": 4, "pause-running": 5 };

export interface UsageRule {
  /** Used percent (1–100) at which the rule applies. */
  threshold: number;
  /** "any" (every window), "five_hour", "week", "week:<model>", or a window id as read. */
  window: string;
  action: UsageRuleAction;
  /** "switch-profile": the engine profile new tasks run on instead. */
  profileId?: string;
  /** "pause-new" / "pause-running": tasks paused by this rule resume by themselves at the window's reset, once the usage is checked again. */
  autoResume?: boolean;
}

export interface SubscriptionUsageAccountSettings {
  rules?: UsageRule[];
  /** Codex plans: days before an unused reset credit expires that it is announced (default 3; 0: never). */
  creditExpiryNoticeDays?: number;
}

/** settings.subscriptionUsage */
export interface SubscriptionUsageSettings {
  accounts?: Record<UsageAccountKey, SubscriptionUsageAccountSettings>;
}

/** Without rules an account only notifies, at 85% and at 100%. */
export const DEFAULT_USAGE_RULES: readonly UsageRule[] = Object.freeze([
  { threshold: 85, window: "any", action: "notify" as const },
  { threshold: 100, window: "any", action: "notify" as const },
]);

export class UsageRuleError extends Error {
  constructor(message: string) { super(message); this.name = "UsageRuleError"; }
}

const WINDOW_RE = /^(any|five_hour|week|week:[a-z0-9._-]{1,40}|window:\d{1,6}(?::[a-z0-9._-]{1,40})?)$/;

export function parseUsageRule(raw: unknown, where = "rule"): UsageRule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new UsageRuleError(`${where}: an object { threshold, window, action } is expected`);
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!["threshold", "window", "action", "profileId", "autoResume"].includes(k)) throw new UsageRuleError(`${where}: unknown field "${k}"`);
  const threshold = r.threshold;
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 1 || threshold > 100) throw new UsageRuleError(`${where}.threshold: a percent from 1 to 100`);
  const window = r.window === undefined ? "any" : r.window;
  if (typeof window !== "string" || !WINDOW_RE.test(window)) throw new UsageRuleError(`${where}.window: "any", "five_hour", "week", "week:<model>" or "window:<minutes>"`);
  const action = r.action;
  if (typeof action !== "string" || !(USAGE_RULE_ACTIONS as readonly string[]).includes(action)) throw new UsageRuleError(`${where}.action: one of ${USAGE_RULE_ACTIONS.join(", ")}`);
  const out: UsageRule = { threshold: Math.round(threshold * 10) / 10, window, action: action as UsageRuleAction };
  if (action === "switch-profile") {
    if (typeof r.profileId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(r.profileId)) throw new UsageRuleError(`${where}.profileId: the engine profile new tasks run on instead`);
    out.profileId = r.profileId;
  } else if (r.profileId !== undefined) throw new UsageRuleError(`${where}.profileId is only for action "switch-profile"`);
  if (r.autoResume !== undefined) {
    if (typeof r.autoResume !== "boolean") throw new UsageRuleError(`${where}.autoResume: true or false`);
    if (r.autoResume && action !== "pause-new" && action !== "pause-running") throw new UsageRuleError(`${where}.autoResume is only for the pause actions`);
    if (r.autoResume) out.autoResume = true;
  }
  return out;
}

export function parseUsageRules(raw: unknown, where = "rules"): UsageRule[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new UsageRuleError(`${where}: a list of rules`);
  if (raw.length > 20) throw new UsageRuleError(`${where}: at most 20 rules`);
  return raw.map((r, i) => parseUsageRule(r, `${where}[${i}]`));
}

export function parseSubscriptionUsageSettings(raw: unknown, where = "settings.subscriptionUsage"): SubscriptionUsageSettings {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new UsageRuleError(`${where}: an object { accounts }`);
  const accountsRaw = (raw as { accounts?: unknown }).accounts;
  if (accountsRaw === undefined) return {};
  if (!accountsRaw || typeof accountsRaw !== "object" || Array.isArray(accountsRaw)) throw new UsageRuleError(`${where}.accounts: an object keyed by account ("cli:<id>" or "gateway:<id>")`);
  const accounts: Record<string, SubscriptionUsageAccountSettings> = {};
  for (const [key, v] of Object.entries(accountsRaw as Record<string, unknown>)) {
    if (!parseUsageAccountKey(key)) throw new UsageRuleError(`${where}.accounts: "${key}" is not an account ("cli:<id>" or "gateway:<id>")`);
    const rules = parseUsageRules((v as { rules?: unknown } | null)?.rules, `${where}.accounts["${key}"].rules`);
    const days = parseCreditExpiryNoticeDays((v as { creditExpiryNoticeDays?: unknown } | null)?.creditExpiryNoticeDays, `${where}.accounts["${key}"].creditExpiryNoticeDays`);
    accounts[key] = { rules, ...(days !== undefined ? { creditExpiryNoticeDays: days } : {}) };
  }
  return { accounts };
}

export function parseCreditExpiryNoticeDays(raw: unknown, where = "creditExpiryNoticeDays"): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 30) throw new UsageRuleError(`${where}: whole days from 0 (never) to 30`);
  return raw;
}

/** Days before an unused reset credit of the account expires that it is announced (0: never). */
export function creditExpiryNoticeDaysFor(settings: SubscriptionUsageSettings | undefined, account: UsageAccountKey): number {
  return settings?.accounts?.[account]?.creditExpiryNoticeDays ?? DEFAULT_CREDIT_EXPIRY_NOTICE_DAYS;
}

/** The rules of an account (its own, else DEFAULT_USAGE_RULES) and whether they are the defaults. */
export function usageRulesFor(settings: SubscriptionUsageSettings | undefined, account: UsageAccountKey): { rules: readonly UsageRule[]; defaults: boolean } {
  const own = settings?.accounts?.[account]?.rules;
  return own && own.length ? { rules: own, defaults: false } : { rules: DEFAULT_USAGE_RULES, defaults: true };
}

function windowMatches(rule: UsageRule, w: UsageWindow): boolean {
  if (rule.window === "any") return true;
  return rule.window === w.id;
}

/** What the rules say for a usage: the matching rule with the highest threshold (ties: the most severe action). */
export interface UsageDecision {
  rule: UsageRule;
  window: UsageWindow;
  /** A stable key of the rule ("<threshold>:<window>:<action>"), for "fired once per window cycle". */
  ruleKey: string;
}

export function usageRuleKey(r: UsageRule): string {
  return `${r.threshold}:${r.window}:${r.action}${r.profileId ? `:${r.profileId}` : ""}`;
}

export function evaluateUsageRules(usage: Pick<SubscriptionUsage, "windows"> | undefined, rules: readonly UsageRule[], o: { skip?: (rule: UsageRule) => boolean } = {}): UsageDecision | undefined {
  let best: UsageDecision | undefined;
  for (const rule of rules) {
    if (o.skip?.(rule)) continue;
    for (const w of usage?.windows ?? []) {
      if (!windowMatches(rule, w) || w.usedPercent < rule.threshold) continue;
      const better = !best
        || rule.threshold > best.rule.threshold
        || (rule.threshold === best.rule.threshold && SEVERITY[rule.action] > SEVERITY[best.rule.action])
        || (rule === best.rule && w.usedPercent > best.window.usedPercent);
      if (better) best = { rule, window: w, ruleKey: usageRuleKey(rule) };
    }
  }
  return best;
}

/** Every rule that is reached (for notifications: each fires once per window cycle). */
export function reachedUsageRules(usage: Pick<SubscriptionUsage, "windows"> | undefined, rules: readonly UsageRule[]): UsageDecision[] {
  const out: UsageDecision[] = [];
  for (const rule of rules) {
    let hit: UsageWindow | undefined;
    for (const w of usage?.windows ?? []) if (windowMatches(rule, w) && w.usedPercent >= rule.threshold && (!hit || w.usedPercent > hit.usedPercent)) hit = w;
    if (hit) out.push({ rule, window: hit, ruleKey: usageRuleKey(rule) });
  }
  return out;
}

/** Whether a usage is still at or over a rule's threshold on a window ("any": any window). */
export function usageAtOrOver(usage: Pick<SubscriptionUsage, "windows"> | undefined, window: string, threshold: number): boolean {
  return (usage?.windows ?? []).some((w) => (window === "any" || w.id === window) && w.usedPercent >= threshold);
}

/**
 * A saved reading as it stands now: a window whose reset time has passed has reset (0%), even
 * when the account could not be read again (a CLI account's computer that is not running keeps
 * its last reading). That holds for a reading taken after the reset too: a window still reporting
 * a reset time already gone is the old window (Claude rounds the reset to the minute and reports
 * the old figure until the next request), never a new one, which has its own reset ahead.
 * The same object when nothing has reset.
 */
export function usageAsOfNow<T extends Pick<SubscriptionUsage, "windows" | "readAt">>(usage: T, now: number): T {
  let changed = false;
  const windows = usage.windows.map((w) => {
    const resetsAt = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    if (!Number.isFinite(resetsAt) || resetsAt > now || w.usedPercent === 0) return w;
    changed = true;
    const { resetsAt: _passed, ...rest } = w;
    return { ...rest, usedPercent: 0 };
  });
  return changed ? { ...usage, windows } : usage;
}

/** The next reset of a window ("any": the latest reset among the windows at or over the threshold). */
export function usageResetAt(usage: Pick<SubscriptionUsage, "windows"> | undefined, window: string, threshold = 0): string | undefined {
  let at: string | undefined;
  for (const w of usage?.windows ?? []) {
    if (window !== "any" && w.id !== window) continue;
    if (w.usedPercent < threshold || !w.resetsAt) continue;
    if (!at || w.resetsAt > at) at = w.resetsAt;
  }
  return at;
}

// ── The gate before a task's run ───────────────────────────────────────

/** What the usage rules say before a task's run starts on a subscription account. */
export type SubscriptionGateDecision =
  | { action: "run"; account?: UsageAccountKey }
  | {
    action: "pause"; account: UsageAccountKey; label?: string; window: string; windowLabel: string; usedPercent: number; threshold: number;
    resetsAt?: string; autoResume: boolean; reason: string;
  }
  | { action: "switch-profile"; account: UsageAccountKey; profileId: string; reason: string };
