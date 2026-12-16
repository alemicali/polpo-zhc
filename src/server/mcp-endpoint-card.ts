/**
 * The endpoint card (an MCP App shown by polpo_endpoint_show): the agent endpoints with their
 * agent, mode, URL and stats; or one endpoint with its URL (to copy), keys and their status, stats
 * (runs, active, users, spend today and this month) and its last runs. Built from the REST shapes
 * (src/endpoints/types.ts); the widget (widgets/endpoint-card) draws it, the text is for clients
 * without MCP Apps. Never a secret: keys show their hint only.
 */
import type { AgentEndpointView, EndpointRunSummary } from "../endpoints/types.js";
import type { EngineSelection } from "@polpo-ai/core";

/** An endpoint's engine in one line ("profile x · model y · effort medium"); undefined: the agent's. */
export function endpointEngineLabel(sel: EngineSelection | undefined): string | undefined {
  if (!sel) return undefined;
  const params = Object.entries(sel.params ?? {}).map(([k, v]) => (k === "effort" ? `effort ${v}` : `${k} ${typeof v === "object" ? JSON.stringify(v) : String(v)}`));
  const parts = [sel.profile ? `profile ${sel.profile}` : "", sel.harness ?? "", sel.gateway ? `via ${sel.gateway}` : "", sel.model ?? "", ...params,
    sel.computers?.length ? `computers ${sel.computers.join(", ")}` : ""].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

export interface EndpointCardKey { createdAt: number; seq: number }
type Appearance = { light?: Record<string, string>; dark?: Record<string, string> };

export interface EndpointCardStats { runs: number; active: number; users: number; todayUsd: number; monthUsd: number; lastRunAt?: string }

export interface EndpointCardSummary {
  id: string; name: string; enabled: boolean; agent: string; agentVersion?: string;
  mode: "turn" | "task";
  /** Where apps POST: {url}/runs. */
  runsUrl: string;
  /** How it can be called (runs, openai, voice) and where. */
  protocols: Array<"runs" | "openai" | "voice">;
  urls: { runs?: string; openai?: string; voice?: string };
  stats: EndpointCardStats;
  activeKeys: number;
  /** Something the owner must know (no active key: nobody can call it). */
  warning?: string;
}

/** A key in words: never its secret. */
export interface EndpointCardKeyRow {
  id: string; name: string; hint: string; status: "active" | "revoked";
  budget?: string; lastUsedAt?: string; revokedAt?: string; previousUntil?: string;
}

export interface EndpointCardRun {
  id: string; status: string; mode: string; user: string; session: string; keyId: string;
  createdAt: string; endedAt?: string; costUsd?: number; preview?: string; error?: string; test?: boolean;
}

export interface EndpointListCard {
  kind: "endpoints";
  key: EndpointCardKey;
  generatedAt: string;
  endpoints: EndpointCardSummary[];
  link?: string;
  appearance?: Appearance;
}

export interface EndpointDetailCard {
  kind: "endpoint";
  key: EndpointCardKey;
  generatedAt: string;
  endpoint: EndpointCardSummary & {
    description?: string;
    /** turn: its tools; task: its machine and connectors. */
    capabilities: string;
    /** The voice protocol: ElevenLabs agent, language, voice, or its sync error. */
    voice?: string;
    /** Its engine over the agent's (absent: the agent's). */
    engine?: string;
    inputSchema: boolean; outputSchema: boolean;
    allowedOrigins: string[];
    keys: EndpointCardKeyRow[];
  };
  runs: EndpointCardRun[];
  link?: string;
  appearance?: Appearance;
}

export type EndpointCard = EndpointListCard | EndpointDetailCard;

const money = (n: number) => `$${n.toFixed(2)}`;

function summary(e: AgentEndpointView): EndpointCardSummary {
  const activeKeys = e.keys.filter((k) => k.status === "active").length;
  return {
    id: e.id, name: e.name, enabled: e.enabled, agent: e.agent, ...(e.agentVersion ? { agentVersion: e.agentVersion } : {}),
    mode: e.mode, runsUrl: `${e.url}/runs`,
    protocols: e.protocols ?? ["runs"], urls: e.urls ?? { runs: `${e.url}/runs` },
    stats: {
      runs: e.stats.runs, active: e.stats.active, users: e.stats.users, todayUsd: e.stats.todayUsd, monthUsd: e.stats.monthUsd,
      ...(e.stats.lastRunAt ? { lastRunAt: e.stats.lastRunAt } : {}),
    },
    activeKeys,
    ...(e.enabled && !activeKeys ? { warning: "No active key: no app can call it yet" } : {}),
  };
}

export function buildEndpointListCard(o: { endpoints: AgentEndpointView[]; key: EndpointCardKey; link?: string }): EndpointListCard {
  return { kind: "endpoints", key: o.key, generatedAt: new Date().toISOString(), endpoints: o.endpoints.map(summary), ...(o.link ? { link: o.link } : {}) };
}

export function buildEndpointDetailCard(o: { endpoint: AgentEndpointView; runs: EndpointRunSummary[]; key: EndpointCardKey; link?: string }): EndpointDetailCard {
  const e = o.endpoint;
  const capabilities = e.mode === "turn"
    ? (e.tools.length ? e.tools.join(", ") : "no tools")
    : [`${e.task?.provider ?? "daytona"} machine per run`, e.task?.timeoutMinutes ? `${e.task.timeoutMinutes} min` : "", e.task?.effort ? `effort ${e.task.effort}` : "",
      e.connectors?.length ? `connectors ${e.connectors.join(", ")}` : "no connectors"].filter(Boolean).join(" · ");
  return {
    kind: "endpoint", key: o.key, generatedAt: new Date().toISOString(),
    endpoint: {
      ...summary(e), ...(e.description ? { description: e.description } : {}),
      capabilities,
      ...(endpointEngineLabel(e.engine) ? { engine: endpointEngineLabel(e.engine) } : {}),
      ...(e.voice && (e.protocols ?? []).includes("voice") ? { voice: e.voice.syncError ? `⚠ ${e.voice.syncError}` : [`ElevenLabs ${e.voice.agentId ?? "—"}`, e.voice.language, e.voice.voiceId ?? "", e.voice.firstMessage ? `“${e.voice.firstMessage.slice(0, 60)}”` : ""].filter(Boolean).join(" · ") } : {}),
      inputSchema: !!e.inputSchema, outputSchema: !!e.outputSchema, allowedOrigins: e.allowedOrigins,
      keys: e.keys.map((k) => {
        const budget = [k.budget?.dailyUsd !== undefined ? `${money(k.budget.dailyUsd)}/day` : "", k.budget?.monthlyUsd !== undefined ? `${money(k.budget.monthlyUsd)}/month` : ""].filter(Boolean).join(" · ");
        return {
          id: k.id, name: k.name, hint: k.hint, status: k.status, ...(budget ? { budget } : {}),
          ...(k.lastUsedAt ? { lastUsedAt: k.lastUsedAt } : {}), ...(k.revokedAt ? { revokedAt: k.revokedAt } : {}), ...(k.previousUntil ? { previousUntil: k.previousUntil } : {}),
        };
      }),
    },
    runs: o.runs.map((r) => ({
      id: r.id, status: r.status, mode: r.mode, user: r.user, session: r.session, keyId: r.keyId, createdAt: r.createdAt,
      ...(r.endedAt ? { endedAt: r.endedAt } : {}), ...(r.costUsd ? { costUsd: r.costUsd } : {}), ...(r.preview ? { preview: r.preview.slice(0, 160) } : {}),
      ...(r.error ? { error: r.error } : {}), ...(r.test ? { test: true } : {}),
    })),
    ...(o.link ? { link: o.link } : {}),
  };
}

const at = (iso?: string) => (iso ? iso.slice(0, 16).replace("T", " ") : "");
const statsLine = (s: EndpointCardStats) => `${s.runs} runs (${s.active} active) · ${s.users} users · ${money(s.todayUsd)} today · ${money(s.monthUsd)} this month`;

/** The card as text (clients without MCP Apps). */
export function endpointCardText(card: EndpointCard): string {
  if (card.kind === "endpoints") {
    if (!card.endpoints.length) return "No agent endpoints yet (polpo_endpoint_create).";
    return card.endpoints.map((e) => `- ${e.name} [${e.id}]${e.enabled ? "" : " (disabled)"} · ${e.agent} · ${e.mode} · ${e.protocols.join(" + ")} · POST ${e.runsUrl} · ${statsLine(e.stats)}`
      + `${e.stats.lastRunAt ? ` · last run ${at(e.stats.lastRunAt)}` : ""}${e.warning ? ` · ⚠ ${e.warning}` : ""}`).join("\n");
  }
  const e = card.endpoint;
  return [
    `${e.name} [${e.id}]${e.enabled ? "" : " (disabled)"} · agent ${e.agent}${e.agentVersion ? `@${e.agentVersion}` : ""} · ${e.mode} mode`,
    `engine: ${e.engine ?? "the agent's"}`,
    ...e.protocols.map((p) => (p === "runs" ? `POST ${e.runsUrl}` : `${p}: POST ${e.urls[p] ?? ""}${p === "openai" ? "/chat/completions" : ""}`)),
    e.voice ? `voice: ${e.voice}` : "",
    e.description ?? "",
    `${e.mode === "turn" ? "tools" : "task"}: ${e.capabilities}${e.inputSchema ? " · input schema" : ""}${e.outputSchema ? " · output schema" : ""}`,
    statsLine(e.stats),
    e.warning ? `⚠ ${e.warning}` : "",
    e.keys.length ? `keys:\n${e.keys.map((k) => `  - ${k.name} [${k.id}] ${k.hint} ${k.status}${k.budget ? ` · ${k.budget}` : ""}${k.lastUsedAt ? ` · last used ${at(k.lastUsedAt)}` : ""}`).join("\n")}` : "no keys",
    card.runs.length ? `last runs:\n${card.runs.map((r) => `  - ${at(r.createdAt)} ${r.status}${r.test ? " (test)" : ""} · ${r.user} · ${r.id}${r.costUsd ? ` · $${r.costUsd.toFixed(4)}` : ""}${r.error ? ` · ${r.error}` : ""}`).join("\n")}` : "no runs yet",
  ].filter(Boolean).join("\n");
}
