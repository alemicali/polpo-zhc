/**
 * Usage metering of model responses as they pass through Polpo's model relay (relay.ts): the
 * tokens and the billing units the upstream reports, read from the response body without changing
 * it. Harness-independent: whatever the runtime in the VM reports, this is what the upstream said.
 *
 * - JSON responses: the body is parsed at the end (up to MAX_JSON_BYTES; a larger body is not metered).
 * - SSE streams: each `data:` line that mentions usage is parsed; per response, each field keeps its
 *   largest value (OpenAI's final usage chunk, Workers AI's cumulative usage on every chunk,
 *   Anthropic's message_start input and message_delta output all come out right).
 * - Shapes: OpenAI Chat Completions (usage.prompt_tokens / completion_tokens /
 *   prompt_tokens_details.cached_tokens), OpenAI Responses (response.usage.input_tokens /
 *   output_tokens / input_tokens_details.cached_tokens), Anthropic (usage.input_tokens /
 *   output_tokens / cache_read_input_tokens / cache_creation_input_tokens), Cloudflare's v4
 *   envelope (result.usage), and Workers AI's `neurons` (in usage or at the top level).
 *   The Vercel AI Gateway's own protocol (OpenCode's "vercel" provider: AI SDK stream parts) reports
 *   usage.inputTokens / outputTokens (numbers with cachedInputTokens, or { total, noCache, cacheRead,
 *   cacheWrite } objects) and the request's cost in providerMetadata.gateway.cost (marketCost when
 *   Vercel bills nothing, e.g. BYOK): returned as `costUsd`.
 * - `inputTokens` is the uncached input: OpenAI counts the cached tokens inside prompt_tokens, so
 *   they are taken out (Anthropic already reports them apart).
 */

/** What one or more responses reported. */
export interface MeteredUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Cloudflare Workers AI's billing unit. */
  neurons: number;
  /** The cost the upstream reported in the body (USD; the Vercel AI Gateway), if any. Not summed by addMeteredUsage. */
  costUsd?: number;
}

export const emptyMeteredUsage = (): MeteredUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, neurons: 0 });

export function addMeteredUsage(into: MeteredUsage, u: MeteredUsage): void {
  into.inputTokens += u.inputTokens;
  into.outputTokens += u.outputTokens;
  into.cacheReadTokens += u.cacheReadTokens;
  into.cacheWriteTokens += u.cacheWriteTokens;
  into.neurons += u.neurons;
}

/** A JSON body larger than this is not metered (model responses are far smaller). */
const MAX_JSON_BYTES = 8 * 1024 * 1024;
/** An SSE line longer than this is skipped (a usage chunk is a few hundred bytes). */
const MAX_LINE = 1024 * 1024;

const num = (v: unknown): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v)) && Number(v) >= 0) return Number(v);
  return undefined;
};

/**
 * The fields as reported, each kept at its largest value across a response's events: the uncached
 * input is worked out at the end (an early chunk may carry prompt_tokens without the cached count).
 */
interface RawUsage { input: number; output: number; cacheRead: number; cacheWrite: number; neurons: number; cost: number; includesCache: boolean; seen: boolean }

const emptyRaw = (): RawUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, neurons: 0, cost: 0, includesCache: false, seen: false });

/** AI SDK usage (the Vercel AI Gateway's protocol): camelCase numbers (v2) or token objects (v3+). */
function aiSdkUsage(u: Record<string, any>): { input: number; output: number; cacheRead: number; cacheWrite: number; includesCache: boolean } | undefined {
  const it = u.inputTokens;
  const ot = u.outputTokens;
  if (it === undefined && ot === undefined) return undefined;
  if (it && typeof it === "object") {
    const cacheRead = num(it.cacheRead) ?? 0;
    const cacheWrite = num(it.cacheWrite) ?? 0;
    const total = num(it.total) ?? 0;
    const input = num(it.noCache) ?? Math.max(0, total - cacheRead - cacheWrite);
    const output = ot && typeof ot === "object" ? num(ot.total) ?? 0 : num(ot) ?? 0;
    return { input, output, cacheRead, cacheWrite, includesCache: false };
  }
  const cached = num(u.cachedInputTokens);
  return { input: num(it) ?? 0, output: (ot && typeof ot === "object" ? num(ot.total) : num(ot)) ?? 0, cacheRead: cached ?? 0, cacheWrite: 0, includesCache: cached !== undefined };
}

/** Add one parsed response object or SSE event to `into` (per field, the largest value). */
function collect(into: RawUsage, obj: unknown): void {
  if (!obj || typeof obj !== "object") return;
  const o = obj as Record<string, any>;
  const holders = [o.usage, o.response?.usage, o.message?.usage, o.result?.usage, o.result?.response?.usage].filter((x) => x && typeof x === "object");
  for (const u of holders as Array<Record<string, any>>) {
    const sdk = u.prompt_tokens === undefined && u.input_tokens === undefined ? aiSdkUsage(u) : undefined;
    if (sdk) {
      if (sdk.includesCache) into.includesCache = true;
      if (sdk.input || sdk.output || sdk.cacheRead || sdk.cacheWrite) into.seen = true;
      into.input = Math.max(into.input, sdk.input);
      into.output = Math.max(into.output, sdk.output);
      into.cacheRead = Math.max(into.cacheRead, sdk.cacheRead);
      into.cacheWrite = Math.max(into.cacheWrite, sdk.cacheWrite);
      continue;
    }
    const openAi = u.prompt_tokens !== undefined || u.completion_tokens !== undefined;
    const cachedOpenAi = num(u.prompt_tokens_details?.cached_tokens) ?? num(u.input_tokens_details?.cached_tokens);
    const cacheRead = num(u.cache_read_input_tokens) ?? cachedOpenAi ?? 0;
    const cacheWrite = num(u.cache_creation_input_tokens) ?? 0;
    const input = num(u.prompt_tokens) ?? num(u.input_tokens) ?? 0;
    const output = num(u.completion_tokens) ?? num(u.output_tokens) ?? 0;
    const neurons = num(u.neurons) ?? 0;
    // OpenAI (Chat Completions and Responses) count the cached tokens inside the input
    if (openAi || (u.cache_read_input_tokens === undefined && cachedOpenAi !== undefined)) into.includesCache = true;
    if (input || output || cacheRead || cacheWrite || neurons) into.seen = true;
    into.input = Math.max(into.input, input);
    into.output = Math.max(into.output, output);
    into.cacheRead = Math.max(into.cacheRead, cacheRead);
    into.cacheWrite = Math.max(into.cacheWrite, cacheWrite);
    into.neurons = Math.max(into.neurons, neurons);
  }
  const topNeurons = num(o.neurons) ?? num(o.result?.neurons);
  if (topNeurons) { into.neurons = Math.max(into.neurons, topNeurons); into.seen = true; }
  // the Vercel AI Gateway: what it bills (cost), else the list price it reports (marketCost: BYOK)
  const gw = o.providerMetadata?.gateway;
  if (gw && typeof gw === "object") {
    const c = num(gw.cost);
    const cost = c && c > 0 ? c : num(gw.marketCost) ?? 0;
    if (cost > 0 && cost < 1000) { into.cost = Math.max(into.cost, cost); into.seen = true; }
  }
}

function normalized(r: RawUsage): MeteredUsage | undefined {
  if (!r.seen) return undefined;
  return {
    inputTokens: r.includesCache ? Math.max(0, r.input - r.cacheRead) : r.input,
    outputTokens: r.output, cacheReadTokens: r.cacheRead, cacheWriteTokens: r.cacheWrite, neurons: r.neurons,
    ...(r.cost > 0 ? { costUsd: r.cost } : {}),
  };
}

/** The usage in one parsed response object or SSE event (undefined: none). */
export function usageOf(obj: unknown): MeteredUsage | undefined {
  const r = emptyRaw();
  collect(r, obj);
  return normalized(r);
}

/** Meters one response body, chunk by chunk (see the file comment). */
export interface UsageScanner {
  push(chunk: Uint8Array): void;
  /** The response's usage (undefined: none reported). Idempotent. */
  end(): MeteredUsage | undefined;
}

/** A scanner for a response of this content type (undefined: not a JSON or SSE body, nothing to meter). */
export function createUsageScanner(contentType: string | null | undefined): UsageScanner | undefined {
  const ct = (contentType ?? "").toLowerCase();
  const sse = ct.includes("text/event-stream");
  const json = !sse && ct.includes("json");
  if (!sse && !json) return undefined;
  const decoder = new TextDecoder();
  const raw = emptyRaw();
  let finished = false;
  const take = (obj: unknown) => collect(raw, obj);

  if (json) {
    const parts: string[] = [];
    let bytes = 0;
    let tooBig = false;
    return {
      push(chunk) {
        if (finished || tooBig) return;
        bytes += chunk.byteLength;
        if (bytes > MAX_JSON_BYTES) { tooBig = true; parts.length = 0; return; }
        parts.push(decoder.decode(chunk, { stream: true }));
      },
      end() {
        if (!finished) {
          finished = true;
          if (!tooBig) {
            parts.push(decoder.decode());
            const text = parts.join("");
            parts.length = 0;
            try { take(JSON.parse(text)); } catch { /* not JSON after all */ }
          }
        }
        return normalized(raw);
      },
    };
  }

  let buf = "";
  const line = (l: string) => {
    if (!l.startsWith("data:")) return;
    const data = l.slice(5).trim();
    // cheap filter: only events that can carry usage are parsed
    if (!data || data === "[DONE]" || (!data.includes("usage") && !data.includes("neurons") && !data.includes("\"cost\""))) return;
    try { take(JSON.parse(data)); } catch { /* a partial or non-JSON event */ }
  };
  return {
    push(chunk) {
      if (finished) return;
      buf += decoder.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        line(l);
      }
      if (buf.length > MAX_LINE) buf = "";
    },
    end() {
      if (!finished) {
        finished = true;
        buf += decoder.decode();
        if (buf) line(buf.replace(/\r$/, ""));
        buf = "";
      }
      return normalized(raw);
    },
  };
}
