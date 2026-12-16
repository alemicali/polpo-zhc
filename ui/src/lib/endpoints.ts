/**
 * Agent endpoints in the dashboard: run status tones, the curl examples, which tools are safe for
 * a user, and the form ⇄ AgentEndpointInput conversion the create dialog and Settings share.
 */
import type { EndpointRun as AgentEndpointRun } from "@polpo-ai/react";
import type { AgentEndpoint, AgentEndpointInput, EndpointLimits, EndpointMode, EndpointProtocol, EndpointRunStatus, EndpointTaskOptions } from "@polpo-ai/react";

export type EndpointTab = "overview" | "settings" | "keys" | "runs" | "test" | "users";
export const ENDPOINT_TABS: EndpointTab[] = ["overview", "settings", "keys", "runs", "test", "users"];

export const RUN_STATUSES: EndpointRunStatus[] = ["queued", "running", "completed", "failed", "cancelled"];

export const RUN_STATUS_LABEL: Record<EndpointRunStatus, string> = {
  queued: "Queued", running: "Running", completed: "Completed", failed: "Failed", cancelled: "Cancelled",
};

/** Badge classes per status (tokens only). */
export const RUN_STATUS_CLASS: Record<EndpointRunStatus, string> = {
  queued: "border-border bg-muted/40 text-muted-foreground",
  running: "border-info/30 bg-info/10 text-info",
  completed: "border-success/30 bg-success/10 text-success",
  failed: "border-destructive/30 bg-destructive/10 text-destructive",
  cancelled: "border-warning/30 bg-warning/10 text-warning",
};

export const isRunEnded = (s: EndpointRunStatus | undefined) => s === "completed" || s === "failed" || s === "cancelled";

export const MODES: Array<{ id: EndpointMode; label: string; hint: string }> = [
  { id: "turn", label: "Turn", hint: "One chat turn in the user's context (their memory, only the listed tools), answered in the request and streamed." },
  { id: "task", label: "Task", hint: "A Polpo task for that user alone, on a fresh remote machine per run (202: watch the run). Isolated: their memory only, no vault, only the listed tools." },
];

/**
 * The built-in tools an agent may use for a user, per mode: exactly these, no patterns. Besides
 * them, one named connector's tools (mcp__<id>__<tool> or mcp__<id>__*); never every connector.
 * Mirrors isUserContextTool (turn) and isUserTaskTool (task) on the server.
 */
export const USER_TOOLS: Array<{ id: string; label: string }> = [
  { id: "memory_get", label: "Read the user's memory" },
  { id: "memory_save", label: "Save to the user's memory" },
  { id: "memory_append", label: "Append to the user's memory" },
  { id: "memory_update", label: "Update the user's memory" },
  { id: "http_fetch", label: "HTTP requests (public internet only)" },
  { id: "search_web", label: "Web search" },
  { id: "search_find_similar", label: "Find similar pages" },
  { id: "wabiz_*", label: "WhatsApp replies: buttons, lists, links, carousels, media (only to the person writing, on a WhatsApp Business channel)" },
];

export const TASK_TOOLS: Array<{ id: string; label: string }> = [
  { id: "read", label: "Read files (its own machine)" },
  { id: "write", label: "Write files (its own machine)" },
  { id: "edit", label: "Edit files (its own machine)" },
  { id: "bash", label: "Run commands (its own machine)" },
  { id: "glob", label: "Find files" },
  { id: "grep", label: "Search in files" },
  { id: "ls", label: "List folders" },
  { id: "http_fetch", label: "HTTP requests (public internet only)" },
  { id: "search_web", label: "Web search" },
  { id: "search_find_similar", label: "Find similar pages" },
];

export const toolsFor = (mode: EndpointMode) => (mode === "task" ? TASK_TOOLS : USER_TOOLS);

/** One named connector's tools: mcp__<id>__<tool> or mcp__<id>__* (not mcp__*: every connector). */
export const CONNECTOR_TOOL = /^mcp__[A-Za-z0-9][A-Za-z0-9-]*(?:_[A-Za-z0-9-]+)*__(?:\*|[A-Za-z0-9][A-Za-z0-9_.-]*)$/;

export const toolsHint = (mode: EndpointMode) => `${toolsFor(mode).map((t) => t.id).join(", ")}, or one connector's tools (mcp__<connector>__<tool> or mcp__<connector>__*)`;
export const USER_TOOLS_HINT = toolsHint("turn");

/** A tool name an endpoint may give its agent in a user context (in that mode). */
export function isUserSafeTool(name: string, mode: EndpointMode = "turn"): boolean {
  if (name.startsWith("mcp__")) return CONNECTOR_TOOL.test(name);
  return toolsFor(mode).some((t) => t.id === name);
}

const WHOLE_CONNECTOR = /^mcp__.+__\*$/;

export const connectorTools = (connectorId: string) => `mcp__${connectorId}__*`;

/** A shell-quoted single-quoted string. */
const sq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/** A curl that starts a run with a server key (and, turn mode, waits for the answer). */
export function curlRunExample(e: Pick<AgentEndpoint, "url" | "mode" | "inputSchema">): string {
  const body = e.inputSchema ? { input: {}, user: "user-123" } : { message: "Hello!", user: "user-123" };
  return [
    `curl -X POST ${sq(`${e.url}/runs`)}`,
    "  -H 'Authorization: Bearer <pak_ key>'",
    "  -H 'content-type: application/json'",
    `  -d ${sq(JSON.stringify(body))}`,
  ].join(" \\\n");
}

/** A curl that mints a short-lived user token for a browser (server keys only). */
export const PROTOCOLS: Array<{ id: EndpointProtocol; label: string; hint: string }> = [
  { id: "runs", label: "Runs API", hint: "POST /runs with a key or user token; follow a run live (text, steps, output). Every mode." },
  { id: "openai", label: "OpenAI compatible", hint: "Chat Completions at /v1 (stream or not): any OpenAI client, ElevenLabs custom LLM, Vapi, LiveKit. Turn mode." },
  { id: "voice", label: "Voice (ElevenLabs)", hint: "A realtime voice call answered by this agent: Polpo creates and keeps an ElevenLabs agent whose brain is this endpoint. Needs OpenAI compatible." },
];

/** An OpenAI Chat Completions call to the endpoint. */
export function curlOpenAiExample(e: Pick<AgentEndpoint, "url">): string {
  return [
    `curl ${sq(`${e.url}/v1/chat/completions`)}`,
    "  -H 'Authorization: Bearer <pak_ key>'",
    "  -H 'content-type: application/json'",
    `  -d ${sq(JSON.stringify({ model: "polpo", user: "user-123", metadata: { session: "chat-1" }, stream: true, messages: [{ role: "user", content: "Hello!" }] }))}`,
  ].join(" \\\n");
}

/** Start a voice call for one user: the app's backend hands the result to the ElevenLabs client SDK. */
export function curlVoiceExample(e: Pick<AgentEndpoint, "url">): string {
  return [
    `curl -X POST ${sq(`${e.url}/voice/session`)}`,
    "  -H 'Authorization: Bearer <pak_ key>'",
    "  -H 'content-type: application/json'",
    `  -d ${sq(JSON.stringify({ user: "user-123", session: "call-1" }))}`,
  ].join(" \\\n");
}

export function curlTokenExample(e: Pick<AgentEndpoint, "url">): string {
  return [
    `curl -X POST ${sq(`${e.url}/tokens`)}`,
    "  -H 'Authorization: Bearer <pak_ key>'",
    "  -H 'content-type: application/json'",
    `  -d ${sq(JSON.stringify({ user: "user-123", ttlSeconds: 900 }))}`,
  ].join(" \\\n");
}

export const usd = (n: number | undefined) => (n === undefined ? "—" : n < 0.01 && n > 0 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);

export const when = (iso?: string) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—");

export const ago = (iso?: string) => {
  if (!iso) return "no runs yet";
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  return s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};

// ── The form ──

export const LIMIT_FIELDS: Array<{ key: keyof EndpointLimits; label: string; hint: string }> = [
  { key: "syncTimeoutSeconds", label: "Wait for the answer (s)", hint: "Turn mode: then the request answers 202 with the run to watch (max 300)" },
  { key: "maxSteps", label: "Tool steps", hint: "Turn mode: tool-loop steps per run (max 50)" },
  { key: "rateLimitPerMinute", label: "Runs per minute, per key", hint: "Each app (key)" },
  { key: "userRateLimitPerMinute", label: "Runs per minute, per user", hint: "Each user of an app" },
  { key: "maxActiveRunsPerUser", label: "Active runs per user", hint: "Runs not yet ended (max 50)" },
  { key: "maxInputBytes", label: "Max request body (bytes)", hint: "POST /runs (max 1 MB)" },
  { key: "runRetention", label: "Runs kept", hint: "Newest first" },
];

export interface EndpointFormState {
  name: string;
  description: string;
  agent: string;
  /** "" = the agent's production version at each run. */
  agentVersion: string;
  mode: EndpointMode;
  instructions: string;
  inputSchema: string;
  outputSchema: string;
  tools: string[];
  /** Extra tool patterns, one per line. */
  extraTools: string;
  connectors: string[];
  provider: EndpointTaskOptions["provider"];
  effort: "" | NonNullable<EndpointTaskOptions["effort"]>;
  timeoutMinutes: string;
  limits: Partial<Record<keyof EndpointLimits, string>>;
  allowedOrigins: string;
  protocols: EndpointProtocol[];
  voice: { voiceId: string; language: string; firstMessage: string; ttsModel: string; toolFiller: string; maxDurationMinutes: string };
  /** Its engine over the agent's: off = the agent's (the default). */
  engine: EndpointEngineForm;
}

/** The engine fields: a profile and / or harness, gateway, model, effort, other params (JSON). "" = not set. */
export interface EndpointEngineForm {
  own: boolean;
  profile: string;
  harness: string;
  gateway: string;
  model: string;
  effort: string;
  /** Other engine params, a JSON object (effort aside). */
  params: string;
}

/** An endpoint's engine in one line ("profile x · model y · effort medium"); undefined: the agent's. */
export function engineLabel(sel: AgentEndpoint["engine"] | undefined): string | undefined {
  if (!sel) return undefined;
  const params = Object.entries(sel.params ?? {}).map(([k, v]) => (k === "effort" ? `effort ${v}` : `${k} ${typeof v === "object" ? JSON.stringify(v) : String(v)}`));
  const parts = [sel.profile ? `profile ${sel.profile}` : "", sel.harness ?? "", sel.gateway ? `via ${sel.gateway}` : "", sel.model ?? "", ...params,
    sel.computers?.length ? `computers ${sel.computers.join(", ")}` : ""].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

/** A run's timings in one line ("prepare 30 ms · setup 420 ms · model 610 ms · …"); "" when none. */
export function timingsLine(t: AgentEndpointRun["timings"] | undefined): string {
  if (!t) return "";
  const ms = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${v} ms`);
  return [
    t.cancelled && t.interruptMs !== undefined ? `interrupt ${ms(t.interruptMs)} (${t.cancelled})` : "",
    t.prepareMs !== undefined ? `prepare ${ms(t.prepareMs)}` : "",
    t.setupMs !== undefined ? `setup ${ms(t.setupMs)}` : "",
    t.modelMs !== undefined ? `model ${ms(t.modelMs)}` : "",
    t.firstTextMs !== undefined ? `first text ${ms(t.firstTextMs)}` : "",
    t.totalMs !== undefined ? `total ${ms(t.totalMs)}` : "",
  ].filter(Boolean).join(" · ");
}

export function engineFormOf(sel: AgentEndpoint["engine"] | undefined): EndpointEngineForm {
  const { effort, ...rest } = (sel?.params ?? {}) as Record<string, unknown>;
  return {
    own: !!sel, profile: sel?.profile ?? "", harness: sel?.harness ?? "", gateway: sel?.gateway ?? "", model: sel?.model ?? "",
    effort: typeof effort === "string" ? effort : "", params: Object.keys(rest).length ? JSON.stringify(rest, null, 2) : "",
  };
}

/** The engine selection of the form (null: the agent's), or what is wrong with it for this mode. */
export function engineOf(f: EndpointEngineForm, mode: EndpointMode, errors: string[]): Exclude<AgentEndpointInput["engine"], string | undefined> {
  if (!f.own) return null;
  let params: Record<string, unknown> = {};
  if (f.params.trim()) {
    try {
      const v = JSON.parse(f.params) as unknown;
      if (!v || typeof v !== "object" || Array.isArray(v)) errors.push("Engine: other params, a JSON object");
      else params = v as Record<string, unknown>;
    } catch (err) {
      errors.push(`Engine: other params, ${(err as Error).message}`);
    }
  }
  if (f.effort) params = { ...params, effort: f.effort };
  const sel = {
    ...(f.profile ? { profile: f.profile } : {}), ...(f.harness ? { harness: f.harness } : {}), ...(f.gateway ? { gateway: f.gateway } : {}),
    ...(f.model.trim() ? { model: f.model.trim() } : {}), ...(Object.keys(params).length ? { params } : {}),
  } as NonNullable<Exclude<AgentEndpointInput["engine"], string>>;
  if (!Object.keys(sel).length) errors.push("Engine: pick a profile, a model or an effort (or use the agent's)");
  if (mode === "turn" && f.harness && f.harness !== "polpo") errors.push("Engine: turn mode runs on Polpo's engine (harness Polpo, or none)");
  if (mode === "task") {
    if (f.harness || f.gateway) errors.push("Engine: task mode takes a profile, a model and an effort");
    if (Object.keys(params).some((k) => k !== "effort")) errors.push("Engine: task mode takes effort only among the params");
  }
  return sel;
}

const pretty = (v: unknown) => (v === undefined ? "" : JSON.stringify(v, null, 2));

export function formOf(e?: AgentEndpoint): EndpointFormState {
  const known = new Set([...USER_TOOLS, ...TASK_TOOLS].map((t) => t.id));
  return {
    name: e?.name ?? "",
    description: e?.description ?? "",
    agent: e?.agent ?? "",
    agentVersion: e?.agentVersion ?? "",
    mode: e?.mode ?? "turn",
    instructions: e?.instructions ?? "",
    inputSchema: pretty(e?.inputSchema),
    outputSchema: pretty(e?.outputSchema),
    // the checkboxes: the built-in tools and whole connectors (mcp__<id>__*); single connector tools go in "Other tools"
    tools: (e?.tools ?? []).filter((t) => known.has(t) || WHOLE_CONNECTOR.test(t)),
    extraTools: (e?.tools ?? []).filter((t) => !known.has(t) && !WHOLE_CONNECTOR.test(t)).join("\n"),
    connectors: e?.connectors ?? [],
    provider: e?.task?.provider ?? "daytona",
    effort: e?.task?.effort ?? "",
    timeoutMinutes: e?.task?.timeoutMinutes ? String(e.task.timeoutMinutes) : "",
    limits: Object.fromEntries(LIMIT_FIELDS.map((f) => [f.key, e?.limits?.[f.key] !== undefined ? String(e.limits[f.key]) : ""])),
    allowedOrigins: (e?.allowedOrigins ?? []).join("\n"),
    protocols: e?.protocols ?? ["runs"],
    voice: {
      voiceId: e?.voice?.voiceId ?? "", language: e?.voice?.language ?? "it", firstMessage: e?.voice?.firstMessage ?? "",
      ttsModel: e?.voice?.ttsModel ?? "", toolFiller: e?.voice?.toolFiller ?? "",
      maxDurationMinutes: e?.voice?.maxDurationSeconds ? String(Math.round(e.voice.maxDurationSeconds / 60)) : "15",
    },
    engine: engineFormOf(e?.engine),
  };
}

const lines = (s: string) => s.split(/\n|,/).map((x) => x.trim()).filter(Boolean);

function schemaOf(text: string, what: string, errors: string[]): Record<string, unknown> | null {
  if (!text.trim()) return null;
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) { errors.push(`${what}: a JSON object`); return null; }
    return v as Record<string, unknown>;
  } catch (err) {
    errors.push(`${what}: ${(err as Error).message}`);
    return null;
  }
}

/** The input for create / change, or what is wrong with the form. */
export function inputOf(f: EndpointFormState): { input: AgentEndpointInput & { name: string; agent: string }; errors: string[] } {
  const errors: string[] = [];
  if (!f.name.trim()) errors.push("Name: required");
  if (!f.agent) errors.push("Agent: pick one");
  const inputSchema = schemaOf(f.inputSchema, "Input schema", errors);
  const outputSchema = schemaOf(f.outputSchema, "Output schema", errors);
  const extra = lines(f.extraTools);
  for (const t of extra) if (!isUserSafeTool(t, f.mode)) errors.push(`Tool "${t}": not available to an app's users in ${f.mode} mode (allowed: ${toolsHint(f.mode)})`);
  const origins = lines(f.allowedOrigins);
  for (const o of origins) if (!/^https?:\/\/[^/\s]+$/.test(o)) errors.push(`Origin "${o}": scheme and host only (https://app.example.com)`);
  const limits: Partial<EndpointLimits> = {};
  for (const { key, label } of LIMIT_FIELDS) {
    const raw = f.limits[key]?.trim();
    if (!raw) continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) errors.push(`${label}: a whole number from 1`);
    else limits[key] = n;
  }
  const task = f.mode === "task";
  const minutes = f.timeoutMinutes.trim() ? Number(f.timeoutMinutes) : undefined;
  if (task && minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1)) errors.push("Time limit: a whole number of minutes from 1");
  // only the tools of the chosen mode (a switch of mode drops the others)
  const tools = [...new Set([...f.tools, ...extra])].filter((t) => isUserSafeTool(t, f.mode));
  const protocols = PROTOCOLS.map((p) => p.id).filter((p) => f.protocols.includes(p));
  if (!protocols.length) errors.push("Protocols: pick at least one");
  if (task && protocols.some((p) => p !== "runs")) errors.push("Protocols: OpenAI compatible and Voice need turn mode");
  const voiceOn = protocols.includes("voice");
  if (voiceOn && !protocols.includes("openai")) errors.push("Protocols: Voice needs OpenAI compatible (ElevenLabs calls the endpoint as an OpenAI model)");
  if (voiceOn && outputSchema) errors.push("Voice: an output schema makes the agent answer JSON, which would be spoken: remove it");
  const voiceMinutes = Number(f.voice.maxDurationMinutes || "15");
  if (voiceOn && (!Number.isInteger(voiceMinutes) || voiceMinutes < 1 || voiceMinutes > 120)) errors.push("Voice: longest call, 1–120 minutes");
  if (voiceOn && !/^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(f.voice.language.trim())) errors.push("Voice: language, an ISO 639-1 code (it, en…)");
  const opt = (v: string) => (v.trim() ? v.trim() : null);
  const engine = engineOf(f.engine, f.mode, errors);
  if (task && f.engine.own && f.engine.effort && f.effort) errors.push("Engine effort and task effort: set one");
  const input: AgentEndpointInput & { name: string; agent: string } = {
    name: f.name.trim(),
    description: f.description.trim() ? f.description.trim() : null,
    agent: f.agent,
    agentVersion: f.agentVersion || null,
    mode: f.mode,
    engine,
    tools,
    connectors: null,
    task: task ? { provider: f.provider, ...(f.effort ? { effort: f.effort } : {}), ...(minutes ? { timeoutMinutes: minutes } : {}) } : null,
    instructions: f.instructions.trim() ? f.instructions : null,
    inputSchema,
    outputSchema,
    limits,
    allowedOrigins: origins,
    protocols,
    ...(voiceOn ? { voice: {
      voiceId: opt(f.voice.voiceId), language: f.voice.language.trim(), firstMessage: opt(f.voice.firstMessage),
      ttsModel: opt(f.voice.ttsModel), toolFiller: opt(f.voice.toolFiller), maxDurationSeconds: voiceMinutes * 60,
    } } : {}),
  };
  return { input, errors };
}
