/**
 * What runs agent endpoints on a running instance (docs/agent-endpoints.md): the same internal
 * functions the other surfaces use, no HTTP to ourselves over the network.
 *
 *   turn  one streamed turn of the completions pipeline, in user context (TURN_USER_CONTEXT_HEADER):
 *         the user's memory, only the endpoint's tools, Polpo's engine
 *   task  Orchestrator.addTask on a fresh remote machine (computer "ephemeral", isolation "fresh"),
 *         followed through the task events
 */
import { parseAgentRef, type Task } from "@polpo-ai/core";
import { computeTaskCost } from "@polpo-ai/core/task-cost";
import {
  TURN_ENGINE_HEADER, TURN_MAX_STEPS_HEADER, TURN_TOOLS_HEADER, TURN_USER_CONTEXT_HEADER, internalCallHeaders, toolProgressDetail, CHAT_ORIGIN_HEADER,
} from "@polpo-ai/server";
import type { Orchestrator } from "../core/orchestrator.js";
import { connectorManagerFor } from "../mcp/runtime.js";
import type { EndpointRunFile } from "../endpoints/types.js";
import type { EndpointRunner, TaskSnapshot, TaskUpdate, TurnEvent } from "../endpoints/service.js";

export interface EndpointHostDeps {
  orchestrator: Orchestrator;
  /** The completions app (in-process). */
  completions: { request: (req: Request) => Response | Promise<Response> };
  /** The whole app (in-process): task files through the files API. */
  app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> };
  apiKey?: () => string | undefined;
  /** What a chat session's turns cost (USD), from the recorded token usage. */
  sessionCost?: (sessionId: string) => Promise<number | undefined>;
}

const filesOf = (t: Task): EndpointRunFile[] =>
  (t.outcomes ?? []).filter((o) => !!o.path).map((o) => ({
    id: o.id, name: o.label || o.path!.split("/").pop()!, ...(o.mimeType ? { mimeType: o.mimeType } : {}), ...(o.size ? { size: o.size } : {}),
  }));

/** Read an SSE response line by line: each `data:` payload. */
async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (line.startsWith("data:")) yield line.slice(5).trimStart();
      }
    }
    if (buf.startsWith("data:")) yield buf.slice(5).trimStart();
  } finally {
    reader.releaseLock();
  }
}

/** How much of a conversation a turn carries: the latest messages within these limits. */
const HISTORY_MAX_MESSAGES = 40;
const HISTORY_MAX_CHARS = 60_000;

/** A conversation's earlier user and assistant messages, for the next turn. */
export async function historyOf(o: Pick<Orchestrator, "getSessionStore">, sessionId: string): Promise<Array<{ role: "user" | "assistant"; content: string }>> {
  const all = await o.getSessionStore?.()?.getMessages(sessionId).catch(() => []) ?? [];
  const out: Array<{ role: "user" | "assistant"; content: string }> = [];
  let chars = 0;
  for (let i = all.length - 1; i >= 0 && out.length < HISTORY_MAX_MESSAGES; i--) {
    const m = all[i]!;
    if ((m.role !== "user" && m.role !== "assistant") || !m.content?.trim()) continue;
    chars += m.content.length;
    if (chars > HISTORY_MAX_CHARS) break;
    out.unshift({ role: m.role, content: m.content });
  }
  // a conversation the model reads starts with the user
  while (out.length && out[0]!.role !== "user") out.shift();
  return out;
}

export function createEndpointHost(deps: EndpointHostDeps): EndpointRunner {
  const o = deps.orchestrator;
  const auth = (): Record<string, string> => {
    const k = deps.apiKey?.();
    return k ? { authorization: `Bearer ${k}` } : {};
  };

  return {
    async checkAgent(agent, version) {
      const live = (await o.getAgents()).find((a) => a.name === agent);
      if (!live) return `no agent "${agent}"`;
      if (version) {
        const r = await o.getAgentVersioning().resolve(agent, version).catch(() => undefined);
        if (!r) return `no version "${version}" of ${agent}`;
      }
      return undefined;
    },

    async connectorIds() {
      return connectorManagerFor(o).store.list().map((c) => c.id);
    },

    async createSession({ title, agent, scope }) {
      return o.getSessionStore()!.create(title.slice(0, 120), agent, { scope });
    },

    async deleteSession(id) {
      await o.getSessionStore()?.deleteSession(id);
    },

    async turn(t, onEvent: (e: TurnEvent) => void) {
      const messages: Array<{ role: string; content: unknown }> = [];
      if (t.system) messages.push({ role: "system", content: t.system });
      // the conversation so far (this user's own session only), newest kept within a budget
      messages.push(...await historyOf(o, t.sessionId));
      messages.push({ role: "user", content: t.content });
      onEvent({ type: "sent" });
      const res = await deps.completions.request(new Request("http://polpo.internal/", {
        method: "POST",
        signal: t.signal,
        headers: {
          "content-type": "application/json",
          "x-session-id": t.sessionId,
          "x-polpo-lease-wait": "10000",
          [TURN_MAX_STEPS_HEADER]: String(t.maxSteps),
          [TURN_TOOLS_HEADER]: encodeURIComponent(JSON.stringify(t.tools)),
          [TURN_USER_CONTEXT_HEADER]: encodeURIComponent(t.memoryScope),
          // the endpoint's engine, over the agent's (the cascade's "endpoint" level)
          ...(t.engine ? { [TURN_ENGINE_HEADER]: encodeURIComponent(JSON.stringify(t.engine)) } : {}),
          ...(t.origin ? { [CHAT_ORIGIN_HEADER]: encodeURIComponent(JSON.stringify(t.origin)) } : {}),
          ...internalCallHeaders(),
          ...auth(),
        },
        body: JSON.stringify({ stream: true, agent: t.agentVersion ? `${t.agent}@${t.agentVersion}` : t.agent, messages }),
      }));
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => undefined) as { error?: { message?: string } } | undefined;
        throw new Error(j?.error?.message ?? `the turn failed (HTTP ${res.status})`);
      }
      const turnId = res.headers.get("x-turn-id");
      if (turnId) onEvent({ type: "turn", turnId });
      let text = "";
      for await (const data of sseData(res.body)) {
        if (data === "[DONE]") break;
        let chunk: any;
        try { chunk = JSON.parse(data); } catch { continue; }
        if (chunk?.error) throw new Error(chunk.error.message ?? "the turn failed");
        const choice = chunk?.choices?.[0];
        const delta = choice?.delta?.content;
        if (typeof delta === "string" && delta) { text += delta; onEvent({ type: "text", delta }); }
        const call = choice?.tool_call;
        if (call?.id && (call.state === "calling" || call.state === "completed" || call.state === "error")) {
          onEvent({ type: "tool", id: String(call.id), name: String(call.name ?? "tool"), state: call.state, ...(call.state === "calling" ? toolProgressDetail(call.arguments) : {}) });
        }
      }
      return { text: text.trim() };
    },

    async abortTurn(turnId) {
      await deps.completions.request(new Request(`http://polpo.internal/abort/${encodeURIComponent(turnId)}`, {
        method: "POST", headers: { ...internalCallHeaders(), ...auth() },
      }));
    },

    async sessionCost(sessionId) {
      return deps.sessionCost?.(sessionId);
    },

    async eraseMemory(scope) {
      await o.getMemoryStore()?.save("", scope);
    },

    async startTask(t) {
      const { name } = parseAgentRef(t.agent);
      const task = await o.addTask({
        title: t.title,
        description: t.description,
        assignTo: name,
        ...(t.agentVersion ? { agentVersion: t.agentVersion } : {}),
        origin: t.origin as any,
        // a machine of its own for every run: users never share files
        sandbox: { provider: t.task.provider, computer: "ephemeral", isolation: "fresh" } as any,
        maxDuration: t.task.timeoutMinutes * 60_000,
        // the endpoint's engine (profile, model, effort) or the task options' effort, over the agent's
        ...(() => {
          const effort = (t.engine?.params?.effort as typeof t.task.effort | undefined) ?? t.task.effort;
          const o = { ...(t.engine?.profile ? { profile: t.engine.profile } : {}), ...(t.engine?.model ? { model: t.engine.model } : {}), ...(effort ? { effort } : {}) };
          return Object.keys(o).length ? { engineOverride: o } : {};
        })(),
        toolScope: { connectors: t.connectors.length ? t.connectors : "none" },
        // isolated for the app's user (task-user-context.ts)
        userContext: t.userContext,
      });
      return { taskId: task.id };
    },

    async taskSnapshot(taskId): Promise<TaskSnapshot | undefined> {
      const t = await o.getStore().getTask(taskId);
      if (!t) return undefined;
      let costUsd: number | undefined;
      try { costUsd = computeTaskCost(t as any).usd; } catch { /* no runs yet */ }
      return {
        status: t.status,
        text: (t.result?.stdout ?? "").trim(),
        ...(t.status === "failed" ? { error: (t.result?.stderr ?? "").trim().split("\n").slice(-3).join("\n") || undefined } : {}),
        files: filesOf(t),
        ...(costUsd !== undefined ? { costUsd } : {}),
      };
    },

    watchTask(taskId, onUpdate: (u: TaskUpdate) => void) {
      const onTransition = (p: { taskId: string; to: string }) => { if (p.taskId === taskId) onUpdate({ type: "status", status: p.to }); };
      const onActivity = (p: { taskId: string; tool?: string; file?: string; summary?: string }) => {
        if (p.taskId !== taskId) return;
        const label = p.summary || [p.tool, p.file].filter(Boolean).join(" ");
        if (label) onUpdate({ type: "activity", label });
      };
      const onOutcome = async (p: { taskId: string }) => {
        if (p.taskId !== taskId) return;
        const t = await o.getStore().getTask(taskId).catch(() => undefined);
        if (t) onUpdate({ type: "files", files: filesOf(t) });
      };
      o.on("task:transition", onTransition as any);
      o.on("agent:activity", onActivity as any);
      o.on("task:outcome", onOutcome as any);
      return () => {
        o.off("task:transition", onTransition as any);
        o.off("agent:activity", onActivity as any);
        o.off("task:outcome", onOutcome as any);
      };
    },

    async cancelTask(taskId) {
      await o.killTask(taskId, { by: "agent endpoint", reason: "cancelled by the caller" });
    },

    async directTask(taskId, message) {
      await o.sendDirection(taskId, message, { mode: "auto" });
    },

    async deleteTask(taskId) {
      await o.deleteTask(taskId);
    },

    async taskFile(taskId, fileId) {
      const t = await o.getStore().getTask(taskId);
      const outcome = t?.outcomes?.find((x) => x.id === fileId && !!x.path);
      if (!outcome?.path) return undefined;
      const res = await deps.app.request(`/api/v1/files/read?${new URLSearchParams({ path: outcome.path, download: "1" })}`, { headers: auth() });
      return res.ok ? res : undefined;
    },
  };
}
