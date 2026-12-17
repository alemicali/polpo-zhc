/**
 * Autonomy (docs/autonomy.md): what agents do alone, announce, ask first or never do — the policy
 * (instance, teams, agents, the "always" answers), the simulator and the decision log.
 *
 * Scopes: reads need read; changing a policy changes the instance (polpo:admin).
 */
import { z } from "zod";
import { READ, UPDATE, apiError, apiGet, apiSend, dashboardLink, enc, looseObject, ok, qs, type McpDeps, type Register } from "./kit.js";

const LEVELS = ["L0", "L1", "L2", "L3", "L4"] as const;
const CONTEXTS = ["chat", "task", "endpoint", "channel_peer"] as const;
const DECISIONS = ["auto", "notify", "ask", "deny"] as const;

const ruleSchema = z.object({
  id: z.string().min(1).describe("A short id for the rule (unique in its layer)"),
  match: z.object({
    tools: z.array(z.string()).optional().describe("Tool names or globs (mcp__gmail__send*, browser_*)"),
    effect: z.array(z.enum(["read", "write_local", "communicate", "publish", "spend", "delete", "credential", "execute"])).optional().describe("What the call does: read, write_local (files, drafts), communicate (a message to people), publish, spend, delete, credential, execute"),
    connector: z.string().optional().describe("A connector id"),
    audience: z.array(z.enum(["self", "known", "new", "public"])).optional().describe("Who receives it (messages)"),
    amountOver: z.number().optional().describe("Spend over this amount"),
    context: z.array(z.enum(CONTEXTS)).optional().describe("Where the agent works: chat, task, endpoint, channel_peer"),
    topic: z.string().optional().describe("Only in this thread topic"),
    hours: z.string().optional().describe("Only in these local hours, HH:MM-HH:MM"),
  }).describe("When the rule applies (all given fields must match)"),
  decision: z.enum(DECISIONS).describe("auto (run), notify (run and tell), ask (a person first), deny (never)"),
  note: z.string().optional().describe("Why, shown with the decision"),
});

type Rule = z.infer<typeof ruleSchema>;
type Decision = { decision: string; reason: string; source?: { layer?: string; ruleId?: string }; level?: string; ceiling?: string; effect?: string };
type DecisionRecord = { ts: string; agent?: string; tool: string; context?: string; thread?: { kind: string; id: string }; decision: string; reason: string; source?: string; approvalId?: string; outcome?: string };

const ruleLine = (r: Rule) => {
  const m = r.match;
  const parts = [m.tools?.join(","), m.effect?.join(","), m.connector && `connector ${m.connector}`, m.audience && `to ${m.audience.join(",")}`,
    m.amountOver !== undefined && `over ${m.amountOver}`, m.context && `in ${m.context.join(",")}`, m.topic && `topic ${m.topic}`, m.hours && `at ${m.hours}`].filter(Boolean);
  return `- ${r.id}: ${parts.join(" · ") || "everything"} → ${r.decision}${r.note ? ` (${r.note})` : ""}`;
};
const decisionText = (d: Decision) => `${d.decision} — ${d.reason}${d.source?.layer ? ` [${d.source.layer}${d.source.ruleId ? `:${d.source.ruleId}` : ""}]` : ""}${d.level ? ` · level ${d.level}` : ""}${d.ceiling ? ` · ceiling ${d.ceiling}` : ""}${d.effect ? ` · effect ${d.effect}` : ""}`;

export function registerAutonomyTools(tool: Register, deps: McpDeps): void {
  tool("core", "polpo_autonomy_get", {
    title: "Autonomy policy",
    description: "What agents may do alone (docs/autonomy.md). Without agent: the instance's policy (ceiling, ceiling for people who are not the owner, rules, each team's ceiling and rules), "
      + "the L0–L4 level table by effect (read, write_local, communicate, publish, spend, delete, credential, execute) and the built-in rules. With agent: its level per context, its rules, the actions a person allowed "
      + "\"always\" and the level it actually gets after the ceilings. Defaults: chat L2, task L3, endpoint and channel peers L1.",
    inputSchema: { agent: z.string().optional().describe("An agent's name: its own policy instead of the instance's") },
    outputSchema: { autonomy: looseObject },
    annotations: READ,
  }, async ({ agent }) => {
    const r = await apiGet(deps, agent ? `/autonomy/agents/${enc(agent)}` : "/autonomy");
    if (!r.ok) return apiError(r, "Reading the autonomy policy");
    const d = r.data as Record<string, any>;
    const lines: string[] = [];
    if (agent) {
      const p = d.policy ?? {};
      lines.push(`${agent}: level ${typeof p.level === "string" ? p.level : p.level ? JSON.stringify(p.level) : "default"}${p.ceiling ? ` · ceiling ${p.ceiling}` : ""}`);
      lines.push(`effective: ${Object.entries(d.effectiveLevels ?? {}).map(([k, v]) => `${k} ${v}`).join(", ")}`);
      if (p.rules?.length) lines.push("rules:", ...p.rules.map(ruleLine));
      if (d.always?.length) lines.push("allowed always (polpo_autonomy_update forget_always to remove):", ...d.always.map(ruleLine));
    } else {
      const p = d.policy ?? {};
      lines.push(`instance: ${p.ceiling ? `ceiling ${p.ceiling}` : "no ceiling"}${p.untrustedCeiling ? ` · not-owner ceiling ${p.untrustedCeiling}` : ""}`);
      if (p.rules?.length) lines.push("rules:", ...p.rules.map(ruleLine));
      for (const [team, t] of Object.entries((p.teams ?? {}) as Record<string, { ceiling?: string; rules?: Rule[] }>)) {
        lines.push(`team ${team}: ${t.ceiling ? `ceiling ${t.ceiling}` : "no ceiling"}`, ...(t.rules ?? []).map(ruleLine));
      }
      lines.push(`defaults: ${Object.entries(d.defaults ?? {}).map(([k, v]) => `${k} ${v}`).join(", ")}`);
      if (Array.isArray(d.seeded)) lines.push("built-in rules:", ...d.seeded.map(ruleLine));
    }
    lines.push(`On the dashboard: ${dashboardLink(deps, agent ? `/agents/${enc(agent)}?tab=autonomy` : "/settings/autonomy")}`);
    return ok(lines.join("\n"), { autonomy: d });
  });

  tool("core", "polpo_autonomy_update", {
    title: "Set autonomy",
    description: "Change what agents may do alone. Without agent: the instance policy (ceiling caps every agent, untrusted_ceiling caps turns from people who are not the owner, rules, teams). "
      + "With agent: its level (one, or per context), ceiling and rules; forget_always removes one \"always\" answer. A deny from any layer wins; ceilings only lower. "
      + "Given fields replace the current ones; null clears a field. Check the result with polpo_autonomy_simulate.",
    inputSchema: {
      agent: z.string().optional().describe("An agent's name: change its policy instead of the instance's"),
      level: z.union([z.enum(LEVELS), z.record(z.enum(CONTEXTS), z.enum(LEVELS))]).nullable().optional().describe("Agent: L0–L4, or per context { chat, task, endpoint, channel_peer }"),
      ceiling: z.enum(LEVELS).nullable().optional().describe("The highest level allowed (instance: every agent; agent: this one)"),
      untrusted_ceiling: z.enum(LEVELS).nullable().optional().describe("Instance: the highest level when the person is not the owner (channel peers, public endpoints)"),
      rules: z.array(ruleSchema).nullable().optional().describe("The layer's rules (replace the current ones)"),
      teams: z.record(z.string(), z.object({ ceiling: z.enum(LEVELS).optional(), rules: z.array(ruleSchema).optional() })).nullable().optional().describe("Instance: each team's ceiling and rules, by team name"),
      forget_always: z.string().optional().describe("Agent: the id of an \"always\" answer to remove (the agent asks again)"),
    },
    outputSchema: { autonomy: looseObject },
    annotations: UPDATE,
    scope: "polpo:admin",
  }, async (a) => {
    if (a.forget_always) {
      if (!a.agent) return apiError({ error: "forget_always needs agent", status: 400 }, "Forgetting an answer");
      const r = await apiSend(deps, "DELETE", `/autonomy/agents/${enc(a.agent)}/always/${enc(a.forget_always)}`);
      if (!r.ok) return apiError(r, "Forgetting an answer");
      return ok(`${a.agent} asks again before that action (${a.forget_always} removed).`, { autonomy: { removed: a.forget_always } });
    }
    const cur = await apiGet(deps, a.agent ? `/autonomy/agents/${enc(a.agent)}` : "/autonomy");
    if (!cur.ok) return apiError(cur, "Reading the autonomy policy");
    const policy: Record<string, unknown> = { ...((cur.data as Record<string, any>).policy ?? {}) };
    const set = (key: string, v: unknown) => { if (v === null) delete policy[key]; else if (v !== undefined) policy[key] = v; };
    set("level", a.level); set("ceiling", a.ceiling); set("rules", a.rules);
    if (!a.agent) { set("untrustedCeiling", a.untrusted_ceiling); set("teams", a.teams); }
    const r = await apiSend(deps, "PUT", a.agent ? `/autonomy/agents/${enc(a.agent)}` : "/autonomy", Object.keys(policy).length ? policy : null);
    if (!r.ok) return apiError(r, "Saving the autonomy policy");
    return ok(`Saved ${a.agent ? `${a.agent}'s` : "the instance"} autonomy policy.`, { autonomy: r.data as Record<string, unknown> });
  });

  tool("core", "polpo_autonomy_simulate", {
    title: "Simulate autonomy",
    description: "What the gate would decide for a tool call — auto, notify, ask or deny — and why (the layer and rule), without running anything. "
      + "Use it to check a policy change or to tell a person why an agent asked.",
    inputSchema: {
      tool: z.string().min(1).describe("The tool name (whatsapp_send, mcp__gmail__send_email, bash…)"),
      agent: z.string().optional().describe("The agent (default: Polpo's instance policy)"),
      context: z.enum(CONTEXTS).optional().describe("Where: chat (default), task, endpoint, channel_peer"),
      args: z.record(z.string(), z.any()).optional().describe("The call's arguments, if they matter"),
      audience: z.enum(["self", "known", "new", "public"]).optional().describe("Who receives it (messages)"),
      amount: z.number().optional().describe("The amount (spend)"),
    },
    outputSchema: { decision: looseObject },
    annotations: READ,
  }, async (a) => {
    const r = await apiSend(deps, "POST", "/autonomy/simulate", a);
    if (!r.ok) return apiError(r, "Simulating the decision");
    return ok(decisionText(r.data as Decision), { decision: r.data as Record<string, unknown> });
  });

  tool("core", "polpo_autonomy_decisions", {
    title: "Autonomy decisions",
    description: "The decision log, newest first: every call that was not a plain read — run alone, announced, asked (with the answer) or refused — with why.",
    inputSchema: {
      agent: z.string().optional().describe("Only this agent's decisions"),
      decision: z.enum(DECISIONS).optional().describe("Only this decision"),
      tool: z.string().optional().describe("Only this tool"),
      session_id: z.string().optional().describe("Only this chat"),
      task_id: z.string().optional().describe("Only this task"),
      limit: z.number().int().min(1).max(500).optional().describe("How many (default 50)"),
    },
    outputSchema: { decisions: z.array(looseObject) },
    annotations: READ,
  }, async (a) => {
    const r = await apiGet(deps, `/autonomy/decisions${qs({ agent: a.agent, decision: a.decision, tool: a.tool, sessionId: a.session_id, taskId: a.task_id, limit: a.limit ?? 50 })}`);
    if (!r.ok) return apiError(r, "Reading the decision log");
    const list = ((r.data as { decisions?: DecisionRecord[] }).decisions ?? []);
    const lines = list.map((d) => `- ${d.ts.slice(0, 16).replace("T", " ")} ${d.agent ?? "polpo"} ${d.tool} → ${d.decision}${d.outcome ? ` (${d.outcome})` : ""}: ${d.reason}`
      + `${d.thread ? ` · ${d.thread.kind === "task" ? "task" : "chat"} ${d.thread.id}` : ""}${d.approvalId ? ` · approval ${d.approvalId}` : ""}`);
    return ok(lines.join("\n") || "No decisions.", { decisions: list as unknown as Record<string, unknown>[] });
  });
}
