import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AgentEndpoint, EndpointRun, EndpointRunSummary, EndpointUserSummary } from "@polpo-ai/react";

// ── SDK mock: an in-memory set of endpoints behind useEndpoints / useEndpoint / useEndpointRuns / useRun ──
const state = vi.hoisted(() => ({
  endpoints: [] as AgentEndpoint[],
  runs: [] as EndpointRunSummary[],
  users: [] as EndpointUserSummary[],
  live: null as EndpointRun | null,
  calls: [] as Array<{ fn: string; args: unknown[] }>,
  listeners: new Set<() => void>(),
  bump() { state.listeners.forEach((l) => l()); },
}));

const voice = vi.hoisted(() => ({ started: [] as unknown[], ended: 0 }));
vi.mock("@elevenlabs/client", () => ({
  Conversation: {
    startSession: async (o: { onConnect?: (p: { conversationId: string }) => void; onMessage?: (p: { message: string; source: string }) => void }) => {
      voice.started.push(o);
      o.onConnect?.({ conversationId: "conv_1" });
      o.onMessage?.({ message: "Ciao!", source: "ai" });
      return { endSession: async () => { voice.ended++; }, setMicMuted: () => {} };
    },
  },
}));

vi.mock("@polpo-ai/react", async () => {
  const React = await import("react");
  const useVersion = () => {
    const [, set] = React.useState(0);
    React.useEffect(() => { const l = () => set((v) => v + 1); state.listeners.add(l); return () => { state.listeners.delete(l); }; }, []);
  };
  const call = (fn: string, ...args: unknown[]) => { state.calls.push({ fn, args }); };
  const key = (id: string, name: string) => ({ id, name, hint: "pak_Ab12…", status: "active" as const, createdAt: "2026-12-10T10:00:00Z" });
  const client = {
    getEndpointRun: async (id: string, runId: string) => { call("getEndpointRun", id, runId); return { ...state.live!, errorDetail: "TypeError: boom\n    at turn.ts:12" }; },
  };
  return {
    usePolpo: () => ({ client }),
    useAgents: () => ({ agents: [{ name: "support" }, { name: "dev" }] }),
    useAgentVersions: () => ({ data: { versions: [{ version: "3" }, { version: "2" }], state: { production: "3" } } }),
    useConnectors: () => ({ connectors: [{ id: "crm", name: "CRM" }] }),
    useEngines: () => ({ engines: { profiles: [{ id: "fast-voice", harness: "polpo", model: "openai-codex:gpt-6.2-sol" }], gateways: [{ id: "oauth-openai-codex", label: "ChatGPT" }], defaultProfile: "polpo" } }),
    connectorLabel: (c: { name?: string; id: string }) => c.name ?? c.id,
    useEndpoints: () => {
      useVersion();
      return {
        endpoints: state.endpoints, isLoading: false, error: null, refetch: async () => {},
        createEndpoint: async (input: { name: string; agent: string }) => {
          call("createEndpoint", input);
          const e = { ...state.endpoints[0]!, id: "faq-bot-1a2b3c4d", name: input.name, agent: input.agent, keys: [], url: "https://host.ts.net/lumea/a/faq-bot-1a2b3c4d" };
          state.endpoints = [...state.endpoints, e];
          state.bump();
          return e;
        },
        updateEndpoint: async (id: string, input: unknown) => { call("updateEndpoint", id, input); return state.endpoints.find((e) => e.id === id); },
        deleteEndpoint: async (id: string) => { call("deleteEndpoint", id); },
      };
    },
    useEndpoint: (id: string) => {
      useVersion();
      return {
        endpoint: state.endpoints.find((e) => e.id === id), isLoading: false, error: null, refetch: async () => {},
        createKey: async (o: { name: string }) => { call("createKey", id, o); return { key: key("key_new", o.name), secret: "pak_first_secret_value" }; },
        rotateKey: async (keyId: string, overlap: number) => { call("rotateKey", id, keyId, overlap); return { key: key(keyId, "Acme web"), secret: "pak_rotated_secret_value" }; },
        revokeKey: async (keyId: string) => { call("revokeKey", id, keyId); },
        updateKey: async (keyId: string, o: unknown) => { call("updateKey", id, keyId, o); },
        revokeTokens: async () => { call("revokeTokens", id); },
        test: async (req: unknown) => { call("test", id, req); return state.live!; },
        startVoiceSession: async (o: unknown) => {
          call("startVoiceSession", id, o);
          return { agentId: "agent_x", signedUrl: "wss://x", conversationToken: "rtc", dynamicVariables: { polpo_token: "put_x" }, user: "dashboard", session: "default", expiresAt: "2026-12-16T20:00:00Z" };
        },
        cancelRun: async () => {},
        eraseUser: async (user: string, keyId: string) => { call("eraseUser", id, user, keyId); return { runs: 4, sessions: 2 }; },
        update: async () => undefined, remove: async () => {},
      };
    },
    useEndpointRuns: (id: string, f: { status?: string[] }) => {
      useVersion();
      call("useEndpointRuns", id, f.status ?? []);
      return { runs: state.runs.filter((r) => !f.status?.length || f.status.includes(r.status)), hasMore: false, isLoading: false, error: null, refetch: async () => {}, loadMore: async () => {} };
    },
    useEndpointUsers: () => ({ users: state.users, isLoading: false, error: null, refetch: async () => {} }),
    useRun: (o: { endpointId: string; runId: string }) => {
      useVersion();
      const run = state.live && state.live.id === o.runId ? state.live : undefined;
      const ended = run ? ["completed", "failed", "cancelled"].includes(run.status) : false;
      return {
        run, status: run?.status, text: run?.text ?? "", output: run?.output, steps: run?.steps ?? [], files: [], error: run?.error,
        ended, isLoading: false, connection: ended ? "ended" : "open",
        cancel: async () => { call("cancelRun", o.endpointId, o.runId); }, sendMessage: async () => {}, resync: () => {},
      };
    },
  };
});

import { MemoryRouter } from "react-router-dom";
import { EndpointsPage } from "../src/pages/endpoints";
import { formOf, inputOf, isUserSafeTool } from "../src/lib/endpoints";

const endpoint = (extra: Partial<AgentEndpoint> = {}): AgentEndpoint => ({
  id: "support-9f8e7d6c", name: "Support assistant", enabled: true, agent: "support", mode: "turn", tools: ["memory_get"],
  limits: { syncTimeoutSeconds: 60, maxSteps: 8, rateLimitPerMinute: 60, userRateLimitPerMinute: 10, maxActiveRunsPerUser: 3, maxInputBytes: 65536, runRetention: 1000 },
  allowedOrigins: [], createdAt: "2026-12-10T10:00:00Z", updatedAt: "2026-12-10T10:00:00Z",
  keys: [{ id: "key_1", name: "Acme web", hint: "pak_Ab12…", status: "active", createdAt: "2026-12-10T10:00:00Z", budget: { dailyUsd: 5 } }],
  url: "https://host.ts.net/lumea/a/support-9f8e7d6c",
  stats: { runs: 12, active: 1, users: 3, todayUsd: 0.42, monthUsd: 3.1, lastRunAt: new Date(Date.now() - 120_000).toISOString() },
  ...extra,
} as AgentEndpoint);

const run = (extra: Partial<EndpointRun> = {}): EndpointRun => ({
  id: "run_1", endpointId: "support-9f8e7d6c", keyId: "key_1", user: "u-42", session: "default", mode: "turn", status: "running",
  createdAt: "2026-12-14T09:00:00Z", text: "Hello, how", steps: [{ at: "2026-12-14T09:00:01Z", kind: "tool", label: "memory_get", state: "done" }],
  ...extra,
} as EndpointRun);

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
  state.endpoints = [endpoint()];
  state.runs = [
    { id: "run_1", status: "running", user: "u-42", session: "default", createdAt: "2026-12-14T09:00:00Z", preview: "Hello, how" } as EndpointRunSummary,
    { id: "run_0", status: "failed", user: "u-7", session: "s1", createdAt: "2026-12-13T09:00:00Z", error: "The agent failed" } as EndpointRunSummary,
  ];
  state.users = [{ user: "u-42", keyId: "key_1", sessions: 2, runs: 4, costUsd: 0.12, lastRunAt: "2026-12-14T09:00:00Z" } as EndpointUserSummary];
  state.live = run();
  state.calls = [];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const buttons = (text: string | RegExp) => [...document.querySelectorAll("button")].filter((b) => (typeof text === "string" ? b.textContent?.trim() === text : text.test(b.textContent ?? "")));
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };
const tab = async (name: string) => {
  const t = [...document.querySelectorAll('[role="tab"]')].find((x) => x.textContent?.trim().startsWith(name))!;
  await act(async () => { t.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  await flush();
};
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
/** Radix Select: open it from the keyboard, then pick an option by its text. */
async function pick(trigger: Element | null, option: RegExp) {
  expect(trigger).toBeTruthy();
  const t = trigger as HTMLElement;
  await act(async () => { t.focus(); t.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  const opt = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => option.test(o.textContent ?? ""));
  expect(opt, String(option)).toBeTruthy();
  await act(async () => { opt!.focus(); opt!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await flush();
}
const render = async (path = "/endpoints") => {
  await act(async () => root.render(<MemoryRouter initialEntries={[path]}><EndpointsPage /></MemoryRouter>));
  await flush();
};

test("tools: only the strict user-safe list and one named connector's tools", () => {
  for (const ok of ["memory_get", "memory_save", "memory_append", "memory_update", "http_fetch", "search_web", "search_find_similar", "mcp__crm__*", "mcp__crm__find_contact", "mcp__my-crm_v2__list"]) expect(isUserSafeTool(ok), ok).toBe(true);
  for (const bad of ["search_*", "web_search", "web_fetch", "mcp__*", "mcp____*", "bash", "memory_*", "mcp__crm", "write_file"]) expect(isUserSafeTool(bad), bad).toBe(false);
  const { errors } = inputOf({ ...formOf(), name: "x", agent: "support", extraTools: "search_*\nmcp__*" });
  expect(errors.join("\n")).toMatch(/Tool "search_\*": not available/);
  expect(errors.join("\n")).toMatch(/Tool "mcp__\*": not available/);
  // a stored single connector tool goes back into "Other tools"
  expect(formOf(endpoint({ tools: ["memory_get", "mcp__crm__*", "mcp__crm__find"] }))).toMatchObject({ tools: ["memory_get", "mcp__crm__*"], extraTools: "mcp__crm__find" });
});

test("the list, New endpoint with validation, then the keys tab: a key's secret is shown once", async () => {
  await render();
  const row = $('[data-endpoint="support-9f8e7d6c"]')!;
  expect(row.textContent).toContain("Support assistant");
  expect(row.textContent).toContain("https://host.ts.net/lumea/a/support-9f8e7d6c");
  expect(row.querySelector('[data-testid="row-keys"]')!.textContent).toBe("1 key");
  expect(row.querySelector('[data-testid="row-stats"]')!.textContent).toBe("12 runs · 3 users · $0.42 today");
  expect(row.textContent).toMatch(/2 min ago/);

  await click(buttons(/New endpoint/)[0]!);
  const dialog = $('[data-testid="create-endpoint"]')!;
  expect(dialog.querySelector('[data-testid="connector-warning"]')!.textContent).toMatch(/agent's own account/);
  await click(buttons("Create")[0]!);
  expect($('[data-testid="endpoint-form-errors"]')!.textContent).toMatch(/Name: required.*Agent: pick one/s);
  expect(state.calls.some((c) => c.fn === "createEndpoint")).toBe(false);
  await type(dialog.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, "FAQ bot");
  await type(dialog.querySelector<HTMLTextAreaElement>('textarea[aria-label="Input schema"]')!, "{ nope");
  expect(dialog.querySelector('[data-testid="Input schema-error"]')).toBeTruthy();
  await type(dialog.querySelector<HTMLTextAreaElement>('textarea[aria-label="Input schema"]')!, '{"type":"object"}');
  await click(dialog.querySelector('[aria-label="memory_save"]')!);
  await click(dialog.querySelector('[aria-label="Connector crm"]')!);
  await type(dialog.querySelector<HTMLTextAreaElement>('textarea[aria-label="Allowed origins"]')!, "https://app.example.com");
  await pick(dialog.querySelector('[aria-label="Agent"]'), /^support$/);
  await pick(dialog.querySelector('[aria-label="Agent version"]'), /^v2$/);
  // picking the agent cleared its connectors: tick the connector again
  await click(dialog.querySelector('[aria-label="Connector crm"]')!);
  await click(buttons("Create")[0]!);
  expect(state.calls.find((c) => c.fn === "createEndpoint")!.args[0]).toMatchObject({
    name: "FAQ bot", agent: "support", agentVersion: "2", mode: "turn", inputSchema: { type: "object" }, outputSchema: null,
    tools: ["memory_save", "mcp__crm__*"], allowedOrigins: ["https://app.example.com"], task: null, connectors: null,
  });
  // created: the sheet opens on Keys so the app gets its key
  expect($('[data-testid="endpoint-sheet"]')).toBeTruthy();
  expect($('[data-testid="key-list"]')!.textContent).toMatch(/No keys yet/);
});

test("an endpoint's sheet: URL and curl, keys (create → secret once, rotate with overlap, revoke all tokens), runs live with errorDetail, test, users erase", async () => {
  await render("/endpoints?endpoint=support-9f8e7d6c");
  const sheet = $('[data-testid="endpoint-sheet"]')!;
  expect(sheet.querySelector('[data-testid="copy-url"]')!.textContent).toBe("https://host.ts.net/lumea/a/support-9f8e7d6c");
  const curl = sheet.querySelector('[data-testid="copy-curl"]')!.textContent!;
  expect(curl).toContain("curl -X POST 'https://host.ts.net/lumea/a/support-9f8e7d6c/runs'");
  expect(curl).toContain("Authorization: Bearer <pak_ key>");
  expect(sheet.querySelector('[data-testid="copy-token-curl"]')!.textContent).toContain("/tokens");

  await tab("Keys");
  expect($('[data-key="key_1"]')!.textContent).toContain("$5.00/day");
  await type($<HTMLInputElement>('input[aria-label="Key name"]')!, "Beta mobile");
  await type($<HTMLInputElement>('input[aria-label="Daily budget"]')!, "2.5");
  await click(buttons(/Create key/)[0]!);
  expect(state.calls.find((c) => c.fn === "createKey")!.args).toEqual(["support-9f8e7d6c", { name: "Beta mobile", dailyUsd: 2.5 }]);
  expect($('[data-testid="secret-dialog"]')!.textContent).toMatch(/shown only now.*won't see it again/s);
  expect($('[data-testid="secret-value"]')!.textContent).toBe("pak_first_secret_value");
  await click(buttons("I copied it")[0]!);
  expect($('[data-testid="secret-value"]')).toBeNull();

  await click($('[data-key="key_1"]')!.querySelector("button:nth-of-type(2)")!);
  expect($('[data-testid="rotate-key"]')).toBeTruthy();
  await click(buttons("Rotate").at(-1)!);
  expect(state.calls.find((c) => c.fn === "rotateKey")!.args).toEqual(["support-9f8e7d6c", "key_1", 86400]);
  expect($('[data-testid="secret-value"]')!.textContent).toBe("pak_rotated_secret_value");
  await click(buttons("I copied it")[0]!);

  await click(buttons(/Revoke all user tokens/)[0]!);
  expect(state.calls.some((c) => c.fn === "revokeTokens")).toBe(false);
  await click(buttons("Revoke all")[0]!);
  expect(state.calls.some((c) => c.fn === "revokeTokens")).toBe(true);

  await tab("Runs");
  expect($('[data-testid="run-list"]')!.textContent).toContain("The agent failed");
  await click(buttons("Failed").find((b) => b.dataset.filter === "failed")!);
  expect(state.calls.filter((c) => c.fn === "useEndpointRuns").at(-1)!.args).toEqual(["support-9f8e7d6c", ["failed"]]);
  await click(buttons("All")[0]!);
  await click($('[data-run="run_1"]')!);
  const view = $('[data-testid="run-view"]')!;
  expect(view.querySelector('[data-testid="run-text"]')!.textContent).toContain("Hello, how");
  expect(view.querySelector('[data-testid="run-steps"]')!.textContent).toContain("memory_get");
  // the run streams on and fails: the owner's error detail is read once it ended
  await act(async () => { state.live = run({ status: "failed", text: "Hello, how can I", error: "The agent failed" }); state.bump(); });
  await flush();
  expect(state.calls.some((c) => c.fn === "getEndpointRun")).toBe(true);
  expect($('[data-testid="run-error-detail"]')!.textContent).toContain("TypeError: boom");
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await flush();

  await tab("Test");
  await type($<HTMLTextAreaElement>('textarea[aria-label="Test message"]')!, "Ping");
  await click(buttons("Run")[0]!);
  expect(state.calls.find((c) => c.fn === "test")!.args).toEqual(["support-9f8e7d6c", { message: "Ping", user: "dashboard" }]);

  await tab("Users");
  const user = $('[data-user="u-42"]')!;
  expect(user.textContent).toContain("Acme web");
  await click(user.querySelector("button")!);
  expect(state.calls.some((c) => c.fn === "eraseUser")).toBe(false);
  await click(buttons("Erase").at(-1)!);
  expect(state.calls.find((c) => c.fn === "eraseUser")!.args).toEqual(["support-9f8e7d6c", "u-42", "key_1"]);
});

test("task mode: picked like turn, with its own tools and machine settings, saved with them", async () => {
  // an endpoint in task mode
  state.endpoints = [endpoint({ mode: "task", tools: ["bash", "mcp__crm__*"], task: { provider: "daytona", timeoutMinutes: 30 } })];
  await render("/endpoints?endpoint=support-9f8e7d6c");
  expect($('[data-endpoint="support-9f8e7d6c"]')!.textContent).toContain("Task");
  expect($('[data-testid="task-mode-notice"]')!.textContent).toMatch(/their memory only, no vault/);
  await tab("Settings");
  // the task's tools (files and shell in its own machine), not the turn's memory tools
  const tools = $('[data-testid="endpoint-tools"]')!;
  expect(tools.querySelector('[aria-label="bash"]')).not.toBeNull();
  expect(tools.querySelector('[aria-label="memory_save"]')).toBeNull();
  const fields = $('[data-testid="task-fields"]')!;
  expect(fields.querySelector('[aria-label="Machine provider"]')!.hasAttribute("disabled")).toBe(false);
  await type($<HTMLInputElement>('[data-testid="task-fields"] input[aria-label="Time limit"]')!, "45");
  await click(buttons("Save").at(-1)!);
  const [, input] = state.calls.find((c) => c.fn === "updateEndpoint")!.args as [string, Record<string, unknown>];
  expect(input).toMatchObject({ mode: "task", tools: ["bash", "mcp__crm__*"], task: { provider: "daytona", timeoutMinutes: 45 } });
});

test("protocols: runs by default; OpenAI and voice need turn mode, voice needs OpenAI and no output schema", () => {
  expect(formOf().protocols).toEqual(["runs"]);
  const base = { ...formOf(), name: "x", agent: "support" };
  expect(inputOf({ ...base, protocols: ["voice", "runs", "openai"] }).input.protocols).toEqual(["runs", "openai", "voice"]);
  expect(inputOf({ ...base, protocols: [] }).errors.join("\n")).toMatch(/at least one/);
  expect(inputOf({ ...base, protocols: ["voice"] }).errors.join("\n")).toMatch(/Voice needs OpenAI/);
  expect(inputOf({ ...base, mode: "task", protocols: ["openai"] }).errors.join("\n")).toMatch(/turn mode/);
  expect(inputOf({ ...base, protocols: ["openai", "voice"], outputSchema: '{"type":"object"}' }).errors.join("\n")).toMatch(/spoken/);
  const { input, errors } = inputOf({ ...base, protocols: ["openai", "voice"], voice: { ...base.voice, firstMessage: " Ciao! ", toolFiller: "Un attimo.", maxDurationMinutes: "10" } });
  expect(errors).toEqual([]);
  expect(input.voice).toEqual({ voiceId: null, language: "it", firstMessage: "Ciao!", ttsModel: null, toolFiller: "Un attimo.", maxDurationSeconds: 600 });
  // voice off: no voice settings sent
  expect(inputOf({ ...base, protocols: ["openai"] }).input.voice).toBeUndefined();
});

test("engine: the agent's by default; its own (profile, model, effort, params) over it, checked per mode", () => {
  expect(formOf().engine.own).toBe(false);
  const base = { ...formOf(), name: "x", agent: "support" };
  expect(inputOf(base).input.engine).toBeNull();
  const own = { ...base.engine, own: true, model: " openai-codex:gpt-6.2-sol ", effort: "medium" };
  const { input, errors } = inputOf({ ...base, engine: own });
  expect(errors).toEqual([]);
  expect(input.engine).toEqual({ model: "openai-codex:gpt-6.2-sol", params: { effort: "medium" } });
  expect(inputOf({ ...base, engine: { ...base.engine, own: true } }).errors.join("\n")).toMatch(/pick a profile/);
  expect(inputOf({ ...base, engine: { ...own, harness: "codex" } }).errors.join("\n")).toMatch(/Polpo's engine/);
  expect(inputOf({ ...base, engine: { ...own, params: "[1]" } }).errors.join("\n")).toMatch(/JSON object/);
  expect(inputOf({ ...base, mode: "task", engine: { ...own, gateway: "gw" } }).errors.join("\n")).toMatch(/task mode takes/);
  expect(inputOf({ ...base, mode: "task", effort: "low", engine: own }).errors.join("\n")).toMatch(/set one/);
  // round trip from the stored selection
  expect(formOf(endpoint({ engine: { profile: "fast-voice", params: { effort: "low", maxTurns: 4 } } })).engine).toMatchObject({ own: true, profile: "fast-voice", effort: "low", params: expect.stringContaining("maxTurns") });
});

test("an endpoint with OpenAI and voice: their addresses, the ElevenLabs agent, settings saved, a test call", async () => {
  state.endpoints = [endpoint({
    protocols: ["runs", "openai", "voice"],
    urls: { runs: "https://host.ts.net/lumea/a/support-9f8e7d6c/runs", openai: "https://host.ts.net/lumea/a/support-9f8e7d6c/v1", voice: "https://host.ts.net/lumea/a/support-9f8e7d6c/voice/session" },
    voice: { provider: "elevenlabs", agentId: "agent_x", language: "it", maxDurationSeconds: 900, syncedAt: "2026-12-16T10:00:00Z" },
  })];
  voice.started = []; voice.ended = 0;
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => ({}) } });
  await render("/endpoints?endpoint=support-9f8e7d6c");
  expect($('[data-testid="copy-openai-url"]')!.textContent).toBe("https://host.ts.net/lumea/a/support-9f8e7d6c/v1");
  expect($('[data-testid="copy-openai-curl"]')!.textContent).toContain("/v1/chat/completions");
  expect($('[data-testid="copy-voice-curl"]')!.textContent).toContain("/voice/session");
  expect(document.body.textContent).toContain("agent_x");

  await tab("Settings");
  expect($('[data-testid="voice-fields"]')).not.toBeNull();
  await type($<HTMLInputElement>('input[aria-label="First message"]')!, "Ciao!");
  await click(buttons("Save").at(-1)!);
  const [, input] = state.calls.find((c) => c.fn === "updateEndpoint")!.args as [string, Record<string, unknown>];
  expect(input).toMatchObject({ protocols: ["runs", "openai", "voice"], voice: { firstMessage: "Ciao!", language: "it", maxDurationSeconds: 900 } });

  await tab("Test");
  await click($('[data-testid="voice-start"]')!);
  expect(state.calls.find((c) => c.fn === "startVoiceSession")!.args).toEqual(["support-9f8e7d6c", { user: "dashboard" }]);
  expect(voice.started[0]).toMatchObject({ signedUrl: "wss://x", connectionType: "websocket", dynamicVariables: { polpo_token: "put_x" } });
  expect($('[data-testid="voice-transcript"]')!.textContent).toContain("Ciao!");
  await click($('[data-testid="voice-stop"]')!);
  expect(voice.ended).toBe(1);
});
