/**
 * Usage metering through Polpo's model relay (harness/usage-meter.ts, relay.ts): the tokens and
 * Workers AI's neurons the upstream reports, read from JSON and SSE bodies without changing them;
 * gateway pricing settings and the cost helpers (core costs.ts).
 */
import { describe, expect, it } from "vitest";
import { createUsageScanner, usageOf } from "../harness/usage-meter.js";
import { HarnessRelayLease } from "../harness/relay.js";
import { DEFAULT_NEURON_USD_PER_1K, usdFromNeurons, usdFromTokens } from "@polpo-ai/core/costs";
import { HarnessConfigError, parseGatewayPricing, parseHarnessesSettings } from "@polpo-ai/core/harnesses";
import { priceLookup } from "../costs/prices.js";

const enc = new TextEncoder();
const PUBLIC = "https://polpo.example.ts.net";
const UPSTREAM = "https://api.cloudflare.com/client/v4/accounts/acc/ai/v1";

/** A Workers AI usage block (OpenAI-compatible, with neurons). */
const cfUsage = { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500, prompt_tokens_details: { cached_tokens: 1000 }, neurons: 42.5 };

describe("usage meter", () => {
  it("reads OpenAI Chat Completions usage (cached tokens taken out of the input) and Workers AI's neurons", () => {
    expect(usageOf({ id: "x", usage: cfUsage })).toEqual({ inputTokens: 200, outputTokens: 300, cacheReadTokens: 1000, cacheWriteTokens: 0, neurons: 42.5 });
  });

  it("reads the Responses API, Anthropic Messages and Cloudflare's v4 envelope", () => {
    expect(usageOf({ type: "response.completed", response: { usage: { input_tokens: 50, output_tokens: 7, input_tokens_details: { cached_tokens: 20 } } } }))
      .toEqual({ inputTokens: 30, outputTokens: 7, cacheReadTokens: 20, cacheWriteTokens: 0, neurons: 0 });
    expect(usageOf({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 500, cache_creation_input_tokens: 40 } } }))
      .toEqual({ inputTokens: 10, outputTokens: 1, cacheReadTokens: 500, cacheWriteTokens: 40, neurons: 0 });
    expect(usageOf({ success: true, result: { response: "hi", usage: { prompt_tokens: 3, completion_tokens: 2 } }, neurons: 1.5 }))
      .toEqual({ inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, neurons: 1.5 });
    expect(usageOf({ choices: [] })).toBeUndefined();
    expect(usageOf({ usage: { prompt_tokens: 0, completion_tokens: 0 } })).toBeUndefined();
  });

  it("SSE: events split across chunks, the final usage chunk, [DONE]; per field the largest value", () => {
    const s = createUsageScanner("text/event-stream; charset=utf-8")!;
    const body = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "he" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "llo" } }], usage: { prompt_tokens: 1200, completion_tokens: 10 } })}\n\n`,
      `data: ${JSON.stringify({ choices: [], usage: cfUsage })}\r\n\r\n`,
      "data: [DONE]\n\n",
    ].join("");
    // split at awkward places (inside a JSON event, inside a multi-byte character)
    const bytes = enc.encode(body);
    for (let i = 0; i < bytes.length; i += 17) s.push(bytes.slice(i, i + 17));
    expect(s.end()).toEqual({ inputTokens: 200, outputTokens: 300, cacheReadTokens: 1000, cacheWriteTokens: 0, neurons: 42.5 });
    expect(s.end()).toEqual({ inputTokens: 200, outputTokens: 300, cacheReadTokens: 1000, cacheWriteTokens: 0, neurons: 42.5 });
  });

  it("Workers AI SSE: cumulative usage and neurons on every chunk are counted once per response, not summed", () => {
    // GLM-5.3 on Workers AI (OpenAI-compatible): every chunk repeats the running usage, neurons
    // included; a 220k-token cached prompt and 400 output tokens, streamed over 200 chunks
    const s = createUsageScanner("text/event-stream")!;
    const prompt = 220_000, cached = 219_500;
    const neuronsAt = (out: number) => (prompt - cached) * 0.12727 + cached * 0.023636 + out * 0.4;
    for (let i = 1; i <= 200; i++) {
      const out = i * 2;
      s.push(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "x" } }], usage: { prompt_tokens: prompt, completion_tokens: out, total_tokens: prompt + out, prompt_tokens_details: { cached_tokens: cached }, neurons: neuronsAt(out) } })}\n\n`));
    }
    s.push(enc.encode(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: 400, total_tokens: prompt + 400, prompt_tokens_details: { cached_tokens: cached }, neurons: neuronsAt(400) } })}\n\ndata: [DONE]\n\n`));
    const u = s.end()!;
    expect(u).toMatchObject({ inputTokens: 500, outputTokens: 400, cacheReadTokens: cached });
    expect(u.neurons).toBeCloseTo(neuronsAt(400), 6);
    // the neurons cost what the token price list says (GLM-5.3: $1.4 / $4.4 / $0.26 per M)
    expect(usdFromNeurons(u.neurons)).toBeCloseTo(usdFromTokens({ ...u, cacheWriteTokens: 0 }, { inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26 }), 4);
  });

  it("the sitoinchat kimi run WKqTVUQFuIJTDqSX56_tX: its neurons and its tokens at the price list agree ($30.30 vs $30.28)", () => {
    // 12 turns, 452 tool calls: OpenCode resends the whole context (~220k cached tokens) each step
    const tokens = { inputTokens: 231_125, outputTokens: 313_450, cacheReadTokens: 109_910_080, cacheWriteTokens: 0 };
    const byNeurons = usdFromNeurons(2_754_246.72);
    const byPrice = usdFromTokens(tokens, { inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26 });
    expect(byNeurons).toBeCloseTo(30.30, 1);
    expect(byPrice).toBeCloseTo(30.28, 1);
    // the cost is the cached input (≈ $28.6), which the run's "tokens" (input + output) leave out
    expect(tokens.cacheReadTokens * 0.26 / 1e6).toBeGreaterThan(28);
  });

  it("Anthropic SSE: message_start's input and message_delta's output", () => {
    const s = createUsageScanner("text/event-stream")!;
    s.push(enc.encode(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 25, output_tokens: 1, cache_read_input_tokens: 900 } } })}\n\n`));
    s.push(enc.encode(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 77 } })}`));
    expect(s.end()).toEqual({ inputTokens: 25, outputTokens: 77, cacheReadTokens: 900, cacheWriteTokens: 0, neurons: 0 });
  });

  it("other content types are not metered; a stream without usage reports none", () => {
    expect(createUsageScanner("text/plain")).toBeUndefined();
    expect(createUsageScanner(null)).toBeUndefined();
    const s = createUsageScanner("text/event-stream")!;
    s.push(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "x" } }] })}\n\ndata: [DONE]\n\n`));
    expect(s.end()).toBeUndefined();
    const j = createUsageScanner("application/json")!;
    j.push(enc.encode("{not json"));
    expect(j.end()).toBeUndefined();
  });
});

describe("relay metering (a fake Workers AI upstream)", () => {
  function lease(respond: () => Response) {
    const calls: Array<{ url: string; body: string }> = [];
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      calls.push({ url: String(url), body: init.body ? await new Response(init.body as any).text() : "" });
      return respond();
    }) as unknown as typeof fetch;
    const l = new HarnessRelayLease({ polpoDir: "/nowhere", publicUrl: PUBLIC, upstream: UPSTREAM, scheme: "bearer", fetch: fetchImpl, listen: false });
    const host = new URL(PUBLIC).hostname;
    l.addRules([{ match: { host, headers: [{ key: { exact: "authorization" }, value: { exact: "Bearer ph" } }] }, transform: { headers: { authorization: "Bearer cf-real" } } }]);
    const send = (body: unknown) => l.handle(new Request(`${l.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: "Bearer ph", "content-type": "application/json" }, body: JSON.stringify(body),
    }), "/chat/completions");
    return { l, calls, send };
  }

  it("a streamed response: the chunks pass unchanged and the final usage chunk is metered once the stream ends", async () => {
    const events = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Hi" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [], usage: cfUsage })}\n\n`,
      "data: [DONE]\n\n",
    ];
    const { l, calls, send } = lease(() => new Response(new ReadableStream({
      start(c) { for (const e of events) c.enqueue(enc.encode(e)); c.close(); },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    const res = await send({ model: "@cf/zai-org/glm-5.3", stream: true, stream_options: { include_usage: true }, messages: [] });
    expect(res.status).toBe(200);
    // the request body reaches the upstream untouched
    expect(JSON.parse(calls[0]!.body)).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(calls[0]!.url).toBe(`${UPSTREAM}/chat/completions`);
    // nothing metered before the client read the stream
    expect(l.metered.neurons).toBe(0);
    expect(await res.text()).toBe(events.join(""));
    expect(l.metered).toEqual({ inputTokens: 200, outputTokens: 300, cacheReadTokens: 1000, cacheWriteTokens: 0, neurons: 42.5 });
    expect(l.meteredResponses).toBe(1);
  });

  it("a non-streamed response is metered; responses add up; an error response is not metered", async () => {
    let status = 200;
    const { l, send } = lease(() => new Response(JSON.stringify(status === 200
      ? { id: "c1", choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, neurons: 3 } }
      : { errors: [{ message: "bad", usage: { prompt_tokens: 999 } }], usage: { prompt_tokens: 999, neurons: 999 } }), { status, headers: { "content-type": "application/json" } }));
    expect(await (await send({ model: "m", messages: [] })).json()).toMatchObject({ id: "c1" });
    expect(await (await send({ model: "m", messages: [] })).json()).toMatchObject({ id: "c1" });
    status = 400;
    await (await send({ model: "m", messages: [] })).text();
    expect(l.metered).toEqual({ inputTokens: 200, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0, neurons: 6 });
    expect(l.meteredResponses).toBe(2);
  });

  it("a stream the client abandons keeps the usage it carried so far", async () => {
    const { l, send } = lease(() => new Response(new ReadableStream({
      start(c) { c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, neurons: 1 } })}\n\n`)); },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    const res = await send({ model: "m", stream: true, messages: [] });
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(l.metered.neurons).toBe(1);
    expect(l.metered.outputTokens).toBe(2);
  });
});

describe("gateway pricing", () => {
  it("cost helpers: neurons at the neuron price; tokens at the model price (cached input at its own price)", () => {
    expect(DEFAULT_NEURON_USD_PER_1K).toBe(0.011);
    expect(usdFromNeurons(10_000)).toBeCloseTo(0.11);
    expect(usdFromNeurons(10_000, 0.02)).toBeCloseTo(0.2);
    expect(usdFromNeurons(0)).toBe(0);
    const glm = { inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26 };
    // the live kimi run: 170,303 uncached input, 177,692 output, 33,348,672 cached input tokens
    expect(usdFromTokens({ inputTokens: 170_303, outputTokens: 177_692, cacheReadTokens: 33_348_672, cacheWriteTokens: 0 }, glm)).toBeCloseTo(0.2384242 + 0.7818448 + 8.67065472, 5);
    // OpenAI counting: cached tokens inside the input
    expect(usdFromTokens({ inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 400_000 }, glm, { inputIncludesCache: true })).toBeCloseTo(0.6 * 1.4 + 0.4 * 0.26);
    // no cache price: the input price
    expect(usdFromTokens({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 }, { inputPerM: 2, outputPerM: 8 })).toBeCloseTo(2);
  });

  it("parses gateway.pricing and refuses what is not a price", () => {
    expect(parseGatewayPricing({ neuronUsdPer1k: 0.011, models: { " @cf/zai-org/glm-5.3 ": { inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26 } } }, "p"))
      .toEqual({ neuronUsdPer1k: 0.011, models: { "@cf/zai-org/glm-5.3": { inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26 } } });
    expect(parseGatewayPricing(undefined, "p")).toBeUndefined();
    expect(parseGatewayPricing({}, "p")).toBeUndefined();
    expect(() => parseGatewayPricing({ neuronUsdPer1k: -1 }, "p")).toThrow(HarnessConfigError);
    expect(() => parseGatewayPricing({ neuronUsdPer1k: "0.011" }, "p")).toThrow(/price/);
    expect(() => parseGatewayPricing({ models: { m: { inputPerM: 1 } } }, "p")).toThrow(/outputPerM/);
    expect(() => parseGatewayPricing({ models: { m: { inputPerM: 1, outputPerM: 2, per: 3 } } }, "p")).toThrow(/not a price/);
    expect(() => parseGatewayPricing({ apiKey: "x" }, "p")).toThrow(/not a pricing setting/);
  });

  it("the harness settings keep the pricing of an OpenCode gateway (and the Vercel AI Gateway's)", () => {
    const s = parseHarnessesSettings({
      enabled: ["opencode", "codex"],
      opencode: { auth: "gateway", gateway: { preset: "cloudflare", format: "openai-chat", baseUrl: UPSTREAM, authScheme: "bearer", credentialRef: { owner: "ops", service: "cf" }, models: { main: "@cf/zai-org/glm-5.3" }, pricing: { neuronUsdPer1k: 0.012 } } },
      codex: { auth: "ai-gateway", gateway: { credentialRef: { owner: "ops", service: "vercel" }, pricing: { models: { "openai/gpt-5": { inputPerM: 1.25, outputPerM: 10 } } } } },
    });
    expect(s?.opencode?.gateway?.pricing).toEqual({ neuronUsdPer1k: 0.012 });
    expect(s?.codex?.gateway?.pricing).toEqual({ models: { "openai/gpt-5": { inputPerM: 1.25, outputPerM: 10 } } });
  });

  it("the catalog lookup finds a Workers AI model behind OpenCode's provider prefix", () => {
    const lookup = priceLookup(new Map([["@cf/zai-org/glm-5.3", { inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26 }]]));
    expect(lookup("polpo-gateway/@cf/zai-org/glm-5.3")).toEqual({ inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26 });
    expect(lookup("@cf/zai-org/glm-5.3")).toBeDefined();
  });
});
