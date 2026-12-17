/**
 * Intents (docs/autonomy.md §5): what an agent sets out to do, approved once — list and read them,
 * write one for an agent (active at once: a standing job, or one for a chat or task), report
 * progress, close or revoke. Agents propose theirs with intent_propose; the person answers with
 * polpo_approval_resolve (kind intent).
 *
 * Scopes: reads need read; writing or revoking one changes what an agent may do (polpo:admin).
 */
import { z } from "zod";
import { intentLine, type Intent } from "@polpo-ai/core/intents";
import { READ, UPDATE, apiError, apiGet, apiSend, dashboardLink, enc, looseObject, ok, qs, type McpDeps, type Register } from "./kit.js";

const EFFECTS = ["read", "write_local", "communicate", "publish", "spend", "delete", "credential", "execute"] as const;
const STATUSES = ["open", "proposed", "approved", "rejected", "active", "completed", "expired", "revoked", "deviated"] as const;

const scopeSchema = z.object({
  tools: z.array(z.string()).optional().describe("Tool names, * globs allowed (browser_*, mcp__vinted__*)"),
  effects: z.array(z.enum(EFFECTS)).optional().describe("Kinds of action it covers"),
  domains: z.array(z.string()).optional().describe("Sites the browser may act on (vinted.it)"),
  recipients: z.array(z.string()).optional().describe("Who messages may go to"),
  max_actions: z.number().min(0).optional().describe("Most actions in total"),
  max_irreversible: z.number().min(0).optional().describe("Irreversible actions included (publish, send, pay, delete); none when not set"),
  max_spend: z.number().min(0).optional().describe("Most money spent in total"),
  expires_at: z.string().optional().describe("ISO time it ends"),
  preview: z.record(z.string(), z.string()).optional().describe("Values the final submit page must show (title, price…)"),
});
type Scope = z.infer<typeof scopeSchema>;
const apiScope = (s: Scope) => ({
  ...(s.tools ? { tools: s.tools } : {}), ...(s.effects ? { effects: s.effects } : {}), ...(s.domains ? { domains: s.domains } : {}),
  ...(s.recipients ? { recipients: s.recipients } : {}), ...(s.max_actions !== undefined ? { maxActions: s.max_actions } : {}),
  ...(s.max_irreversible !== undefined ? { maxIrreversible: s.max_irreversible } : {}), ...(s.max_spend !== undefined ? { maxSpend: s.max_spend } : {}),
  ...(s.expires_at ? { expiresAt: s.expires_at } : {}), ...(s.preview ? { preview: s.preview } : {}),
});

export function registerIntentTools(tool: Register, deps: McpDeps): void {
  tool("core", "polpo_intents_list", {
    title: "Intents",
    description: "Agents' intents (docs/autonomy.md §5): what each set out to do, the expected outcome, the scope (tools, effects, sites, recipients, limits), "
      + "the status (proposed, active, completed, deviated…) and how much of it is used. With id: that intent and its steps. Newest first.",
    inputSchema: {
      id: z.string().optional().describe("One intent, with its steps"),
      agent: z.string().optional().describe("Only this agent's"),
      status: z.enum(STATUSES).optional().describe("open (not closed yet) or one status"),
      session_id: z.string().optional().describe("Only this chat's"),
      task_id: z.string().optional().describe("Only this task's"),
      limit: z.number().int().min(1).max(500).optional().describe("How many (default 50)"),
    },
    outputSchema: { intents: z.array(looseObject) },
    annotations: READ,
  }, async (a) => {
    if (a.id) {
      const r = await apiGet(deps, `/intents/${enc(a.id)}`);
      if (!r.ok) return apiError(r, `Reading intent ${a.id}`);
      const d = r.data as { intent: Intent; children: Intent[] };
      return ok([intentLine(d.intent), ...d.children.map((c) => `  - ${intentLine(c)}`)].join("\n"), { intents: [d.intent, ...d.children] as unknown as Record<string, unknown>[] });
    }
    const r = await apiGet(deps, `/intents${qs({ agent: a.agent, status: a.status, sessionId: a.session_id, taskId: a.task_id, limit: a.limit ?? 50 })}`);
    if (!r.ok) return apiError(r, "Reading intents");
    const list = ((r.data as { intents?: Intent[] }).intents ?? []);
    const lines = list.map((i) => `- ${i.agent}: ${intentLine(i)}`);
    return ok(lines.join("\n") || "No intents.", { intents: list as unknown as Record<string, unknown>[] });
  });

  tool("core", "polpo_intent_create", {
    title: "Write an intent",
    description: "Write an intent for an agent: active at once (you approve it by writing it). For a standing job (standing: true — e.g. answering buyers about availability and shipping) "
      + "or one for a chat or task. The agent's calls inside the scope then run without asking; irreversible ones only up to max_irreversible.",
    inputSchema: {
      agent: z.string().min(1).describe("The agent"),
      goal: z.string().min(1).describe("What it sets out to do"),
      outcome: z.string().min(1).describe("The expected result"),
      scope: scopeSchema.describe("What it covers"),
      proof: z.string().optional().describe("What proves it is done"),
      standing: z.boolean().optional().describe("No expiry, every conversation of the agent"),
      session_id: z.string().optional().describe("Only in this chat"),
      task_id: z.string().optional().describe("Only in this task"),
    },
    outputSchema: { intent: looseObject },
    annotations: UPDATE,
    scope: "polpo:admin",
  }, async (a) => {
    const r = await apiSend(deps, "POST", "/intents", {
      agent: a.agent, goal: a.goal, outcome: a.outcome, scope: apiScope(a.scope), ...(a.proof ? { proof: a.proof } : {}), ...(a.standing ? { standing: true } : {}),
      ...(a.session_id ? { sessionId: a.session_id } : {}), ...(a.task_id ? { taskId: a.task_id } : {}),
    });
    if (!r.ok) return apiError(r, "Writing the intent");
    const i = (r.data as { intent: Intent }).intent;
    return ok(`${intentLine(i)}\nOn the dashboard: ${dashboardLink(deps, `/agents/${enc(a.agent)}?tab=autonomy`)}`, { intent: i as unknown as Record<string, unknown> });
  });

  tool("core", "polpo_intent_update", {
    title: "Update an intent",
    description: "Report an intent's progress (step, of, note), add evidence, close it (status completed) or revoke it (revoke: true — its calls ask again).",
    inputSchema: {
      id: z.string().min(1).describe("The intent's id"),
      step: z.number().optional().describe("The step reached"),
      of: z.number().optional().describe("Steps in total"),
      note: z.string().optional().describe("What happened"),
      links: z.array(z.string()).optional().describe("Evidence links"),
      status: z.enum(["completed"]).optional().describe("completed: it is done"),
      revoke: z.boolean().optional().describe("Stop it and its steps"),
    },
    outputSchema: { intent: looseObject },
    annotations: UPDATE,
    scope: "polpo:admin",
  }, async (a) => {
    const r = a.revoke
      ? await apiSend(deps, "POST", `/intents/${enc(a.id)}/revoke`)
      : await apiSend(deps, "PATCH", `/intents/${enc(a.id)}`, {
        ...(a.step !== undefined ? { step: a.step } : {}), ...(a.of !== undefined ? { of: a.of } : {}), ...(a.note ? { note: a.note } : {}),
        ...(a.links?.length ? { evidence: { links: a.links } } : {}), ...(a.status ? { status: a.status } : {}),
      });
    if (!r.ok) return apiError(r, `Updating intent ${a.id}`);
    const i = (r.data as { intent: Intent }).intent;
    return ok(intentLine(i), { intent: i as unknown as Record<string, unknown> });
  });
}
