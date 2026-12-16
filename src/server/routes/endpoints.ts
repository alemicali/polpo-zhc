/**
 * Agent endpoints (docs/agent-endpoints.md): a public API for one agent.
 *
 * Public (mounted before the instance auth gate, at /a: a server key `pak_…` or a user token
 * `put_…` in Authorization: Bearer authenticates; behind Tailscale Funnel publish /<instance>/a/):
 *   POST   /a/:id/runs                       { message?, input?, user?, session? } → the run
 *                                            turn mode: 200 with the answer when it ends within the
 *                                            endpoint's sync timeout, else 202; task mode: 202.
 *                                            ?wait=0: 202 at once. Accept: text/event-stream: the
 *                                            run's live view on this response. Idempotency-Key.
 *   GET    /a/:id/runs                       ?user&session&status&limit&cursor (newest first)
 *   GET    /a/:id/runs/:runId
 *   GET    /a/:id/runs/:runId/watch          SSE: snapshot, then JSON Patch (Last-Event-ID resumes)
 *   POST   /a/:id/runs/:runId/cancel
 *   POST   /a/:id/runs/:runId/messages       { message } (task runs: steer, or continue a finished one)
 *   GET    /a/:id/runs/:runId/files/:fileId  a file the run produced
 *   GET    /a/:id/watch                      ?user&session: SSE of a conversation's runs
 *   GET    /a/:id/sessions                   ?user: the user's conversations
 *   GET    /a/:id/sessions/:session/messages ?user: the conversation (turn mode)
 *   POST   /a/:id/tokens                     { user, session?, ttlSeconds? } → a user token (server keys)
 *   DELETE /a/:id/users/:user                erase the user: conversations, memory, runs, files (server keys)
 *
 * Protocols (the endpoint's `protocols`; the routes above but tokens, users and sessions are "runs"):
 *   POST   /a/:id/v1/chat/completions        openai: OpenAI Chat Completions compatible, streamed or not
 *   GET    /a/:id/v1/models                  openai: the one model (the endpoint)
 *   POST   /a/:id/voice/session              voice: { user?, session? } → ElevenLabs credentials to start a call
 *
 * Authenticated (/api/v1/endpoints): definitions, keys, runs, users, test runs.
 */
import { Hono, type Context } from "hono";
import { stream, streamSSE } from "hono/streaming";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { currentEventOrigin } from "../../core/events.js";
import { readCapped } from "./triggers.js";
import { EndpointError, publicRun, type Caller, type EndpointService } from "../../endpoints/service.js";
import type { LiveMessage } from "../../endpoints/live.js";
import { protocolsOf, type AgentEndpoint, type EndpointProtocol, type EndpointRun } from "../../endpoints/types.js";
import { VOICE_TOKEN_HEADER, VOICE_TURN_HEADER } from "../../endpoints/elevenlabs.js";

export interface EndpointRouteDeps {
  service: () => EndpointService | undefined;
  /** The messages of a chat session (a user's conversation). */
  messages?: (chatSessionId: string) => Promise<Array<{ id: string; role: string; content: string; ts: string }>>;
}

export const ENDPOINT_PUBLIC_PATH = "/a";
const KEEPALIVE_MS = 15_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each route's own response union
const fail = (c: Context, err: unknown): any => {
  if (err instanceof EndpointError) return c.json({ error: { message: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) } }, err.status as 400);
  throw err;
};

const bearerOf = (c: Context): string | undefined => {
  // the voice protocol: ElevenLabs sends the call's user token back in this header, next to an
  // Authorization header of its own (its OpenAI client always sets one) — the call's token wins
  const voice = c.req.header(VOICE_TOKEN_HEADER)?.trim();
  if (voice) return voice;
  const h = c.req.header("authorization");
  if (h && /^bearer\s+/i.test(h)) return h.replace(/^bearer\s+/i, "").trim();
  return c.req.header("x-api-key")?.trim() || undefined;
};

/** The endpoint answers this way only when its owner turned the protocol on. */
const requireProtocol = (e: AgentEndpoint, p: EndpointProtocol) => {
  if (!protocolsOf(e).includes(p)) throw new EndpointError(`The ${p} protocol is not enabled on this endpoint`, 404, "protocol_disabled");
};

/** The text of an OpenAI message's content (a string, or parts of which the text ones count). */
export function openAiText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (p && typeof p === "object" && (p as { type?: string }).type === "text" && typeof (p as { text?: unknown }).text === "string") ? (p as { text: string }).text : "").filter(Boolean).join("\n");
  return "";
}

/** The body of POST /v1/chat/completions: the last user message is the turn (Polpo keeps the conversation). */
export function parseChatCompletion(body: Record<string, unknown>, headers: { session?: string }): { message: string; user?: string; session?: string; stream: boolean } {
  const messages = body.messages;
  if (!Array.isArray(messages) || !messages.length) throw new EndpointError("messages: a non-empty list", 400, "invalid_request");
  const last = messages[messages.length - 1] as { role?: unknown; content?: unknown } | null;
  if (!last || typeof last !== "object" || last.role !== "user") throw new EndpointError("The last message must be the user's (the endpoint keeps the conversation itself)", 400, "invalid_request");
  const message = openAiText(last.content).trim();
  if (!message) throw new EndpointError("The user's message has no text", 400, "invalid_request");
  const meta = body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata) ? body.metadata as Record<string, unknown> : {};
  const session = headers.session ?? (typeof meta.session === "string" ? meta.session : undefined);
  return {
    message,
    ...(typeof body.user === "string" && body.user ? { user: body.user } : {}),
    ...(session ? { session } : {}),
    stream: body.stream === true,
  };
}

const chunk = (id: string, model: string, created: number, delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** What a failed spoken turn says (the caller hears it instead of silence). */
const voiceSorry = (language?: string) => (language ?? "").startsWith("it") ? "Scusa, qualcosa è andato storto. Riprova tra poco." : "Sorry, something went wrong. Please try again in a moment.";

/** Live views open at once per key (each holds a connection): a key cannot exhaust the server. */
const MAX_WATCHERS_PER_KEY = 50;
const watchers = new Map<string, number>();

/** A small JSON body (messages, tokens): capped, an object. */
async function smallJson(c: Context, max = 64 * 1024): Promise<Record<string, unknown>> {
  const raw = await readCapped(c.req.raw, max);
  if (!raw) throw new EndpointError(`The body is over ${max} bytes`, 413, "too_large");
  let body: unknown;
  try { body = JSON.parse(raw.toString("utf-8") || "{}"); } catch { throw new EndpointError("The body is not valid JSON", 400, "invalid_json"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new EndpointError("The body is a JSON object", 400);
  return body as Record<string, unknown>;
}

/** Stream live messages as SSE until the view ends or the client goes. */
function sseOf(c: Context, subscribe: (send: (m: LiveMessage) => void) => () => void, watcherKey?: string) {
  if (watcherKey) {
    const open = watchers.get(watcherKey) ?? 0;
    if (open >= MAX_WATCHERS_PER_KEY) return c.json({ error: { message: `At most ${MAX_WATCHERS_PER_KEY} live views at once per key`, code: "too_many_watchers" } }, 429);
    watchers.set(watcherKey, open + 1);
  }
  const release = () => {
    if (!watcherKey) return;
    const n = (watchers.get(watcherKey) ?? 1) - 1;
    if (n <= 0) watchers.delete(watcherKey); else watchers.set(watcherKey, n);
  };
  return streamSSE(c, async (stream) => {
    let stop: (() => void) | undefined;
    let ended = false;
    const queue: LiveMessage[] = [];
    let wake: (() => void) | undefined;
    stop = subscribe((m) => { queue.push(m); wake?.(); });
    stream.onAbort(() => { ended = true; wake?.(); });
    const keepalive = setInterval(() => { stream.write(": keepalive\n\n").catch(() => { ended = true; wake?.(); }); }, KEEPALIVE_MS);
    try {
      while (!ended) {
        while (queue.length) {
          const m = queue.shift()!;
          await stream.writeSSE({ event: m.type, id: String(m.version), data: JSON.stringify(m.type === "snapshot" ? m.data : m.type === "patch" ? { base: m.base, ops: m.ops } : {}) });
          if (m.type === "end") { ended = true; break; }
        }
        if (ended) break;
        await new Promise<void>((r) => { wake = r; });
        wake = undefined;
      }
    } finally {
      clearInterval(keepalive);
      stop?.();
      release();
    }
  });
}

const lastEventVersion = (c: Context): number | undefined => {
  const v = Number(c.req.header("last-event-id") ?? c.req.query("version"));
  return Number.isInteger(v) && v > 0 ? v : undefined;
};

type PublicEnv = { Variables: { endpoint: AgentEndpoint; caller: Caller; svc: EndpointService } };

export function endpointPublicRoutes(deps: EndpointRouteDeps): Hono<PublicEnv> {
  const app = new Hono<PublicEnv>();

  // CORS: browsers of the endpoint's allowed origins (user tokens); never credentials (cookies).
  const corsFor = async (c: Context, id: string) => {
    const origin = c.req.header("origin");
    if (!origin) return;
    const e = deps.service()?.store.get(id);
    if (!e?.allowedOrigins.includes(origin)) return;
    c.header("Access-Control-Allow-Origin", origin);
    c.header("Vary", "Origin");
    c.header("Access-Control-Expose-Headers", "x-run-id, Location");
  };
  app.options("/:id/*", async (c) => {
    await corsFor(c, c.req.param("id"));
    c.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    c.header("Access-Control-Allow-Headers", "authorization, content-type, idempotency-key, last-event-id, x-polpo-session");
    c.header("Access-Control-Max-Age", "600");
    return c.body(null, 204);
  });

  app.use("/:id/*", async (c, next) => {
    const svc = deps.service();
    if (!svc) return c.json({ error: { message: "Not found", code: "not_found" } }, 404);
    await corsFor(c, c.req.param("id"));
    try {
      const { endpoint, caller } = await svc.authenticate(c.req.param("id"), bearerOf(c));
      c.set("endpoint", endpoint); c.set("caller", caller); c.set("svc", svc);
    } catch (err) { return fail(c, err); }
    c.header("Cache-Control", "no-store");
    await next();
  });

  app.post("/:id/runs", async (c) => {
    const svc = c.get("svc"), e = c.get("endpoint"), caller = c.get("caller");
    try {
      requireProtocol(e, "runs");
      const ct = c.req.header("content-type") ?? "";
      if (!/^application\/json\b/i.test(ct)) throw new EndpointError("Send JSON (content-type: application/json)", 415, "unsupported_media_type");
      const raw = await readCapped(c.req.raw, e.limits.maxInputBytes);
      if (!raw) throw new EndpointError(`The body is over ${e.limits.maxInputBytes} bytes`, 413, "too_large");
      let body: Record<string, unknown>;
      try { body = JSON.parse(raw.toString("utf-8") || "{}"); } catch { throw new EndpointError("The body is not valid JSON", 400, "invalid_json"); }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new EndpointError("The body is a JSON object: { message?, input?, user?, session? }", 400);
      const { run, replayed } = await svc.startRun(e, caller, {
        ...(body.message !== undefined ? { message: body.message as string } : {}),
        ...("input" in body ? { input: body.input } : {}),
        ...(body.user !== undefined ? { user: body.user as string } : {}),
        ...(body.session !== undefined ? { session: body.session as string } : {}),
      }, { idempotencyKey: c.req.header("idempotency-key") ?? undefined });
      c.header("x-run-id", run.id);
      c.header("Location", `${ENDPOINT_PUBLIC_PATH}/${e.id}/runs/${run.id}`);
      if (replayed) c.header("Idempotent-Replayed", "true");
      if ((c.req.header("accept") ?? "").includes("text/event-stream")) {
        return sseOf(c, (send) => svc.watchRun(caller, run.id, send));
      }
      const wait = c.req.query("wait") !== "0" && run.mode === "turn";
      const now = wait ? await svc.waitRun(e.id, run.id, e.limits.syncTimeoutSeconds * 1000) : run;
      const done = !!now && ["completed", "failed", "cancelled"].includes(now.status);
      return c.json(publicRun(now ?? run), done ? 200 : 202);
    } catch (err) { return fail(c, err); }
  });

  app.get("/:id/runs", (c) => {
    try {
      requireProtocol(c.get("endpoint"), "runs");
      const q = c.req.query();
      const limit = q.limit ? Number(q.limit) : undefined;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) throw new EndpointError("limit: 1–200", 400);
      return c.json(c.get("svc").listRunsFor(c.get("caller"), { user: q.user, session: q.session, status: q.status, limit, cursor: q.cursor }));
    } catch (err) { return fail(c, err); }
  });

  app.get("/:id/runs/:runId", (c) => {
    try { return c.json(publicRun(c.get("svc").getRunFor(c.get("caller"), c.req.param("runId")))); } catch (err) { return fail(c, err); }
  });

  app.get("/:id/runs/:runId/watch", (c) => {
    const svc = c.get("svc"), caller = c.get("caller"), runId = c.req.param("runId");
    try { requireProtocol(c.get("endpoint"), "runs"); svc.getRunFor(caller, runId); } catch (err) { return fail(c, err); }
    const have = lastEventVersion(c);
    return sseOf(c, (send) => svc.watchRun(caller, runId, send, have), `${caller.endpointId}:${caller.keyId}`);
  });

  app.post("/:id/runs/:runId/cancel", async (c) => {
    try { return c.json(publicRun(await c.get("svc").cancelFor(c.get("caller"), c.req.param("runId")))); } catch (err) { return fail(c, err); }
  });

  app.post("/:id/runs/:runId/messages", async (c) => {
    try {
      const body = await smallJson(c) as { message?: string };
      return c.json(publicRun(await c.get("svc").message(c.get("caller"), c.req.param("runId"), body.message as string)));
    } catch (err) { return fail(c, err); }
  });

  app.get("/:id/runs/:runId/files/:fileId", async (c) => {
    try {
      const res = await c.get("svc").runFile(c.get("caller"), c.req.param("runId"), c.req.param("fileId"));
      const headers = new Headers();
      for (const h of ["content-type", "content-length", "content-disposition"]) { const v = res.headers.get(h); if (v) headers.set(h, v); }
      headers.set("cache-control", "private, no-store");
      const allow = c.res.headers.get("access-control-allow-origin");
      if (allow) { headers.set("access-control-allow-origin", allow); headers.set("vary", "Origin"); }
      return new Response(res.body, { status: 200, headers });
    } catch (err) { return fail(c, err); }
  });

  app.get("/:id/watch", (c) => {
    const svc = c.get("svc"), caller = c.get("caller");
    const q = c.req.query();
    // resolve now so a bad user/session is a 400, not a broken stream
    try { requireProtocol(c.get("endpoint"), "runs"); svc.chatSessionOf(caller, q.user, q.session); } catch (err) { return fail(c, err); }
    const have = lastEventVersion(c);
    return sseOf(c, (send) => svc.watchSession(caller, { user: q.user, session: q.session }, send, have), `${caller.endpointId}:${caller.keyId}`);
  });

  app.get("/:id/sessions", (c) => {
    try { return c.json({ sessions: c.get("svc").sessionsFor(c.get("caller"), { user: c.req.query("user") }) }); } catch (err) { return fail(c, err); }
  });

  app.get("/:id/sessions/:session/messages", async (c) => {
    try {
      const chat = c.get("svc").chatSessionOf(c.get("caller"), c.req.query("user"), c.req.param("session"));
      const all = chat && deps.messages ? await deps.messages(chat) : [];
      const messages = all.filter((m) => m.role === "user" || m.role === "assistant").map((m) => ({ id: m.id, role: m.role, content: m.content, ts: m.ts }));
      return c.json({ messages });
    } catch (err) { return fail(c, err); }
  });

  // ── openai: OpenAI Chat Completions compatible (ElevenLabs custom LLM, Vapi, LiveKit, SDKs) ──

  app.get("/:id/v1/models", (c) => {
    const e = c.get("endpoint");
    try { requireProtocol(e, "openai"); } catch (err) { return fail(c, err); }
    return c.json({ object: "list", data: [{ id: e.id, object: "model", created: Math.floor(Date.parse(e.createdAt) / 1000), owned_by: "polpo" }] });
  });

  app.post("/:id/v1/chat/completions", async (c) => {
    const svc = c.get("svc"), e = c.get("endpoint"), caller = c.get("caller");
    let run: EndpointRun;
    let isStream: boolean;
    const voice = c.req.header(VOICE_TURN_HEADER) === "1" && protocolsOf(e).includes("voice");
    try {
      requireProtocol(e, "openai");
      if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) throw new EndpointError("Send JSON (content-type: application/json)", 415, "unsupported_media_type");
      // a client sends the whole conversation each time: the cap is wider than a run's input
      const body = await smallJson(c, Math.max(e.limits.maxInputBytes, 1024 * 1024));
      const req = parseChatCompletion(body, { session: c.req.header("x-polpo-session") ?? undefined });
      isStream = req.stream;
      const runReq = { message: req.message, ...(req.user ? { user: req.user } : {}), ...(req.session ? { session: req.session } : {}), ...(voice ? { voice: true } : {}) };
      // a spoken turn that interrupts the reply being said: that reply is dropped
      const t0 = Date.now();
      const stopped = voice ? await svc.interruptSession(caller, runReq) : 0;
      const interruptMs = Date.now() - t0;
      run = (await svc.startRun(e, caller, runReq)).run;
      if (stopped) svc.noteInterrupt(e.id, run.id, interruptMs, stopped);
    } catch (err) { return fail(c, err); }
    const id = `chatcmpl-${run.id}`, model = e.id, created = Math.floor(Date.now() / 1000);
    c.header("x-run-id", run.id);

    if (!isStream) {
      const done = await svc.waitRun(e.id, run.id, e.limits.syncTimeoutSeconds * 1000);
      if (!done || !["completed", "failed", "cancelled"].includes(done.status)) {
        await svc.cancel(e.id, run.id).catch(() => undefined);
        return c.json({ error: { message: `No answer within ${e.limits.syncTimeoutSeconds} s`, code: "timeout" } }, 504);
      }
      if (done.status !== "completed") return c.json({ error: { message: done.error ?? `The run ${done.status}`, code: done.status } }, 502);
      return c.json({
        id, object: "chat.completion", created, model,
        choices: [{ index: 0, message: { role: "assistant", content: done.text }, finish_reason: "stop" }],
        ...(done.costUsd !== undefined ? { polpo: { run: done.id, costUsd: done.costUsd } } : {}),
      });
    }

    c.header("Content-Type", "text/event-stream");
    c.header("Cache-Control", "no-cache");
    c.header("Connection", "keep-alive");
    return stream(c, async (s) => {
      let sent = "";
      let fillerSent = false;
      let closed = false;
      let wake: (() => void) | undefined;
      const write = async (text: string) => { if (!closed) await s.write(text).catch(() => { closed = true; }); };
      s.onAbort(() => {
        closed = true; wake?.();
        // the caller hung up (or was interrupted): the reply is no longer wanted
        void svc.cancel(e.id, run.id).catch(() => undefined);
      });
      await write(chunk(id, model, created, { role: "assistant", content: "" }));
      const stop = svc.watchRun(caller, run.id, () => wake?.());
      try {
        for (;;) {
          const now = svc.getRunState(e.id, run.id);
          if (now) {
            if (now.text.startsWith(sent) && now.text.length > sent.length) {
              await write(chunk(id, model, created, { content: now.text.slice(sent.length) }));
              sent = now.text;
            }
            if (voice && !fillerSent && !sent && e.voice?.toolFiller && now.steps.some((st) => st.kind === "tool")) {
              fillerSent = true;
              await write(chunk(id, model, created, { content: `${e.voice.toolFiller} ` }));
            }
            if (["completed", "failed", "cancelled"].includes(now.status)) {
              if (now.status === "failed" && !sent) {
                if (voice) await write(chunk(id, model, created, { content: voiceSorry(e.voice?.language) }));
                else await write(`data: ${JSON.stringify({ error: { message: now.error ?? "The run failed", code: "run_failed" } })}\n\n`);
              }
              break;
            }
          }
          if (closed) break;
          // every change of the run wakes the loop; a second at most in between
          await new Promise<void>((r) => { wake = r; setTimeout(r, 1000); });
          wake = undefined;
        }
        await write(chunk(id, model, created, {}, "stop"));
        await write("data: [DONE]\n\n");
      } finally {
        stop();
      }
    });
  });

  // ── voice: a realtime call (ElevenLabs Agents) answered by the endpoint's agent ──

  app.post("/:id/voice/session", async (c) => {
    try {
      const body = await smallJson(c, 4096) as { user?: string; session?: string };
      return c.json(await c.get("svc").voiceSession(c.get("endpoint"), c.get("caller"), {
        ...(body.user !== undefined ? { user: body.user } : {}),
        ...(body.session !== undefined ? { session: body.session } : {}),
      }), 201);
    } catch (err) { return fail(c, err); }
  });

  app.post("/:id/tokens", async (c) => {
    try {
      const body = await smallJson(c, 4096) as { user?: string; session?: string; ttlSeconds?: number };
      return c.json(await c.get("svc").mintToken(c.get("caller"), { user: body.user as string, ...(body.session !== undefined ? { session: body.session } : {}), ...(body.ttlSeconds !== undefined ? { ttlSeconds: body.ttlSeconds } : {}) }), 201);
    } catch (err) { return fail(c, err); }
  });

  app.delete("/:id/users/:user", async (c) => {
    try { return c.json({ erased: true, ...(await c.get("svc").eraseUser(c.get("caller"), c.req.param("user"))) }); } catch (err) { return fail(c, err); }
  });

  return app;
}

// ── Admin (/api/v1/endpoints) ─────────────────────────────────────────

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const okOf = <T extends z.ZodTypeAny>(schema: T) => z.object({ ok: z.literal(true), data: schema });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ body: { content: { "application/json": { schema } } } });
const errorSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional(), details: z.array(z.string()).optional() });
const errors = { 400: json(errorSchema, "Invalid input"), 404: json(errorSchema, "No such endpoint (or key, run)") };
const idParam = z.object({ id: z.string().openapi({ param: { name: "id", in: "path" } }) });
const keyParams = idParam.extend({ keyId: z.string().openapi({ param: { name: "keyId", in: "path" } }) });
const runParams = idParam.extend({ runId: z.string().openapi({ param: { name: "runId", in: "path" } }) });
const userParams = idParam.extend({ user: z.string().openapi({ param: { name: "user", in: "path" } }) });
const by = () => currentEventOrigin()?.by;
const any = z.record(z.string(), z.unknown());

const limitsSchema = z.object({
  syncTimeoutSeconds: z.number().int(), maxSteps: z.number().int(), rateLimitPerMinute: z.number().int(),
  userRateLimitPerMinute: z.number().int(), maxActiveRunsPerUser: z.number().int(), maxInputBytes: z.number().int(), runRetention: z.number().int(),
}).partial();
const inputSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
  enabled: z.boolean(),
  agent: z.string(),
  agentVersion: z.string().nullable().openapi({ description: "A published version (absent: production at each run)" }),
  mode: z.enum(["turn", "task"]).openapi({ description: "turn: one chat turn in the user's context (answered in the request, streamed); task: a Polpo task on a fresh remote machine" }),
  engine: z.union([z.string(), z.object({
    profile: z.string().optional(), harness: z.string().optional(), gateway: z.string().optional(), model: z.string().optional(),
    params: z.record(z.string(), z.unknown()).optional(), computers: z.array(z.string()).optional(),
  })]).nullable().openapi({ description: "The engine over the agent's (the \"endpoint\" level of the engine cascade, docs/engine-profiles.md): a profile id or { profile?, harness?, gateway?, model?, params: { effort… }, computers? }. null / absent: the agent's engine. Turn mode must resolve to Polpo's engine; task mode takes profile, model and params.effort" }),
  instructions: z.string().nullable(),
  inputSchema: any.nullable(),
  outputSchema: any.nullable(),
  tools: z.array(z.string()).openapi({ description: "Turn mode: user-safe tools only (memory_get, memory_save, memory_append, memory_update, http_fetch (public internet only), search_web, search_find_similar, mcp__<connector>__<tool> or mcp__<connector>__*)" }),
  connectors: z.array(z.string()).nullable().openapi({ description: "Task mode: connectors the task may use (default none)" }),
  task: z.object({ provider: z.enum(["daytona", "e2b"]), effort: z.enum(["low", "medium", "high", "xhigh"]).optional(), timeoutMinutes: z.number().int() }).partial().nullable(),
  limits: limitsSchema,
  allowedOrigins: z.array(z.string()),
  protocols: z.array(z.enum(["runs", "openai", "voice"])).openapi({ description: "How it can be called, one or more: runs (POST /a/{id}/runs, the default), openai (OpenAI Chat Completions at /a/{id}/v1, turn mode), voice (a realtime call through ElevenLabs Agents, needs openai)" }),
  voice: z.object({
    voiceId: z.string().nullable().openapi({ description: "ElevenLabs voice id (null: ElevenLabs' default)" }),
    language: z.string().openapi({ description: "ISO 639-1, e.g. it" }),
    firstMessage: z.string().nullable().openapi({ description: "Said when the call starts (null: it waits for the user)" }),
    ttsModel: z.string().nullable(),
    toolFiller: z.string().nullable().openapi({ description: "Said at once when the agent starts a tool before answering, e.g. \"Un attimo, controllo.\"" }),
    maxDurationSeconds: z.number().int(),
  }).partial().nullable().openapi({ description: "The voice protocol's settings; Polpo keeps an ElevenLabs agent in step with them (the ElevenLabs key: the agent's vault, service elevenlabs, or ELEVENLABS_API_KEY)" }),
}).partial().openapi("AgentEndpointInput");
const keySchema = z.object({
  id: z.string(), name: z.string(), hint: z.string(), status: z.enum(["active", "revoked"]),
  budget: z.object({ dailyUsd: z.number().optional(), monthlyUsd: z.number().optional() }).optional(),
  createdAt: z.string(), lastUsedAt: z.string().optional(), revokedAt: z.string().optional(), previousUntil: z.string().optional(),
}).openapi("AgentEndpointKey");
const endpointSchema = inputSchema.extend({
  id: z.string(), url: z.string(),
  urls: z.object({ runs: z.string().optional(), openai: z.string().optional(), voice: z.string().optional() }).openapi({ description: "The enabled protocols' addresses" }),
  voice: any.optional().openapi({ description: "Voice settings, with the ElevenLabs agentId, syncedAt and syncError" }),
  keys: z.array(keySchema), stats: any, createdAt: z.string(), updatedAt: z.string(),
}).openapi("AgentEndpoint");

export function endpointAdminRoutes(deps: EndpointRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  const need = () => {
    const s = deps.service();
    if (!s) throw new EndpointError("Polpo is not initialized", 503);
    return s;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each route's own response union
  const guard = async (c: any, fn: () => Promise<Response> | Response): Promise<any> => {
    try { return await fn(); } catch (err) {
      if (err instanceof EndpointError) return c.json({ ok: false, error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) }, err.status);
      throw err;
    }
  };
  const admin = (id: string, keyId = "_dashboard"): Caller => { need().require(id); return { endpointId: id, keyId, kind: "admin" }; };
  const T = ["Agent endpoints"];

  app.openapi(createRoute({ method: "get", path: "/", tags: T, summary: "List agent endpoints",
    description: "Every endpoint with its public URL (POLPO_PUBLIC_URL + /a/{id}), keys (hints only), limits and stats.",
    responses: { 200: json(okOf(z.array(endpointSchema)), "Endpoints") } }),
  (c) => guard(c, () => c.json({ ok: true as const, data: need().list() as never }, 200)));

  app.openapi(createRoute({ method: "post", path: "/", tags: T, summary: "Create an agent endpoint",
    description: "A public API for one agent. Callers need a key (POST /{id}/keys). Turn mode answers in the request in the user's context (their memory, only the listed tools); task mode starts a task on a fresh remote machine.",
    request: body(inputSchema.extend({ name: z.string(), agent: z.string() })), responses: { 201: json(okOf(endpointSchema), "Created"), ...errors } }),
  (c) => guard(c, async () => c.json({ ok: true as const, data: await need().create(c.req.valid("json") as never, by()) as never }, 201)));

  app.openapi(createRoute({ method: "get", path: "/{id}", tags: T, summary: "Get an agent endpoint",
    request: { params: idParam }, responses: { 200: json(okOf(endpointSchema), "The endpoint"), 404: errors[404] } }),
  (c) => guard(c, () => {
    const e = need().get(c.req.valid("param").id);
    if (!e) throw new EndpointError("No such endpoint", 404, "not_found");
    return c.json({ ok: true as const, data: e as never }, 200);
  }));

  app.openapi(createRoute({ method: "patch", path: "/{id}", tags: T, summary: "Change an agent endpoint",
    description: "Only the fields given change; null clears description, agentVersion, engine, instructions, inputSchema, outputSchema, connectors, task.",
    request: { params: idParam, ...body(inputSchema) }, responses: { 200: json(okOf(endpointSchema), "Changed"), ...errors } }),
  (c) => guard(c, async () => c.json({ ok: true as const, data: await need().update(c.req.valid("param").id, c.req.valid("json") as never) as never }, 200)));

  app.openapi(createRoute({ method: "delete", path: "/{id}", tags: T, summary: "Delete an agent endpoint",
    description: "The endpoint, its keys, runs and its users' conversations and memories.",
    request: { params: idParam }, responses: { 200: json(okOf(z.object({ deleted: z.boolean() })), "Deleted"), 404: errors[404] } }),
  (c) => guard(c, async () => {
    if (!(await need().remove(c.req.valid("param").id))) throw new EndpointError("No such endpoint", 404, "not_found");
    return c.json({ ok: true as const, data: { deleted: true } }, 200);
  }));

  app.openapi(createRoute({ method: "post", path: "/{id}/keys", tags: T, summary: "Create a key",
    description: "A key for one app (customer). `secret` (pak_…) is returned this once: only its hash is kept. Optional USD budgets per UTC day/month.",
    request: { params: idParam, ...body(z.object({ name: z.string(), dailyUsd: z.number().optional(), monthlyUsd: z.number().optional() })) },
    responses: { 201: json(okOf(z.object({ key: keySchema, secret: z.string() })), "Created"), ...errors } }),
  (c) => guard(c, () => c.json({ ok: true as const, data: need().createKey(c.req.valid("param").id, c.req.valid("json"), by()) as never }, 201)));

  app.openapi(createRoute({ method: "patch", path: "/{id}/keys/{keyId}", tags: T, summary: "Change a key",
    request: { params: keyParams, ...body(z.object({ name: z.string().optional(), dailyUsd: z.number().nullable().optional(), monthlyUsd: z.number().nullable().optional() })) },
    responses: { 200: json(okOf(keySchema), "Changed"), ...errors } }),
  (c) => guard(c, () => { const p = c.req.valid("param"); return c.json({ ok: true as const, data: need().updateKey(p.id, p.keyId, c.req.valid("json")) as never }, 200); }));

  app.openapi(createRoute({ method: "post", path: "/{id}/keys/{keyId}/rotate", tags: T, summary: "Rotate a key",
    description: "A new secret, returned this once; the previous one keeps working for overlapSeconds (default 86400; 0 stops it now).",
    request: { params: keyParams, ...body(z.object({ overlapSeconds: z.number().int().optional() })) },
    responses: { 200: json(okOf(z.object({ key: keySchema, secret: z.string() })), "Rotated"), ...errors } }),
  (c) => guard(c, () => { const p = c.req.valid("param"); return c.json({ ok: true as const, data: need().rotateKey(p.id, p.keyId, c.req.valid("json").overlapSeconds) as never }, 200); }));

  app.openapi(createRoute({ method: "delete", path: "/{id}/keys/{keyId}", tags: T, summary: "Revoke a key",
    description: "The key stops working at once (its users' data stays until erased).",
    request: { params: keyParams }, responses: { 200: json(okOf(keySchema), "Revoked"), ...errors } }),
  (c) => guard(c, () => { const p = c.req.valid("param"); return c.json({ ok: true as const, data: need().revokeKey(p.id, p.keyId) as never }, 200); }));

  app.openapi(createRoute({ method: "post", path: "/{id}/revoke-tokens", tags: T, summary: "Revoke every user token",
    description: "A new signing secret: user tokens issued so far stop working (apps mint new ones with their key).",
    request: { params: idParam }, responses: { 200: json(okOf(z.object({ revoked: z.boolean() })), "Revoked"), ...errors } }),
  (c) => guard(c, async () => { await need().rotateSigningSecret(c.req.valid("param").id); return c.json({ ok: true as const, data: { revoked: true } }, 200); }));

  app.openapi(createRoute({ method: "get", path: "/{id}/runs", tags: T, summary: "List runs",
    request: { params: idParam, query: z.object({ user: z.string().optional(), session: z.string().optional(), status: z.string().optional(), limit: z.string().optional(), cursor: z.string().optional() }) },
    responses: { 200: json(okOf(any), "{ runs, nextCursor?, hasMore }"), ...errors } }),
  (c) => guard(c, () => {
    const q = c.req.valid("query");
    return c.json({ ok: true as const, data: need().listRunsFor(admin(c.req.valid("param").id), { ...q, limit: q.limit ? Number(q.limit) : undefined }) as never }, 200);
  }));

  app.openapi(createRoute({ method: "get", path: "/{id}/runs/{runId}", tags: T, summary: "Get a run",
    description: "The whole run, with the failure's details (errorDetail) callers do not see.",
    request: { params: runParams }, responses: { 200: json(okOf(any), "The run"), ...errors } }),
  (c) => guard(c, () => { const p = c.req.valid("param"); return c.json({ ok: true as const, data: need().getRunFor(admin(p.id), p.runId) as never }, 200); }));

  app.get("/:id/runs/:runId/watch", (c) => {
    try {
      const svc = need(), caller = admin(c.req.param("id")), runId = c.req.param("runId");
      svc.getRunFor(caller, runId);
      return sseOf(c, (send) => svc.watchRun(caller, runId, send, lastEventVersion(c)));
    } catch (err) {
      if (err instanceof EndpointError) return c.json({ ok: false, error: err.message, code: err.code }, err.status as 404);
      throw err;
    }
  });

  app.openapi(createRoute({ method: "post", path: "/{id}/runs/{runId}/cancel", tags: T, summary: "Cancel a run",
    request: { params: runParams }, responses: { 200: json(okOf(any), "The run"), ...errors } }),
  (c) => guard(c, async () => { const p = c.req.valid("param"); return c.json({ ok: true as const, data: await need().cancelFor(admin(p.id), p.runId) as never }, 200); }));

  app.openapi(createRoute({ method: "post", path: "/{id}/voice/session", tags: T, summary: "Start a test voice call",
    description: "The voice protocol from the dashboard: ElevenLabs credentials (signed URL, WebRTC token) and the dynamic variables to start a call with the endpoint's agent, as a test user (its turns are test runs).",
    request: { params: idParam, ...body(z.object({ user: z.string().optional(), session: z.string().optional() })) },
    responses: { 201: json(okOf(any), "Credentials to start the call"), ...errors } }),
  (c) => guard(c, async () => {
    const id = c.req.valid("param").id, svc = need();
    const b = c.req.valid("json");
    const data = await svc.voiceSession(svc.require(id), admin(id), { user: b.user ?? "dashboard", ...(b.session ? { session: b.session } : {}) });
    return c.json({ ok: true as const, data: data as never }, 201);
  }));

  app.openapi(createRoute({ method: "post", path: "/{id}/test", tags: T, summary: "Test the endpoint",
    description: "A run from the dashboard (no key; marked test, not counted in a key's budget). Waits for a turn up to the sync timeout.",
    request: { params: idParam, ...body(z.object({ message: z.string().optional(), input: z.unknown().optional(), user: z.string().optional(), session: z.string().optional() })) },
    responses: { 200: json(okOf(any), "The run"), ...errors } }),
  (c) => guard(c, async () => {
    const id = c.req.valid("param").id, svc = need();
    const e = svc.require(id);
    const b = c.req.valid("json");
    const { run } = await svc.startRun(e, admin(id), { ...b, user: b.user ?? "dashboard" } as never);
    const now = run.mode === "turn" ? await svc.waitRun(id, run.id, e.limits.syncTimeoutSeconds * 1000) : run;
    return c.json({ ok: true as const, data: (now ?? run) as never }, 200);
  }));

  app.openapi(createRoute({ method: "get", path: "/{id}/users", tags: T, summary: "List the endpoint's users",
    request: { params: idParam, query: z.object({ keyId: z.string().optional() }) }, responses: { 200: json(okOf(z.array(any)), "Users"), ...errors } }),
  (c) => guard(c, () => c.json({ ok: true as const, data: need().users(c.req.valid("param").id, c.req.valid("query")) as never }, 200)));

  app.openapi(createRoute({ method: "get", path: "/{id}/sessions", tags: T, summary: "List users' conversations",
    request: { params: idParam, query: z.object({ user: z.string().optional() }) }, responses: { 200: json(okOf(z.array(any)), "Conversations"), ...errors } }),
  (c) => guard(c, () => c.json({ ok: true as const, data: need().sessionsFor(admin(c.req.valid("param").id), c.req.valid("query")) as never }, 200)));

  app.openapi(createRoute({ method: "delete", path: "/{id}/users/{user}", tags: T, summary: "Erase a user",
    description: "Their conversations, memory, runs, files and the tasks their runs started (GDPR erasure). keyId: the app (key) the user belongs to.",
    request: { params: userParams, query: z.object({ keyId: z.string() }) }, responses: { 200: json(okOf(any), "Erased"), ...errors } }),
  (c) => guard(c, async () => {
    const p = c.req.valid("param");
    return c.json({ ok: true as const, data: await need().eraseUser(admin(p.id), p.user, c.req.valid("query").keyId) as never }, 200);
  }));

  return app;
}
