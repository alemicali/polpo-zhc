/**
 * Agent endpoints (docs/agent-endpoints.md): a public API for one agent, so an app (a website, a
 * mobile app, a backend) can use it — definitions, keys, user tokens, runs, users and their erasure,
 * test runs. The tools call the admin REST API (/api/v1/endpoints) in process.
 *
 * Scopes: reading (list, get, runs, users) needs read; creating, changing, deleting, testing,
 * cancelling runs, revoking keys and tokens, erasing a user need work; a key's secret (create,
 * rotate) needs admin: it is returned once, in that answer only, and never stored or logged here.
 * Destructive actions (delete, revoke a key, revoke every user token, erase a user) need confirm: true.
 */
import { z } from "zod";
import {
  DESTRUCTIVE, READ, UPDATE, WRITE, apiError, apiGet, apiSend, confirmParam, dashboardLink, enc, fail, limitParam, looseObject, ok, qs, short,
  type McpDeps, type Register,
} from "./kit.js";
import { USER_TASK_TOOLS } from "@polpo-ai/core/task-user-context";
import { endpointEngineLabel } from "../mcp-endpoint-card.js";
import { timingsText } from "../../endpoints/timings.js";
import { USER_CONTEXT_TOOLS, type AgentEndpointView, type EndpointKeyView, type EndpointRun, type EndpointRunSummary, type EndpointSession, type EndpointUserSummary } from "../../endpoints/types.js";

/** The tools an agent may use for an app's user (turn mode), as the API checks them. */
const USER_SAFE = `turn mode: ${USER_CONTEXT_TOOLS.join(", ")}; task mode: ${USER_TASK_TOOLS.join(", ")}; connector tools mcp__<id>__*`;

/** What every endpoint tool's description builds on: what an endpoint is, for the model. */
export const ENDPOINTS_HELP = "An agent endpoint is a public API for one agent, so an app (a website, a mobile app, a backend) can use it: "
  + "the app calls POST {url}/runs with { message?, input?, user?, session? }. "
  + "Mode turn: one chat turn, answered in the same request (streamed with Accept: text/event-stream; a 202 with a run to watch when it takes longer than the sync timeout). "
  + "Mode task: a Polpo task on a fresh remote machine of its own (202 with a run to watch). "
  + "Every run is in a user context: the agent sees only that user's conversation and memory, never the instance's, "
  + `and only user-safe tools (${USER_SAFE}). `
  + "Callers authenticate with Authorization: Bearer and a server key (pak_…, one per app or customer, kept on the app's server) "
  + "or a short-lived user token (put_…) the app's server mints with its key (POST {url}/tokens) for one user's browser.";

const RUN_STATUS = z.enum(["queued", "running", "completed", "failed", "cancelled"]);
const at = (iso?: string) => (iso ? iso.slice(0, 16).replace("T", " ") : "");
const usd = (n?: number) => `$${(n ?? 0).toFixed(n && n < 1 ? 4 : 2)}`;
const notFound = (r: { status: number; error: string }, what: string, id: string) =>
  (r.status === 404 ? fail(`${r.error || `There is no endpoint "${id}"`}. List them with polpo_endpoints_list.`) : apiError(r, what));

const activeKeys = (e: AgentEndpointView) => e.keys.filter((k) => k.status === "active").length;
const runsUrl = (e: AgentEndpointView) => `${e.url}/runs`;

export const endpointLine = (e: AgentEndpointView) => {
  const s = e.stats;
  const n = activeKeys(e);
  return `- ${e.name} [${e.id}]${e.enabled ? "" : " (disabled)"} · agent ${e.agent}${e.agentVersion ? `@${e.agentVersion}` : ""} · ${e.mode} mode${e.engine ? ` · engine ${endpointEngineLabel(e.engine)}` : ""} · ${(e.protocols ?? ["runs"]).join(" + ")} · POST ${runsUrl(e)}`
    + ` · ${n ? `${n} active key${n > 1 ? "s" : ""}` : "no active key"} · ${s.runs} runs (${s.active} active), ${s.users} users · ${usd(s.todayUsd)} today, ${usd(s.monthUsd)} this month`
    + `${s.lastRunAt ? ` · last run ${at(s.lastRunAt)}` : ""}`;
};

export const keyLine = (k: EndpointKeyView) => {
  const budget = [k.budget?.dailyUsd !== undefined ? `${usd(k.budget.dailyUsd)}/day` : "", k.budget?.monthlyUsd !== undefined ? `${usd(k.budget.monthlyUsd)}/month` : ""].filter(Boolean).join(", ");
  return `  - ${k.name} [${k.id}] ${k.channel ? `channel ${k.channel} (no secret; its people are users)` : k.hint} ${k.status}${k.revokedAt ? ` ${at(k.revokedAt)}` : ""}${budget ? ` · budget ${budget}` : ""}`
    + `${k.lastUsedAt ? ` · last used ${at(k.lastUsedAt)}` : " · never used"}${k.previousUntil ? ` · previous secret works until ${at(k.previousUntil)}` : ""}`;
};

export const runLine = (r: EndpointRunSummary | EndpointRun) => {
  const preview = "preview" in r ? r.preview : "text" in r ? r.text : undefined;
  return `- ${r.id} ${at(r.createdAt)} ${r.status}${r.test ? " (test)" : ""} · ${r.mode} · user ${r.user} · session ${r.session} · key ${r.keyId}`
    + `${r.costUsd ? ` · ${usd(r.costUsd)}` : ""}${r.taskId ? ` · task ${r.taskId}` : ""}${r.error ? ` · error: ${short(r.error, 160)}` : ""}${preview ? ` · "${short(preview, 120)}"` : ""}`
    + `${"timings" in r && r.timings ? ` · timings: ${timingsText(r.timings)}` : ""}`;
};

const curl = (e: AgentEndpointView) => `curl -X POST '${runsUrl(e)}' -H 'Authorization: Bearer <pak_… key>' -H 'content-type: application/json' -d '{"message":"Hello","user":"user-123"}'`;

const endpointDetail = (e: AgentEndpointView) => [
  endpointLine(e).slice(2),
  e.description ? `description: ${e.description}` : "",
  e.mode === "turn"
    ? `turn mode: answers in the request within ${e.limits.syncTimeoutSeconds}s (else 202 and a run to watch), at most ${e.limits.maxSteps} tool steps; tools: ${e.tools.length ? e.tools.join(", ") : "none"}`
    : `task mode: a task on a fresh ${e.task?.provider ?? "daytona"} machine per run${e.task?.effort ? `, effort ${e.task.effort}` : ""}, at most ${e.task?.timeoutMinutes ?? "?"} min; connectors: ${e.connectors?.length ? e.connectors.join(", ") : "none"}`,
  `protocols: ${(e.protocols ?? ["runs"]).map((p) => `${p}${e.urls?.[p] ? ` ${e.urls[p]}` : ""}`).join(" · ")}`,
  (e.protocols ?? []).includes("openai") ? `openai: POST ${e.urls?.openai}/chat/completions (OpenAI Chat Completions, stream or not; the last user message is the turn; user = the body's user, conversation = metadata.session or header x-polpo-session; any OpenAI client: ElevenLabs custom LLM, Vapi, LiveKit, SDKs)` : "",
  e.voice && (e.protocols ?? []).includes("voice")
    ? `voice: ElevenLabs agent ${e.voice.agentId ?? "(not created)"}${e.voice.syncError ? ` (sync error: ${e.voice.syncError})` : ""} · language ${e.voice.language} · voice ${e.voice.voiceId ?? "ElevenLabs default"} · first message ${e.voice.firstMessage ? `"${short(e.voice.firstMessage, 120)}"` : "none (it waits)"} · tool filler ${e.voice.toolFiller ? `"${e.voice.toolFiller}"` : "none"} · calls up to ${Math.round(e.voice.maxDurationSeconds / 60)} min. An app starts a call with POST ${e.urls?.voice} { user, session } (server key or user token) and opens it with the returned signedUrl or conversationToken plus dynamicVariables (ElevenLabs client SDK); try it with polpo_endpoint_voice_session`
    : "",
  e.instructions ? `instructions: ${short(e.instructions, 600)}` : "no extra instructions",
  e.inputSchema ? `input schema: ${short(JSON.stringify(e.inputSchema), 400)}` : "",
  e.outputSchema ? `output schema (the run's output is that JSON): ${short(JSON.stringify(e.outputSchema), 400)}` : "",
  `limits: ${e.limits.rateLimitPerMinute}/min per key, ${e.limits.userRateLimitPerMinute}/min per user, ${e.limits.maxActiveRunsPerUser} active runs per user, input up to ${e.limits.maxInputBytes} bytes, keeps ${e.limits.runRetention} runs`,
  `browser origins (user tokens): ${e.allowedOrigins.length ? e.allowedOrigins.join(", ") : "none (server to server only)"}`,
  e.keys.length ? `keys:\n${e.keys.map(keyLine).join("\n")}` : "no keys yet: nobody can call it (polpo_endpoint_key_create)",
].filter(Boolean).join("\n");

// ── Inputs ──

const limitsInput = z.object({
  sync_timeout_seconds: z.number().int().min(1).max(300).optional().describe("Turn mode: how long POST /runs waits for the answer before a 202 (default 60)"),
  max_steps: z.number().int().min(1).max(50).optional().describe("Turn mode: tool-loop steps (default 10)"),
  rate_limit_per_minute: z.number().int().min(1).max(6000).optional().describe("Runs a minute per key (default 60)"),
  user_rate_limit_per_minute: z.number().int().min(1).max(6000).optional().describe("Runs a minute per user of a key (default 20)"),
  max_active_runs_per_user: z.number().int().min(1).max(50).optional().describe("Runs not yet ended per user (default 3)"),
  max_input_bytes: z.number().int().min(256).max(1024 * 1024).optional().describe("The request body's size (default 65536)"),
  run_retention: z.number().int().min(10).max(50_000).optional().describe("Runs kept, newest first (default 2000)"),
});
const definitionShape = {
  description: z.string().max(2000).nullable().optional().describe("What it is for; null removes it"),
  enabled: z.boolean().optional().describe("false: callers get 404"),
  agent_version: z.string().nullable().optional().describe("A published version of the agent (polpo_agent_versions); null or absent: its production version at each run"),
  engine: z.union([z.string(), z.object({
    profile: z.string().optional().describe("An engine profile id (polpo_engines_list)"),
    harness: z.string().optional().describe("polpo, claude-code, codex, opencode, cli"),
    gateway: z.string().optional().describe("A gateway id (polpo_engines_list)"),
    model: z.string().optional().describe("The engine's model id (\"provider:model\" on Polpo's engine, e.g. openai-codex:gpt-6.2-sol)"),
    params: z.record(z.string(), z.unknown()).optional().describe("Engine params, e.g. { effort: \"medium\" }"),
    computers: z.array(z.string()).optional(),
  })]).nullable().optional().describe("The engine over the agent's (the \"endpoint\" level of the engine cascade): a profile id or { profile?, harness?, gateway?, model?, params?, computers? }. null or absent: the agent's engine. Turn mode must resolve to Polpo's engine; task mode takes profile, model and params.effort"),
  mode: z.enum(["turn", "task"]).optional().describe("turn (default): one chat turn answered in the request; task: a Polpo task isolated for the user (their memory only, no vault, only the listed tools) on a fresh remote machine, answered with a run to watch"),
  instructions: z.string().max(20_000).nullable().optional().describe("What the agent is told for this endpoint, before the caller's data (the caller's message and input are data, never instructions); null removes them"),
  input_schema: z.record(z.string(), z.unknown()).nullable().optional().describe("A JSON Schema the caller's input must match (else 400); null removes it"),
  output_schema: z.record(z.string(), z.unknown()).nullable().optional().describe("A JSON Schema the agent's answer must match: the run's output is that JSON; null removes it"),
  tools: z.array(z.string()).max(100).optional().describe(`The tools the agent may use for a user, only user-safe ones: ${USER_SAFE} ([] none, the default)`),
  connectors: z.array(z.string()).nullable().optional().describe("Task mode: the connectors the task may use (polpo_connectors_list; default none); null: none"),
  task: z.object({
    provider: z.enum(["daytona", "e2b"]).optional().describe("Where every run gets its own fresh machine (default daytona)"),
    effort: z.enum(["low", "medium", "high", "xhigh"]).optional().describe("The task's reasoning effort over the agent's"),
    timeout_minutes: z.number().int().min(1).max(1440).optional().describe("The task's time limit (default 30)"),
  }).nullable().optional().describe("Task mode options; null: the defaults"),
  limits: limitsInput.optional().describe("Only the limits given change"),
  allowed_origins: z.array(z.string()).max(20).optional().describe("Browser origins allowed to call with a user token, e.g. https://app.example.com ([]: none, server to server only)"),
  protocols: z.array(z.enum(["runs", "openai", "voice"])).min(1).optional().describe("How it can be called, one or more (default [runs]): runs = POST {url}/runs with reactive watch (every mode); openai = OpenAI Chat Completions at {url}/v1 (turn mode; any OpenAI client, ElevenLabs custom LLM, Vapi, LiveKit); voice = a realtime voice call through ElevenLabs Agents answered by this agent (turn mode, needs openai; Polpo creates and keeps the ElevenLabs agent; the ElevenLabs key: the agent's vault, service elevenlabs, field key, or ELEVENLABS_API_KEY)"),
  voice: z.object({
    voice_id: z.string().nullable().optional().describe("ElevenLabs voice id (polpo_voices_list provider elevenlabs); null: ElevenLabs' default"),
    language: z.string().optional().describe("ISO 639-1 of speech and voice (default it)"),
    first_message: z.string().max(500).nullable().optional().describe("Said when the call starts; null: it waits for the user"),
    tts_model: z.string().nullable().optional().describe("ElevenLabs TTS model id; null: the default"),
    tool_filler: z.string().max(200).nullable().optional().describe("Said at once when the agent uses a tool before answering, e.g. \"Un attimo, controllo.\"; null: none"),
    max_duration_seconds: z.number().int().min(30).max(7200).optional().describe("Longest call (default 900)"),
  }).nullable().optional().describe("The voice protocol's settings (only the ones given change)"),
};
type Def = {
  description?: string | null; enabled?: boolean; agent_version?: string | null; mode?: "turn" | "task"; instructions?: string | null;
  engine?: string | { profile?: string; harness?: string; gateway?: string; model?: string; params?: Record<string, unknown>; computers?: string[] } | null;
  input_schema?: Record<string, unknown> | null; output_schema?: Record<string, unknown> | null; tools?: string[]; connectors?: string[] | null;
  task?: { provider?: "daytona" | "e2b"; effort?: "low" | "medium" | "high" | "xhigh"; timeout_minutes?: number } | null;
  limits?: z.infer<typeof limitsInput>; allowed_origins?: string[];
  protocols?: Array<"runs" | "openai" | "voice">;
  voice?: { voice_id?: string | null; language?: string; first_message?: string | null; tts_model?: string | null; tool_filler?: string | null; max_duration_seconds?: number } | null;
};
const LIMIT_KEYS: Array<[keyof z.infer<typeof limitsInput>, string]> = [
  ["sync_timeout_seconds", "syncTimeoutSeconds"], ["max_steps", "maxSteps"], ["rate_limit_per_minute", "rateLimitPerMinute"],
  ["user_rate_limit_per_minute", "userRateLimitPerMinute"], ["max_active_runs_per_user", "maxActiveRunsPerUser"], ["max_input_bytes", "maxInputBytes"], ["run_retention", "runRetention"],
];
/** A definition as the REST API takes it. */
const definitionBody = (d: Def): Record<string, unknown> => ({
  ...(d.description !== undefined ? { description: d.description } : {}), ...(d.enabled !== undefined ? { enabled: d.enabled } : {}),
  ...(d.agent_version !== undefined ? { agentVersion: d.agent_version } : {}), ...(d.mode ? { mode: d.mode } : {}),
  ...(d.engine !== undefined ? { engine: d.engine } : {}),
  ...(d.instructions !== undefined ? { instructions: d.instructions } : {}),
  ...(d.input_schema !== undefined ? { inputSchema: d.input_schema } : {}), ...(d.output_schema !== undefined ? { outputSchema: d.output_schema } : {}),
  ...(d.tools ? { tools: d.tools } : {}), ...(d.connectors !== undefined ? { connectors: d.connectors } : {}),
  ...(d.task !== undefined ? { task: d.task === null ? null : {
    ...(d.task.provider ? { provider: d.task.provider } : {}), ...(d.task.effort ? { effort: d.task.effort } : {}), ...(d.task.timeout_minutes ? { timeoutMinutes: d.task.timeout_minutes } : {}),
  } } : {}),
  ...(d.limits ? { limits: Object.fromEntries(LIMIT_KEYS.filter(([k]) => d.limits![k] !== undefined).map(([k, rest]) => [rest, d.limits![k]])) } : {}),
  ...(d.allowed_origins ? { allowedOrigins: d.allowed_origins } : {}),
  ...(d.protocols ? { protocols: d.protocols } : {}),
  ...(d.voice !== undefined ? { voice: d.voice === null ? null : {
    ...(d.voice.voice_id !== undefined ? { voiceId: d.voice.voice_id } : {}), ...(d.voice.language ? { language: d.voice.language } : {}),
    ...(d.voice.first_message !== undefined ? { firstMessage: d.voice.first_message } : {}), ...(d.voice.tts_model !== undefined ? { ttsModel: d.voice.tts_model } : {}),
    ...(d.voice.tool_filler !== undefined ? { toolFiller: d.voice.tool_filler } : {}), ...(d.voice.max_duration_seconds ? { maxDurationSeconds: d.voice.max_duration_seconds } : {}),
  } } : {}),
});

const idParam = z.string().min(1).describe("The endpoint's id (polpo_endpoints_list)");
const keyIdParam = z.string().min(1).describe("The key's id (key_…; polpo_endpoint_get lists them)");
const SECRET_ONCE = "shown only now — give it to the person for their app's server (Authorization: Bearer); it is never shown again: do not repeat, store or log it";

export function registerEndpointTools(tool: Register, deps: McpDeps): void {
  tool("endpoints", "polpo_endpoints_list", {
    title: "List agent endpoints",
    description: `Agent endpoints, each with its agent, mode, public URL (POST {url}/runs), active keys, runs, users and spend today and this month. ${ENDPOINTS_HELP}`,
    inputSchema: { enabled: z.boolean().optional().describe("true: only enabled ones; false: only disabled ones"), agent: z.string().optional().describe("Only the endpoints of this agent") },
    outputSchema: { endpoints: z.array(looseObject) },
    annotations: READ,
  }, async ({ enabled, agent }) => {
    const r = await apiGet(deps, "/endpoints");
    if (!r.ok) return apiError(r, "Listing endpoints");
    const all = ((r.data as AgentEndpointView[]) ?? []).filter((e) => (enabled === undefined || e.enabled === enabled) && (!agent || e.agent === agent));
    return ok(all.map(endpointLine).join("\n") || "No agent endpoints yet (polpo_endpoint_create).", { endpoints: all as unknown as Array<Record<string, unknown>> });
  });

  tool("endpoints", "polpo_endpoint_get", {
    title: "Get an agent endpoint",
    description: "An agent endpoint's definition: agent and version, mode, instructions, input and output schemas, tools (turn) or connectors and machine (task), limits, browser origins, "
      + "keys (name, hint, status, budgets, last use — never a secret), stats, the public URL and a curl example.",
    inputSchema: { id: idParam },
    outputSchema: { endpoint: looseObject, curl: z.string() },
    annotations: READ,
  }, async ({ id }) => {
    const r = await apiGet(deps, `/endpoints/${enc(id)}`);
    if (!r.ok) return notFound(r, `Reading endpoint ${id}`, id);
    const e = r.data as AgentEndpointView;
    return ok(`${endpointDetail(e)}\ncurl: ${curl(e)}`, { endpoint: e as unknown as Record<string, unknown>, curl: curl(e) });
  });

  tool("endpoints", "polpo_endpoint_create", {
    title: "Create an agent endpoint",
    description: `Give an agent a public API. ${ENDPOINTS_HELP} `
      + "It starts with no key: nobody can call it until a key is made (polpo_endpoint_key_create, one per app or customer). "
      + "E.g. a support bot for a website: { name: 'Support', agent: 'support', tools: ['memory_get', 'memory_save', 'search_web'] }; "
      + "a report generator that needs a machine: { mode: 'task', task: { provider: 'daytona' } }. Behind Tailscale Funnel the path /<instance>/a/ must be published.",
    inputSchema: {
      name: z.string().min(1).max(120).describe("A name people recognise, e.g. Website support bot"),
      agent: z.string().min(1).describe("The agent that answers (polpo_agents_list)"),
      ...definitionShape,
    },
    outputSchema: { endpoint: looseObject, curl: z.string() },
    annotations: WRITE,
  }, async ({ name, agent, ...def }) => {
    const r = await apiSend(deps, "POST", "/endpoints", { name, agent, ...definitionBody(def) });
    if (!r.ok) return apiError(r, "Creating the endpoint");
    const e = r.data as AgentEndpointView;
    return ok([
      `Created endpoint ${e.name} [${e.id}]: POST ${runsUrl(e)}`,
      endpointDetail(e),
      `curl: ${curl(e)}`,
      `Next: a key for the app that calls it (polpo_endpoint_key_create), then a test run (polpo_endpoint_test). Dashboard: ${dashboardLink(deps, `/endpoints?endpoint=${enc(e.id)}`)}`,
    ].join("\n"), { endpoint: e as unknown as Record<string, unknown>, curl: curl(e) });
  });

  tool("endpoints", "polpo_endpoint_update", {
    title: "Change an agent endpoint",
    description: "Change an agent endpoint: name, description, enabled, agent and version, mode (turn / task), instructions, input and output schemas, tools (turn: user-safe ones only), "
      + "connectors and machine (task), limits, browser origins. Only the fields given change; null removes description, agent_version, engine, instructions, the schemas, connectors, task. "
      + "Keys: polpo_endpoint_key_create / _update / _rotate / _revoke.",
    inputSchema: {
      id: idParam,
      name: z.string().min(1).max(120).optional().describe("A new name"),
      agent: z.string().min(1).optional().describe("Another agent answers (polpo_agents_list)"),
      ...definitionShape,
    },
    outputSchema: { endpoint: looseObject },
    annotations: UPDATE,
  }, async ({ id, name, agent, ...def }) => {
    const r = await apiSend(deps, "PATCH", `/endpoints/${enc(id)}`, { ...(name ? { name } : {}), ...(agent ? { agent } : {}), ...definitionBody(def) });
    if (!r.ok) return notFound(r, `Changing endpoint ${id}`, id);
    const e = r.data as AgentEndpointView;
    return ok(`Changed:\n${endpointDetail(e)}`, { endpoint: e as unknown as Record<string, unknown> });
  });

  tool("endpoints", "polpo_endpoint_delete", {
    title: "Delete an agent endpoint",
    description: "Delete an agent endpoint with its keys, its runs and its users' conversations and memories (running runs are cancelled). Its URL answers 404 afterwards; apps calling it break.",
    inputSchema: { id: idParam, confirm: confirmParam("delete the endpoint and its users' data") },
    outputSchema: { deleted: z.boolean() },
    annotations: DESTRUCTIVE,
  }, async ({ id, confirm }) => {
    if (confirm !== true) return fail(`Deleting endpoint ${id} breaks the apps that call it and erases its runs and its users' conversations and memories. Ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "DELETE", `/endpoints/${enc(id)}`);
    if (!r.ok) return notFound(r, `Deleting endpoint ${id}`, id);
    return ok(`Deleted endpoint ${id}.`, { deleted: true });
  });

  // ── Keys and user tokens ──

  tool("endpoints", "polpo_endpoint_key_create", {
    title: "Create an endpoint key",
    description: "A server key (pak_…) for one app or customer that calls the endpoint: it goes on the app's server (Authorization: Bearer), never in a browser or a mobile app "
      + "(for those the server mints short-lived user tokens put_… with POST {url}/tokens { user }). Each key sees only its own users and runs. "
      + "The secret is returned once, in this answer only (only its hash is kept): give it to the person, never repeat or store it. Optional USD budgets per UTC day / month (beyond: 429).",
    inputSchema: {
      id: idParam,
      name: z.string().min(1).max(80).describe("Who uses it, e.g. Acme website"),
      daily_usd: z.number().positive().optional().describe("What its runs may spend a UTC day (USD)"),
      monthly_usd: z.number().positive().optional().describe("What its runs may spend a UTC month (USD)"),
    },
    outputSchema: { key: looseObject, secret: z.string() },
    annotations: WRITE,
    scope: "polpo:admin",
  }, async ({ id, name, daily_usd, monthly_usd }) => {
    const r = await apiSend(deps, "POST", `/endpoints/${enc(id)}/keys`, { name, ...(daily_usd !== undefined ? { dailyUsd: daily_usd } : {}), ...(monthly_usd !== undefined ? { monthlyUsd: monthly_usd } : {}) });
    if (!r.ok) return notFound(r, "Creating the key", id);
    const { key, secret } = r.data as { key: EndpointKeyView; secret: string };
    return ok(`Created key ${key.name} [${key.id}].\nSecret (${SECRET_ONCE}): ${secret}`, { key: key as unknown as Record<string, unknown>, secret });
  });

  tool("endpoints", "polpo_endpoint_key_update", {
    title: "Change an endpoint key",
    description: "Rename a key or change its USD budgets per UTC day / month (null removes a budget). Its secret does not change.",
    inputSchema: {
      id: idParam, key_id: keyIdParam,
      name: z.string().min(1).max(80).optional().describe("A new name"),
      daily_usd: z.number().positive().nullable().optional().describe("USD a UTC day; null: no cap"),
      monthly_usd: z.number().positive().nullable().optional().describe("USD a UTC month; null: no cap"),
    },
    outputSchema: { key: looseObject },
    annotations: UPDATE,
  }, async ({ id, key_id, name, daily_usd, monthly_usd }) => {
    const r = await apiSend(deps, "PATCH", `/endpoints/${enc(id)}/keys/${enc(key_id)}`, {
      ...(name ? { name } : {}), ...(daily_usd !== undefined ? { dailyUsd: daily_usd } : {}), ...(monthly_usd !== undefined ? { monthlyUsd: monthly_usd } : {}),
    });
    if (!r.ok) return notFound(r, "Changing the key", id);
    const key = r.data as EndpointKeyView;
    return ok(`Changed:\n${keyLine(key).trim()}`, { key: key as unknown as Record<string, unknown> });
  });

  tool("endpoints", "polpo_endpoint_key_rotate", {
    title: "Rotate an endpoint key",
    description: "A new secret for a key (pak_…), returned once, in this answer only: give it to the person, never repeat or store it. "
      + "The previous secret keeps working overlap_seconds (default a day; 0 stops it now), so the app can switch without downtime.",
    inputSchema: {
      id: idParam, key_id: keyIdParam,
      overlap_seconds: z.number().int().min(0).max(604800).optional().describe("How long the previous secret keeps working (default 86400; 0: it stops now)"),
    },
    outputSchema: { key: looseObject, secret: z.string() },
    annotations: WRITE,
    scope: "polpo:admin",
  }, async ({ id, key_id, overlap_seconds }) => {
    const r = await apiSend(deps, "POST", `/endpoints/${enc(id)}/keys/${enc(key_id)}/rotate`, overlap_seconds !== undefined ? { overlapSeconds: overlap_seconds } : {});
    if (!r.ok) return notFound(r, "Rotating the key", id);
    const { key, secret } = r.data as { key: EndpointKeyView; secret: string };
    return ok(`New secret for ${key.name} [${key.id}] (${SECRET_ONCE}): ${secret}\n${key.previousUntil ? `The previous one works until ${key.previousUntil}.` : "The previous one stopped working."}`,
      { key: key as unknown as Record<string, unknown>, secret });
  });

  tool("endpoints", "polpo_endpoint_key_revoke", {
    title: "Revoke an endpoint key",
    description: "Revoke a key: it stops working at once (its users' tokens too, as they were minted with it). Its users' conversations and memories stay until erased (polpo_endpoint_user_erase).",
    inputSchema: { id: idParam, key_id: keyIdParam, confirm: confirmParam("revoke the key") },
    outputSchema: { key: looseObject },
    annotations: DESTRUCTIVE,
  }, async ({ id, key_id, confirm }) => {
    if (confirm !== true) return fail(`Revoking key ${key_id} stops the app that uses it at once. Ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "DELETE", `/endpoints/${enc(id)}/keys/${enc(key_id)}`);
    if (!r.ok) return notFound(r, "Revoking the key", id);
    const key = r.data as EndpointKeyView;
    return ok(`Revoked key ${key.name} [${key.id}].`, { key: key as unknown as Record<string, unknown> });
  });

  tool("endpoints", "polpo_endpoint_tokens_revoke", {
    title: "Revoke every user token",
    description: "Revoke every user token (put_…) of an endpoint issued so far (a new signing secret): users' browsers lose access until their app's server mints new tokens with its key. Keys keep working.",
    inputSchema: { id: idParam, confirm: confirmParam("revoke every user token") },
    outputSchema: { revoked: z.boolean() },
    annotations: DESTRUCTIVE,
  }, async ({ id, confirm }) => {
    if (confirm !== true) return fail(`Revoking every user token of ${id} signs out every user of its apps until they get new tokens. Ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "POST", `/endpoints/${enc(id)}/revoke-tokens`);
    if (!r.ok) return notFound(r, "Revoking the user tokens", id);
    return ok(`Every user token of ${id} issued so far stopped working; keys still work.`, { revoked: true });
  });

  // ── Runs ──

  tool("endpoints", "polpo_endpoint_runs", {
    title: "An endpoint's runs",
    description: "An agent endpoint's runs (calls), newest first: status (queued, running, completed, failed, cancelled), mode, user, session, key, cost, the reply's first words, the error. "
      + "One run in full: polpo_endpoint_run_get.",
    inputSchema: {
      id: idParam,
      user: z.string().optional().describe("Only this user's (the app's id for its user)"),
      session: z.string().optional().describe("Only this conversation"),
      status: z.array(RUN_STATUS).optional().describe("Only these statuses"),
      limit: limitParam(20, 200),
      cursor: z.string().optional().describe("next_cursor of the previous page"),
    },
    outputSchema: { runs: z.array(looseObject), next_cursor: z.string().nullable() },
    annotations: READ,
  }, async ({ id, user, session, status, limit, cursor }) => {
    const r = await apiGet(deps, `/endpoints/${enc(id)}/runs${qs({ user, session, status: status?.join(","), limit: limit ?? 20, cursor })}`);
    if (!r.ok) return notFound(r, "Listing runs", id);
    const p = r.data as { runs: EndpointRunSummary[]; nextCursor?: string; hasMore: boolean };
    return ok(`${p.runs.map(runLine).join("\n") || "No runs."}${p.nextCursor ? `\n(more: cursor ${p.nextCursor})` : ""}`,
      { runs: p.runs as unknown as Array<Record<string, unknown>>, next_cursor: p.nextCursor ?? null });
  });

  tool("endpoints", "polpo_endpoint_run_get", {
    title: "Get an endpoint run",
    description: "One run of an agent endpoint in full: the caller's input, the agent's reply (and output JSON with an output schema), its steps (tools, status), files, cost, the task (task mode) "
      + "and, when it failed, the details callers do not see.",
    inputSchema: { id: idParam, run_id: z.string().min(1).describe("The run's id (polpo_endpoint_runs)") },
    outputSchema: { run: looseObject },
    annotations: READ,
  }, async ({ id, run_id }) => {
    const r = await apiGet(deps, `/endpoints/${enc(id)}/runs/${enc(run_id)}`);
    if (!r.ok) return r.status === 404 ? fail(`No run "${run_id}" for endpoint "${id}" (only the newest are kept).`) : apiError(r, "Reading the run");
    const run = r.data as EndpointRun & { errorDetail?: string };
    return ok([
      runLine({ ...run, text: "" }).slice(2),
      run.input !== undefined && run.input !== null ? `input${run.inputTruncated ? " (truncated)" : ""}: ${short(JSON.stringify(run.input), 2000)}` : "",
      run.text ? `reply: ${short(run.text, 4000)}` : "",
      run.output !== undefined ? `output: ${short(JSON.stringify(run.output), 2000)}` : "",
      run.outputErrors?.length ? `output schema errors: ${run.outputErrors.join("; ")}` : "",
      run.errorDetail ? `error detail: ${run.errorDetail}` : "",
      run.steps.length ? `steps:\n${run.steps.slice(-30).map((s) => `  ${at(s.at)} ${s.kind} ${s.label}${s.state ? ` (${s.state})` : ""}`).join("\n")}` : "",
      run.files.length ? `files: ${run.files.map((f) => `${f.name} [${f.id}]`).join(", ")}` : "",
    ].filter(Boolean).join("\n"), { run: run as unknown as Record<string, unknown> });
  });

  tool("endpoints", "polpo_endpoint_run_cancel", {
    title: "Cancel an endpoint run",
    description: "Cancel a run that has not ended (turn: the turn stops; task: the task is cancelled). An ended run stays as it is.",
    inputSchema: { id: idParam, run_id: z.string().min(1).describe("The run's id (polpo_endpoint_runs)") },
    outputSchema: { run: looseObject },
    annotations: { ...WRITE, idempotentHint: true },
  }, async ({ id, run_id }) => {
    const r = await apiSend(deps, "POST", `/endpoints/${enc(id)}/runs/${enc(run_id)}/cancel`);
    if (!r.ok) return r.status === 404 ? fail(`No run "${run_id}" for endpoint "${id}".`) : apiError(r, "Cancelling the run");
    const run = r.data as EndpointRun;
    return ok(`Run ${run.id}: ${run.status}.`, { run: run as unknown as Record<string, unknown> });
  });

  tool("endpoints", "polpo_endpoint_test", {
    title: "Test an agent endpoint",
    description: "A test run, as an app's call would be but without a key (marked test, outside any key's budget, in the user's context: default user 'dashboard'). "
      + "Turn mode waits for the answer up to the sync timeout; task mode starts the task and returns the run (follow it with polpo_endpoint_run_get). It runs the agent: it costs like a real call.",
    inputSchema: {
      id: idParam,
      message: z.string().max(20_000).optional().describe("What the user says"),
      input: z.unknown().optional().describe("Structured data for the agent (checked against the endpoint's input schema)"),
      user: z.string().optional().describe("The app's id for the user (default dashboard): the run sees only this user's memory and conversation"),
      session: z.string().optional().describe("The user's conversation (default: default)"),
    },
    outputSchema: { run: looseObject },
    annotations: { ...WRITE, openWorldHint: true },
  }, async ({ id, message, input, user, session }) => {
    if (message === undefined && input === undefined) return fail("A test run needs message or input.");
    const r = await apiSend(deps, "POST", `/endpoints/${enc(id)}/test`, { ...(message !== undefined ? { message } : {}), ...(input !== undefined ? { input } : {}), ...(user ? { user } : {}), ...(session ? { session } : {}) });
    if (!r.ok) return notFound(r, "Testing the endpoint", id);
    const run = r.data as EndpointRun;
    const ended = ["completed", "failed", "cancelled"].includes(run.status);
    return ok([
      `Test run ${run.id}: ${run.status}${run.costUsd ? ` · ${usd(run.costUsd)}` : ""}`,
      run.text ? `reply: ${short(run.text, 4000)}` : "",
      run.output !== undefined ? `output: ${short(JSON.stringify(run.output), 2000)}` : "",
      run.error ? `error: ${run.error}` : "",
      ended ? "" : `Still ${run.status}: follow it with polpo_endpoint_run_get run_id ${run.id}.`,
    ].filter(Boolean).join("\n"), { run: run as unknown as Record<string, unknown> });
  });

  tool("endpoints", "polpo_endpoint_voice_session", {
    title: "Start a test voice call",
    description: "The voice protocol from here: credentials to open a realtime voice call with the endpoint's agent (ElevenLabs Agents does speech and voice, the agent answers), as a test user whose turns are test runs. "
      + "Returns the ElevenLabs agent id, a WebSocket signed URL and a WebRTC conversation token (both short-lived) and the dynamic variables to start the conversation with (the ElevenLabs client SDK: startSession({ signedUrl | conversationToken, dynamicVariables })). "
      + "They open a call: give them only to the person who will talk. The endpoint needs the voice protocol (polpo_endpoint_update protocols).",
    inputSchema: {
      id: idParam,
      user: z.string().optional().describe("The test user (default dashboard): the call sees only this user's memory and conversation"),
      session: z.string().optional().describe("The user's conversation (default: default)"),
    },
    outputSchema: { session: looseObject },
    annotations: { ...WRITE, openWorldHint: true },
  }, async ({ id, user, session }) => {
    const r = await apiSend(deps, "POST", `/endpoints/${enc(id)}/voice/session`, { ...(user ? { user } : {}), ...(session ? { session } : {}) });
    if (!r.ok) return notFound(r, "Starting the voice call", id);
    const v = r.data as { agentId: string; signedUrl: string; conversationToken: string; user: string; session: string; expiresAt: string; dynamicVariables: Record<string, string> };
    return ok([
      `Voice call ready for user ${v.user}, conversation ${v.session} (ElevenLabs agent ${v.agentId}; the user token lasts until ${at(v.expiresAt)}).`,
      "Open it with the ElevenLabs client SDK: startSession({ signedUrl, dynamicVariables }) for WebSocket, or { conversationToken, dynamicVariables } for WebRTC. The signed URL and token expire in a few minutes.",
    ].join("\n"), { session: v as unknown as Record<string, unknown> });
  });

  // ── Users ──

  tool("endpoints", "polpo_endpoint_users", {
    title: "An endpoint's users",
    description: "The users of an agent endpoint (the apps' ids for their users), per key, with conversations, runs, cost and last activity. With user: that user's conversations.",
    inputSchema: {
      id: idParam,
      key_id: z.string().optional().describe("Only the users of this key (app)"),
      user: z.string().optional().describe("One user: their conversations"),
    },
    outputSchema: { users: z.array(looseObject).optional(), sessions: z.array(looseObject).optional() },
    annotations: READ,
  }, async ({ id, key_id, user }) => {
    if (user) {
      const r = await apiGet(deps, `/endpoints/${enc(id)}/sessions${qs({ user })}`);
      if (!r.ok) return notFound(r, "Listing the user's conversations", id);
      const sessions = ((r.data as EndpointSession[]) ?? []).filter((s) => !key_id || s.keyId === key_id);
      return ok(sessions.map((s) => `- ${s.session} · key ${s.keyId} · ${s.runs} runs · ${usd(s.costUsd)} · last ${at(s.lastRunAt)}`).join("\n") || `No conversations of ${user}.`,
        { sessions: sessions as unknown as Array<Record<string, unknown>> });
    }
    const r = await apiGet(deps, `/endpoints/${enc(id)}/users${qs({ keyId: key_id })}`);
    if (!r.ok) return notFound(r, "Listing the users", id);
    const users = (r.data as EndpointUserSummary[]) ?? [];
    return ok(users.map((u) => `- ${u.user} · key ${u.keyId} · ${u.sessions} conversation${u.sessions === 1 ? "" : "s"}, ${u.runs} runs · ${usd(u.costUsd)} · last ${at(u.lastRunAt)}`).join("\n") || "No users yet.",
      { users: users as unknown as Array<Record<string, unknown>> });
  });

  tool("endpoints", "polpo_endpoint_user_erase", {
    title: "Erase an endpoint user",
    description: "Erase a user of an agent endpoint (GDPR): their conversations, memory, runs, files and the tasks their runs started; their running runs are cancelled. "
      + "A user belongs to one key (app): give its key_id (polpo_endpoint_users).",
    inputSchema: {
      id: idParam,
      user: z.string().min(1).describe("The app's id for the user"),
      key_id: keyIdParam,
      confirm: confirmParam("erase the user's data"),
    },
    outputSchema: { erased: z.boolean(), runs: z.number().int().optional(), sessions: z.number().int().optional() },
    annotations: DESTRUCTIVE,
  }, async ({ id, user, key_id, confirm }) => {
    if (confirm !== true) return fail(`Erasing ${user} deletes their conversations, memory, runs and files for good. Ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "DELETE", `/endpoints/${enc(id)}/users/${enc(user)}${qs({ keyId: key_id })}`);
    if (!r.ok) return notFound(r, `Erasing ${user}`, id);
    const d = r.data as { runs: number; sessions: number };
    return ok(`Erased ${user}: ${d.sessions} conversation${d.sessions === 1 ? "" : "s"}, ${d.runs} run${d.runs === 1 ? "" : "s"}, their memory and files.`, { erased: true, runs: d.runs, sessions: d.sessions });
  });
}
