import { isRateLimitError } from "@polpo-ai/core/rate-limit";

/**
 * A harness run's failures, as a task result: what counts as a failed turn (an error in the
 * stream with nothing after it, an error finish reason, no model call at all) and what an error
 * means (the model is not enabled for the account, the credentials are refused: a re-run cannot
 * fix those, so they are not retried, and the message says what to change).
 *
 * Claude Code on Bedrock, model not enabled (live): the stream has one `error` part
 * ("AWS authentication failed · … · API Error: 403 anthropic.claude-sonnet-5-5 is not available
 * for this account. …"), then a finish with no usage and no text; the process exits 0.
 */

/** "other": OpenCode's other providers and gateways (named by providerLabel). */
export type HarnessProvider = "anthropic" | "bedrock" | "vertex" | "openai" | "other";

export interface HarnessFailure {
  /** The task's error (stderr). */
  message: string;
  /** false: a configuration or access problem; a re-run of the same agent fails the same way. */
  retryable: boolean;
  /** The provider rate limited the run (429, "Too Many Requests"): it is run again later, without counting a retry. */
  rateLimited?: boolean;
  /** Who rate limited it (the provider's label). */
  provider?: string;
}

/** What one turn produced, as the engine saw it. */
export interface HarnessTurnOutcome {
  finishReason?: string;
  /** Error events of the turn, in order. */
  errors: string[];
  /** Text or a tool call came after the last error (the runtime recovered). */
  outputAfterError: boolean;
  /** Any text or tool call in the turn. */
  output: boolean;
  totalTokens: number;
}

const PROVIDER_LABEL: Record<HarnessProvider, string> = { anthropic: "Anthropic", bedrock: "Bedrock", vertex: "Vertex AI", openai: "OpenAI", other: "The model provider" };

/** The model is not available to the account (Bedrock model access, Vertex Model Garden, unknown model id). */
const MODEL_ACCESS = new RegExp([
  "not available for this account",
  "(?:do not|don't) have access to (?:the )?model",
  "model access",
  "not (?:been )?enabled for (?:this|your) account",
  "access(?:Denied)?Exception[^\\n]*model",
  "model[^\\n]{0,80}(?:not found|does not exist|is not supported|not supported|is unavailable)",
  "(?:invalid|unknown) model",
  "model identifier is invalid",
  "on-demand throughput isn.t supported",
  "not_found_error[^\\n]*model",
].join("|"), "i");

/** The provider refused the credentials (not a bare 403: the bridge's own connection can get one). */
const AUTH = /authentication failed|authentication_error|invalid (?:x-)?api[ -]?key|incorrect api key|API Error: 40[13]\b|security token[^\n]*(?:invalid|expired)|ExpiredToken|UnrecognizedClientException|InvalidSignatureException|credentials? (?:are |were )?(?:invalid|expired|missing)|could not load credentials/i;

const BUDGET = /budget|max_budget|spend limit/i;

/**
 * The upstream refused the request for money: HTTP 402, a key's budget (Vercel AI Gateway: "API key
 * budget exceeded"), no credits or quota left. Not the engine's own maxBudgetUsd stop.
 */
const UPSTREAM_BUDGET = /(?:status(?:Code)?|code|HTTP(?:\/[\d.]+)?|API Error)["'\s:=]*402\b|^402\b|payment required|insufficient[_ -]?(?:credits?|funds|balance|quota)|credit balance is too low|out of credits|no credits|api key budget|key budget|budget (?:has been )?exceeded|exceeded your current quota|quota exceeded/i;

/** The upstream's own words in an error ("message": "…" in a JSON body, else the text without error prefixes). */
function upstreamMessage(text: string): string {
  const m = text.match(/"message"\s*:\s*"((?:[^"\\]|\\.){1,300})"/);
  if (m) {
    try { return JSON.parse(`"${m[1]}"`) as string; } catch { return m[1]!; }
  }
  return text.replace(/^(?:[A-Za-z_]*Error:\s*)+/, "").replace(/^(?:API Error:\s*)?(?:402\s*)?/i, "").trim().slice(0, 300) || text.slice(0, 300);
}

/** The provider's model id in an error ("API Error: 403 anthropic.claude-sonnet-5-5 is not available …"). */
function modelInError(raw: string): string | undefined {
  return raw.match(/\b((?:[a-z]{2,6}\.)?(?:anthropic|moonshotai|zai|qwen|deepseek|meta|mistral|openai)\.[a-z0-9.:-]+|claude-[a-z0-9.:-]+|gpt-[a-z0-9.:-]+)\b/i)?.[1]?.replace(/[.:]+$/, "");
}

/**
 * An error message from a harness, labelled: model access and authentication errors say what to
 * change (and are not retryable); anything else is kept as it is.
 */
export function classifyHarnessError(raw: string, o: { harnessName: string; provider?: HarnessProvider; providerLabel?: string; model?: string; maxBudgetUsd?: number }): HarnessFailure {
  const text = raw.trim() || "unknown error";
  const provider = o.providerLabel ?? (o.provider ? PROVIDER_LABEL[o.provider] : o.harnessName);
  const model = o.model ?? modelInError(text);
  const modelPart = model ? ` "${model}"` : "";
  if (MODEL_ACCESS.test(text)) {
    const fix = o.provider === "bedrock"
      ? "its quota for this AWS account is 0 (Service Quotas → Amazon Bedrock; ask AWS Support to raise it) or pick another model"
      : o.provider === "vertex"
        ? "enable it in Vertex AI Model Garden (in the configured region) or pick another model"
        : "pick another model, or enable it for the account";
    return { message: `${provider}: model${modelPart} not enabled for this account — ${fix} (agent engine or Settings → Harnesses). ${o.harnessName}: ${text}`, retryable: false };
  }
  if (AUTH.test(text)) {
    return {
      message: `${provider}: authentication failed${model ? ` (model "${model}")` : ""} — check the credentials in the vault entry of Settings → Harnesses${o.provider === "bedrock" ? " and the account's Bedrock permissions" : ""}. ${o.harnessName}: ${text}`,
      retryable: false,
    };
  }
  // a rate limit (429, "Too Many Requests", a per-minute quota): the provider asked to slow down;
  // the task waits and runs again without counting a retry (rate-limit.ts)
  if (isRateLimitError(text)) {
    return { message: `${provider}: rate limited${modelPart ? ` (model${modelPart})` : ""} — ${o.harnessName}: ${text}`, retryable: true, rateLimited: true, provider };
  }
  // the upstream's budget or credits (a 402, a gateway key's budget): a re-run fails the same way.
  // The engine's own maxBudgetUsd stop only when the agent has one and the upstream did not refuse.
  if (UPSTREAM_BUDGET.test(text) || (BUDGET.test(text) && !o.maxBudgetUsd)) {
    const fix = /vercel ai gateway/i.test(provider)
      ? "raise it in AI Gateway → Budgets (Vercel dashboard), add credits, or use another key"
      : "add credits or raise the key's budget at the provider, or use another key";
    const own = upstreamMessage(text);
    return {
      message: `${provider}: ${own} — ${fix} (the vault entry of Settings → Harnesses or the agent's engine).${own === text ? "" : ` ${o.harnessName}: ${text}`}`,
      retryable: false,
    };
  }
  if (BUDGET.test(text)) return { message: `${o.harnessName} reached its spend limit (engine maxBudgetUsd $${o.maxBudgetUsd}): ${text}`, retryable: true };
  return { message: `${o.harnessName}: ${text}`, retryable: true };
}

/** Error finish reasons (AI SDK: "error", "length", "content-filter"; runtimes: budget, max turns). */
const ERROR_FINISH = /error|length|budget|content[-_]?filter|max[-_]?turns/i;

/** Claude Code reports some API failures as the reply itself ("API Error: 403 …"). */
const API_ERROR_REPLY = /^\s*(?:API Error:|Invalid API key|Credit balance is too low|AWS authentication failed)/i;

/**
 * Why a turn failed, or undefined: an error event with no text or tool call after it, an error
 * finish reason, or no model call at all (0 tokens, no reply, no tool call).
 */
export function harnessTurnFailure(t: HarnessTurnOutcome & { text?: string }, harnessName: string): string | undefined {
  const errors = [...new Set(t.errors.map((e) => e.trim()).filter(Boolean))];
  if (errors.length && !t.outputAfterError) return errors.join("\n");
  const reason = t.finishReason ?? "stop";
  if (reason !== "stop" && ERROR_FINISH.test(reason)) {
    return `${harnessName} ended the turn with "${reason}"${errors.length ? `: ${errors.join("\n")}` : ""}`;
  }
  if (t.totalTokens === 0 && t.text && API_ERROR_REPLY.test(t.text)) return t.text.trim();
  if (t.totalTokens === 0 && !t.output && !(t.text ?? "").trim()) {
    return `${harnessName} produced no reply and used no tokens: the model was not called (check the model and the credentials in Settings → Harnesses)`;
  }
  return undefined;
}
