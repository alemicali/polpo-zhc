/**
 * Rate limits from model providers (HTTP 429, "Too Many Requests", "rate limiting: inference
 * request per min rate reached", Bedrock ThrottlingException, Vertex RESOURCE_EXHAUSTED): a run
 * that failed this way did nothing wrong, the provider asked to slow down. The task goes back to
 * pending with a delay (exponential backoff with jitter) WITHOUT counting a retry, up to
 * RATE_LIMIT_MAX_RETRIES rate limits in a row; then it fails with a clear message.
 *
 * Pure and dependency-free: the harness / CLI / Polpo engines label their failures with it, the
 * assessment orchestrator schedules the delayed retry, the scheduler respects `retryAt` and holds
 * new runs on the same provider and model while one of its tasks waits (the cool-down).
 */

/** A task's rate-limit wait (Task.rateLimit): set when a run was rate limited, cleared by a run that was not. */
export interface TaskRateLimit {
  /** Rate limits in a row (1 after the first). */
  retries: number;
  /** Not started again before this time (ISO). */
  retryAt: string;
  /** Who rate limited it, as the error named it ("Cloudflare Workers AI", "Anthropic", …). */
  provider: string;
  /** The cool-down key (engine + model, see rateLimitKey): other tasks on it wait until retryAt. */
  key?: string;
  /** The provider's message (first line, at most 300 characters). */
  message?: string;
  /** When the rate limit was seen (ISO). */
  at: string;
}

/** Rate limits in a row a task waits out before it fails. */
export const RATE_LIMIT_MAX_RETRIES = 8;
/** The first wait. */
export const RATE_LIMIT_BASE_DELAY_MS = 60_000;
/** The longest wait. */
export const RATE_LIMIT_MAX_DELAY_MS = 10 * 60_000;

/** Rate limits, as providers and gateways word them. */
const RATE_LIMIT = new RegExp([
  "too many requests",
  "rate[ _-]?limit(?:ed|ing|s)?\\b",
  "ratelimit",
  "\\bthrottl(?:ed|ing)\\b",
  "ThrottlingException",
  "RESOURCE_EXHAUSTED",
  "requests? per (?:min(?:ute)?|second|sec|hour)",
  "tokens? per (?:min(?:ute)?|day)",
  "(?:status(?:Code)?|code|HTTP(?:/[\\d.]+)?|API Error|error)[\"'\\s:=]*429\\b",
  "^429\\b",
  "\\b429 (?:Too Many|Rate)",
  "\\\\?\"code\\\\?\"\\s*:\\s*3021\\b",
  "overloaded_error",
].join("|"), "i");

/** Money, not a rate: no credits, a key's budget, an account quota (these are not waited out). */
const MONEY = /insufficient[_ -]?(?:quota|credits?|funds|balance)|exceeded your current quota|credit balance|out of credits|payment required|budget/i;
/** A per-window quota is a rate limit even when the provider calls it a quota. */
const PER_WINDOW = /per (?:min(?:ute)?|second|sec|hour)\b|\bRPM\b|\bTPM\b|requests? per|rate[ _-]?limit/i;
/** A CLI plan's usage limit (resets in hours): not a rate limit (cli-engine labels it). */
const PLAN_USAGE = /usage limit|usage_limit_reached|hit your (?:usage )?limit|out of (?:extra )?usage/i;

/** Whether an error message is a provider's rate limit. */
export function isRateLimitError(text: string | undefined): boolean {
  if (!text) return false;
  const t = text.length > 4000 ? text.slice(0, 4000) : text;
  if (!RATE_LIMIT.test(t)) return false;
  if (PLAN_USAGE.test(t)) return false;
  if (MONEY.test(t) && !PER_WINDOW.test(t)) return false;
  return true;
}

/** The wait the provider asked for, when it said ("retry after 30s", "Retry-After: 30", "try again in 1m20s"). */
export function retryAfterMsOf(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const m = text.match(/(?:retry[- ]after|try again in|retry in|retryDelay)["'\s:=]*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:onds?)?|m(?!s)|min(?:utes?)?)?/i);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const unit = (m[2] ?? "s").toLowerCase();
  const ms = unit.startsWith("ms") || unit.startsWith("milli") ? n : unit.startsWith("m") ? n * 60_000 : n * 1000;
  return Math.min(Math.round(ms), RATE_LIMIT_MAX_DELAY_MS);
}

/**
 * The wait before the attempt-th try after a rate limit (1-based): 60s, 120s, 240s, … capped at
 * 10 minutes, plus up to 20% jitter (still capped), and never less than what the provider asked.
 */
export function rateLimitDelayMs(attempt: number, opts: { retryAfterMs?: number; random?: () => number } = {}): number {
  const n = Math.max(1, Math.floor(attempt));
  const base = Math.min(RATE_LIMIT_BASE_DELAY_MS * 2 ** (n - 1), RATE_LIMIT_MAX_DELAY_MS);
  const jitter = base * 0.2 * (opts.random ?? Math.random)();
  const delay = Math.min(Math.round(base + jitter), RATE_LIMIT_MAX_DELAY_MS);
  return Math.max(delay, opts.retryAfterMs ?? 0);
}

/**
 * The cool-down key of an agent's runs: its engine and the model it runs (a task's model override
 * wins). Rate limits are per account and model, so tasks on the same engine and model share one.
 */
export function rateLimitKey(agent: { model?: unknown; engine?: unknown } | undefined, modelOverride?: string): string {
  const engine = agent?.engine;
  let id = "polpo";
  let model: unknown = agent?.model;
  if (typeof engine === "string" && engine && engine !== "polpo") id = engine;
  else if (engine && typeof engine === "object") {
    const e = engine as { type?: unknown; cli?: unknown; harness?: unknown; model?: unknown };
    id = e.type === "cli" ? `${typeof e.cli === "string" ? e.cli : "claude"}-cli` : typeof e.harness === "string" ? e.harness : "polpo";
    model = e.model;
  }
  const m = modelOverride || (typeof model === "string" && model ? model : "default");
  return `${id}|${m}`;
}

/** Whether a run's result is a rate limit (labelled by its engine, or recognisable in its error). */
export function isRateLimitedResult(result: { exitCode: number; stderr?: string; retryable?: boolean; rateLimited?: boolean } | undefined): boolean {
  if (!result || result.exitCode === 0 || result.retryable === false) return false;
  return result.rateLimited === true || isRateLimitError(result.stderr);
}

/** Whether a task waits for its rate-limit retry time now. */
export function rateLimitWaiting(task: { status?: string; rateLimit?: TaskRateLimit }, now = Date.now()): boolean {
  const at = task.rateLimit?.retryAt ? Date.parse(task.rateLimit.retryAt) : NaN;
  return task.status === "pending" && Number.isFinite(at) && at > now;
}

/** "45s", "2m", "2m 30s", "10m". */
export function formatRateLimitDelay(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r ? `${m}m ${r}s` : `${m}m`;
}

/**
 * The provider cool-downs now: for each key (engine + model) with a task waiting out a rate limit,
 * the latest retryAt (ms). A waiting task without a key counts under its own id (it holds no one).
 */
export function rateLimitCooldownsOf(tasks: ReadonlyArray<{ id: string; status?: string; rateLimit?: TaskRateLimit }>, now = Date.now()): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of tasks) {
    if (!rateLimitWaiting(t, now)) continue;
    const key = t.rateLimit!.key || `task:${t.id}`;
    const at = Date.parse(t.rateLimit!.retryAt);
    if (at > (out.get(key) ?? 0)) out.set(key, at);
  }
  return out;
}
