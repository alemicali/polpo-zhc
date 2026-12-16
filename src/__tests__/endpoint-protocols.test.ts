import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EndpointService, VOICE_TURN_NOTE, type EndpointRunner, type TurnEvent } from "../endpoints/service.js";
import { agentBody, VOICE_TOKEN_HEADER, VOICE_TURN_HEADER } from "../endpoints/elevenlabs.js";
import { endpointPublicRoutes, parseChatCompletion } from "../server/routes/endpoints.js";

function memoryVault() {
  const data = new Map<string, any>();
  return {
    get: async (a: string, s: string) => data.get(`${a}|${s}`),
    set: async (a: string, s: string, e: any) => { data.set(`${a}|${s}`, e); },
    remove: async (a: string, s: string) => data.delete(`${a}|${s}`),
  } as any;
}

let dir: string;
let svc: EndpointService;
let calls: { content: string; system?: string; sessionId: string }[];
let elCalls: { method: string; url: string; body?: any }[];
let elKey: string | undefined;
let toolFirst: boolean;

const runner = (): EndpointRunner => {
  const sessions = new Map<string, string>();
  return {
    checkAgent: async (a) => (a === "helper" ? undefined : `no agent "${a}"`),
    connectorIds: async () => [],
    createSession: async ({ scope }) => { const id = `s${sessions.size + 1}`; sessions.set(id, scope); return id; },
    deleteSession: async () => {},
    turn: async (t, onEvent: (e: TurnEvent) => void) => {
      calls.push({ content: t.content as string, sessionId: t.sessionId, ...(t.system ? { system: t.system } : {}) });
      onEvent({ type: "turn", turnId: "turn-1" });
      if (toolFirst) {
        onEvent({ type: "tool", id: "c1", name: "search_web", state: "calling" });
        await new Promise((r) => setTimeout(r, 30));
        onEvent({ type: "tool", id: "c1", name: "search_web", state: "completed" });
      }
      const reply = "Ciao, come posso aiutarti?";
      for (const part of reply.match(/.{1,5}/gs) ?? []) { onEvent({ type: "text", delta: part }); await new Promise((r) => setTimeout(r, 2)); }
      return { text: reply };
    },
    abortTurn: async () => {},
    sessionCost: async () => 0,
    eraseMemory: async () => {},
    startTask: async () => ({ taskId: "t" }),
    taskSnapshot: async () => undefined,
    watchTask: () => () => {},
    cancelTask: async () => {},
    directTask: async () => {},
    deleteTask: async () => {},
    taskFile: async () => undefined,
  };
};

const fakeElevenLabs = async (url: string, init?: RequestInit): Promise<Response> => {
  const method = init?.method ?? "GET";
  elCalls.push({ method, url, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
  if ((init?.headers as Record<string, string>)?.["xi-api-key"] !== "el-key") return new Response(JSON.stringify({ detail: "bad key" }), { status: 401 });
  if (url.endsWith("/v1/convai/agents/create")) return Response.json({ agent_id: "agent_new" });
  if (url.includes("/get-signed-url")) return Response.json({ signed_url: "wss://api.elevenlabs.io/v1/convai/conversation?agent_id=agent_new&token=x" });
  if (url.includes("/conversation/token")) return Response.json({ token: "rtc-token", conversation_id: "conv_1" });
  return Response.json({});
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "polpo-endpoint-protocols-"));
  calls = []; elCalls = []; elKey = "el-key"; toolFirst = false;
  const vault = memoryVault();
  svc = new EndpointService({
    polpoDir: () => dir,
    vault: () => vault,
    publicBase: () => "https://polpo.example.com",
    runner,
    persistEveryMs: 1,
    publishEveryMs: 1,
    elevenLabsKey: async () => elKey,
    fetch: fakeElevenLabs,
  });
});
afterEach(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });

const app = () => endpointPublicRoutes({ service: () => svc });
async function endpoint(input: Record<string, unknown> = {}) {
  const e = await svc.create({ name: "Voice bot", agent: "helper", ...input });
  const { secret } = svc.createKey(e.id, { name: "App" });
  return { e, secret };
}
const post = (path: string, headers: Record<string, string>, body: unknown) =>
  app().request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("endpoint protocols", () => {
  it("an endpoint answers only through runs unless more protocols are turned on", async () => {
    const { e } = await endpoint();
    expect(e.protocols).toEqual(["runs"]);
    expect(e.urls).toEqual({ runs: "https://polpo.example.com/a/" + e.id + "/runs" });
    const both = await svc.update(e.id, { protocols: ["openai", "runs"] });
    expect(both.protocols).toEqual(["runs", "openai"]);
    expect(both.urls.openai).toBe(`https://polpo.example.com/a/${e.id}/v1`);
  });

  it("refuses protocols that cannot work together", async () => {
    await expect(svc.create({ name: "x", agent: "helper", protocols: [] })).rejects.toThrow(/protocols/);
    await expect(svc.create({ name: "x", agent: "helper", protocols: ["fax" as never] })).rejects.toThrow(/protocols/);
    await expect(svc.create({ name: "x", agent: "helper", mode: "task", protocols: ["openai"] })).rejects.toThrow(/turn mode/);
    await expect(svc.create({ name: "x", agent: "helper", protocols: ["voice"] })).rejects.toThrow(/voice needs openai/);
  });

  it("a protocol that is off answers 404", async () => {
    const { e, secret } = await endpoint({ protocols: ["openai"] });
    const runs = await post(`/${e.id}/runs`, { authorization: `Bearer ${secret}` }, { message: "hi" });
    expect(runs.status).toBe(404);
    expect(((await runs.json()) as any).error.code).toBe("protocol_disabled");
    const { e: e2, secret: s2 } = await endpoint();
    const chat = await post(`/${e2.id}/v1/chat/completions`, { authorization: `Bearer ${s2}` }, { messages: [{ role: "user", content: "hi" }] });
    expect(chat.status).toBe(404);
  });
});

describe("openai protocol", () => {
  it("answers a chat completion with the agent's reply, keeping the conversation in Polpo", async () => {
    const { e, secret } = await endpoint({ protocols: ["openai"] });
    const res = await post(`/${e.id}/v1/chat/completions`, { authorization: `Bearer ${secret}` }, {
      model: "whatever", user: "u-1", metadata: { session: "chat-9" },
      messages: [{ role: "system", content: "ignored" }, { role: "user", content: "old" }, { role: "assistant", content: "old reply" }, { role: "user", content: [{ type: "text", text: "Ciao!" }] }],
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.object).toBe("chat.completion");
    expect(body.model).toBe(e.id);
    expect(body.choices[0].message).toEqual({ role: "assistant", content: "Ciao, come posso aiutarti?" });
    // only the last user message is the turn
    expect(calls.at(-1)!.content).toBe("Ciao!");
    const runs = svc.listRunsFor({ endpointId: e.id, keyId: svc.require(e.id).keys[0]!.id, kind: "key" }, {});
    expect(runs.runs[0]).toMatchObject({ user: "u-1", session: "chat-9" });
  });

  it("streams OpenAI chunks and ends with [DONE]", async () => {
    const { e, secret } = await endpoint({ protocols: ["openai"] });
    const res = await post(`/${e.id}/v1/chat/completions`, { authorization: `Bearer ${secret}` }, { stream: true, messages: [{ role: "user", content: "hi" }] });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const raw = await res.text();
    const events = raw.split("\n\n").filter(Boolean).map((l) => l.replace(/^data: /, ""));
    expect(events.at(-1)).toBe("[DONE]");
    const chunks = events.slice(0, -1).map((j) => JSON.parse(j));
    expect(chunks[0].choices[0].delta.role).toBe("assistant");
    expect(chunks.map((c) => c.choices[0].delta.content ?? "").join("")).toBe("Ciao, come posso aiutarti?");
    expect(chunks.at(-1).choices[0].finish_reason).toBe("stop");
    expect(chunks.every((c) => c.object === "chat.completion.chunk")).toBe(true);
  });

  it("lists the endpoint as its one model", async () => {
    const { e, secret } = await endpoint({ protocols: ["openai"] });
    const res = await app().request(`/${e.id}/v1/models`, { headers: { authorization: `Bearer ${secret}` } });
    expect(((await res.json()) as any).data.map((m: any) => m.id)).toEqual([e.id]);
  });

  it("needs a last message from the user", () => {
    expect(() => parseChatCompletion({ messages: [{ role: "assistant", content: "x" }] }, {})).toThrow(/user's/);
    expect(() => parseChatCompletion({ messages: [] }, {})).toThrow(/messages/);
    expect(parseChatCompletion({ messages: [{ role: "user", content: "a" }], stream: true }, { session: "h" })).toEqual({ message: "a", session: "h", stream: true });
  });
});

describe("voice protocol (ElevenLabs)", () => {
  it("creates an ElevenLabs agent whose brain is the endpoint, and keeps it in step", async () => {
    const { e } = await endpoint({ protocols: ["runs", "openai", "voice"], voice: { language: "it", firstMessage: "Ciao!", voiceId: "MuTiG4dbrEGYEy3XP4iP" } });
    const create = elCalls.find((c) => c.url.endsWith("/v1/convai/agents/create"))!;
    const llm = create.body.conversation_config.agent.prompt;
    expect(llm.llm).toBe("custom-llm");
    expect(llm.custom_llm.url).toBe(`https://polpo.example.com/a/${e.id}/v1`);
    expect(llm.custom_llm.request_headers[VOICE_TOKEN_HEADER]).toEqual({ variable_name: "polpo_token" });
    expect(llm.custom_llm.request_headers[VOICE_TURN_HEADER]).toBe("1");
    expect(create.body.platform_settings.auth.enable_auth).toBe(true);
    expect(create.body.conversation_config.tts.voice_id).toBe("MuTiG4dbrEGYEy3XP4iP");
    expect(svc.require(e.id).voice).toMatchObject({ agentId: "agent_new", language: "it", firstMessage: "Ciao!" });
    expect(e.urls.voice).toBe(`https://polpo.example.com/a/${e.id}/voice/session`);

    elCalls = [];
    await svc.update(e.id, { voice: { firstMessage: "Dimmi" } });
    expect(elCalls.map((c) => `${c.method} ${c.url.replace("https://api.elevenlabs.io", "")}`)).toEqual(["PATCH /v1/convai/agents/agent_new"]);
    elCalls = [];
    await svc.update(e.id, { description: "nothing the voice cares about" });
    expect(elCalls).toEqual([]);
    await svc.update(e.id, { protocols: ["runs", "openai"] });
    expect(elCalls.map((c) => c.method)).toEqual(["DELETE"]);
    expect(svc.require(e.id).voice?.agentId).toBeUndefined();
  });

  it("refuses to turn voice on without an ElevenLabs key", async () => {
    elKey = undefined;
    await expect(svc.create({ name: "x", agent: "helper", protocols: ["openai", "voice"] })).rejects.toThrow(/ElevenLabs API key/);
  });

  it("starts a call for one user, and ElevenLabs' turns come back as that user's conversation", async () => {
    const { e, secret } = await endpoint({ protocols: ["openai", "voice"], voice: { toolFiller: "Un attimo." } });
    const start = await post(`/${e.id}/voice/session`, { authorization: `Bearer ${secret}` }, { user: "anna", session: "call-1" });
    expect(start.status).toBe(201);
    const s = await start.json() as any;
    expect(s).toMatchObject({ agentId: "agent_new", conversationToken: "rtc-token", user: "anna", session: "call-1" });
    expect(s.signedUrl).toMatch(/^wss:/);
    const token = s.dynamicVariables.polpo_token as string;
    expect(token).toMatch(/^put_/);

    // ElevenLabs calls the custom LLM with the token from the dynamic variable (no Authorization)
    toolFirst = true;
    const turn = await post(`/${e.id}/v1/chat/completions`, { authorization: "Bearer elevenlabs-placeholder", [VOICE_TOKEN_HEADER]: token, [VOICE_TURN_HEADER]: "1" }, { stream: true, messages: [{ role: "user", content: "Che tempo fa?" }] });
    const text = (await turn.text()).split("\n\n").filter((l) => l && l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6)).choices[0].delta.content ?? "").join("");
    expect(text).toBe("Un attimo. Ciao, come posso aiutarti?");
    expect(calls.at(-1)!.system).toContain(VOICE_TURN_NOTE);
    const run = svc.listRunsFor({ endpointId: e.id, keyId: svc.require(e.id).keys[0]!.id, kind: "key" }, {}).runs[0]!;
    expect(run).toMatchObject({ user: "anna", session: "call-1" });

    // the call's token speaks only for its own user and conversation
    const other = await post(`/${e.id}/v1/chat/completions`, { [VOICE_TOKEN_HEADER]: token }, { user: "bob", messages: [{ role: "user", content: "hi" }] });
    expect(other.status).toBe(403);
  });

  it("a call from the dashboard is a test", async () => {
    const { e } = await endpoint({ protocols: ["openai", "voice"] });
    const s = await svc.voiceSession(svc.require(e.id), { endpointId: e.id, keyId: "_dashboard", kind: "admin" }, { user: "dashboard" });
    const res = await post(`/${e.id}/v1/chat/completions`, { [VOICE_TOKEN_HEADER]: s.dynamicVariables.polpo_token! }, { messages: [{ role: "user", content: "prova" }] });
    expect(res.status).toBe(200);
    expect(svc.stats(e.id).runs).toBe(0);
  });

  it("speaks with the custom LLM through the endpoint's OpenAI address", () => {
    const body = agentBody({ name: "n", llmUrl: "https://x/a/e/v1", model: "e", voice: { provider: "elevenlabs", language: "en", maxDurationSeconds: 600 } }) as any;
    expect(body.conversation_config.agent.first_message).toBe("");
    expect(body.conversation_config.conversation.max_duration_seconds).toBe(600);
    expect(body.conversation_config.agent.dynamic_variables.dynamic_variable_placeholders).toEqual({ polpo_token: "" });
  });
});
