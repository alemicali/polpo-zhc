/**
 * External agents' work (docs/external-agents.md): the tools an outside worker — a
 * Claude Code subagent an operator drives, any MCP client — uses to do the tasks of agents with
 * engine "external": list the claimable ones, claim one, heartbeat, complete it with the result,
 * outcomes and usage (recorded as the task's run), or release it.
 *
 * Scope: polpo:external (a key made for a worker); work and admin hold it too. They call
 * /api/v1/external (routes/external-work.ts).
 */
import { z } from "zod";
import { costUsdText } from "@polpo-ai/core/costs";
import type { ExternalTaskView } from "@polpo-ai/core/external-agents";
import { READ, UPDATE, WRITE, apiError, apiGet, apiSend, dashboardLink, enc, looseObject, ok, qs, short, type McpDeps, type Register } from "./kit.js";

const age = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);

export function externalTaskLine(t: ExternalTaskView): string {
  const claim = t.claim ? ` · claimed by ${t.claim.worker ?? "a worker"} ${age(t.claim.ageMs)} ago (claimId ${t.claim.claimId})${t.claim.heartbeatAt ? `, heartbeat ${t.claim.heartbeatAt.slice(11, 19)}` : ""}` : "";
  const waiting = t.waitingFor ? ` · waits for ${t.waitingFor}` : "";
  return `- [${t.id}] ${t.title} (${t.agent}, ${t.state})${t.group ? ` · ${t.group}` : ""}${claim}${waiting}`;
}

const outcomeSchema = z.object({
  type: z.enum(["text", "json", "url", "file", "media"]).describe("As register_outcome: text, json, url, file (documents) or media (images, audio, video)"),
  label: z.string().min(1).describe("What it is (match the task's expected outcomes' labels)"),
  text: z.string().optional().describe("text: the content"),
  data: z.unknown().optional().describe("json: any JSON value"),
  url: z.string().optional().describe("url: the link"),
  path: z.string().optional().describe("file/media: a file on the Polpo server (its workspace), when you run there"),
  filename: z.string().optional().describe("file/media with content_base64: the file name"),
  content_base64: z.string().optional().describe("file/media: the bytes, base64 (at most 25 MB)"),
  mime_type: z.string().optional(),
});

export function registerExternalWorkTools(tool: Register, deps: McpDeps): void {
  tool("tasks", "polpo_external_tasks", {
    title: "External agents' tasks",
    description: "The tasks of external agents (agents with engine \"external\": Polpo never runs them — an outside worker like you claims and completes them). "
      + "Default: the claimable ones (pending, dependencies done, nothing holding them). state=waiting shows what each waits for; claimed shows who has them and since when. "
      + "Then: polpo_external_claim → do the work → polpo_external_complete (or polpo_external_release).",
    inputSchema: {
      agent: z.string().optional().describe("Only this external agent's tasks"),
      state: z.enum(["claimable", "waiting", "claimed", "paused", "all"]).optional().describe("Default claimable"),
    },
    outputSchema: { tasks: z.array(looseObject) },
    annotations: READ,
    scope: "polpo:external",
  }, async ({ agent, state }) => {
    const r = await apiGet(deps, `/external/tasks${qs({ agent, state })}`);
    if (!r.ok) return apiError(r, "Listing external tasks");
    const tasks = r.data as ExternalTaskView[];
    const empty = state && state !== "claimable" ? "No such tasks." : "Nothing to claim right now (state=waiting shows what the others wait for).";
    return ok(tasks.length ? tasks.map(externalTaskLine).join("\n") : empty, { tasks: tasks as unknown as Record<string, unknown>[] });
  });

  tool("tasks", "polpo_external_task_get", {
    title: "External task",
    description: "One task of an external agent with what you need to do it: the description, expected outcomes, expectations (how it is assessed), its claim, and what its dependencies produced.",
    inputSchema: { task_id: z.string().min(1).describe("The task's id (from polpo_external_tasks)") },
    outputSchema: { task: looseObject },
    annotations: READ,
    scope: "polpo:external",
  }, async ({ task_id }) => {
    const r = await apiGet(deps, `/external/tasks/${enc(task_id)}`);
    if (!r.ok) return apiError(r, "Reading the task");
    const t = r.data as ExternalTaskView & { dependencyResults?: string };
    const lines = [
      externalTaskLine(t),
      "",
      t.description,
      t.expectedOutcomes?.length ? `\nExpected outcomes: ${t.expectedOutcomes.map((o) => `${o.label} (${o.type}${o.required === false ? ", optional" : ""})`).join("; ")}` : "",
      t.expectations?.length ? `Assessed by: ${t.expectations.map((e) => e.type + (e.criteria ? ` (${short(e.criteria, 120)})` : "")).join("; ")}` : "",
      t.dependencyResults ? `\n${t.dependencyResults}` : "",
    ].filter((l) => l !== "");
    return ok(lines.join("\n"), { task: t as unknown as Record<string, unknown> });
  });

  tool("tasks", "polpo_external_claim", {
    title: "Claim an external task",
    description: "Take a claimable task of an external agent: it goes in progress with you as its worker (shown on the task and the agent page). Keep the claimId: "
      + "polpo_external_complete, polpo_external_heartbeat and polpo_external_release need it. Fails when the task is not ready or someone else has it.",
    inputSchema: {
      task_id: z.string().min(1).describe("The task's id (from polpo_external_tasks)"),
      worker: z.string().optional().describe("Who works on it, e.g. \"claude-code@laptop\" (default: this connection's key name)"),
      note: z.string().optional().describe("A short note shown with the claim"),
    },
    outputSchema: { claimId: z.string(), task: looseObject },
    annotations: WRITE,
    scope: "polpo:external",
  }, async ({ task_id, worker, note }) => {
    const r = await apiSend(deps, "POST", `/external/tasks/${enc(task_id)}/claim`, { ...(worker ? { worker } : {}), ...(note ? { note } : {}) });
    if (!r.ok) return apiError(r, "Claiming the task", r.status === 409 ? "List the claimable tasks again (polpo_external_tasks)." : undefined);
    const d = r.data as { claimId: string; task: ExternalTaskView & { dependencyResults?: string } };
    return ok(`Claimed [${d.task.id}] ${d.task.title} — claimId ${d.claimId}. Do the work, then polpo_external_complete with this claimId (status, result, outcomes, usage).\n\n${d.task.description}${d.task.dependencyResults ? `\n\n${d.task.dependencyResults}` : ""}`,
      { claimId: d.claimId, task: d.task as unknown as Record<string, unknown> });
  });

  tool("tasks", "polpo_external_heartbeat", {
    title: "Heartbeat an external claim",
    description: "Optional, on long work: tell Polpo you are still on the task (the claim's last heartbeat), with a short progress note.",
    inputSchema: { task_id: z.string().min(1).describe("The task's id (from polpo_external_tasks)"), claim_id: z.string().min(1).describe("From polpo_external_claim"), note: z.string().optional().describe("Progress note") },
    outputSchema: { claim: looseObject },
    annotations: UPDATE,
    scope: "polpo:external",
  }, async ({ task_id, claim_id, note }) => {
    const r = await apiSend(deps, "POST", `/external/tasks/${enc(task_id)}/heartbeat`, { claimId: claim_id, ...(note ? { note } : {}) });
    if (!r.ok) return apiError(r, "Sending the heartbeat");
    return ok("Heartbeat recorded.", { claim: r.data as Record<string, unknown> });
  });

  tool("tasks", "polpo_external_complete", {
    title: "Complete an external task",
    description: "Report the work on a claimed task: status done or failed, the result (your final answer or summary; failed: why), outcomes (as register_outcome) and usage — "
      + "tokens {input, output, cacheRead, cacheWrite}, model, duration, the actual cost in USD (0 on a subscription plan) and the pay-as-you-go equivalent if you know it (else Polpo estimates it from the model's list price). "
      + "It is recorded as the task's run, so the time, tokens and cost show in Polpo like any agent's; then the task is assessed (expectations, approval gates) and its dependents start.",
    inputSchema: {
      task_id: z.string().min(1).describe("The task's id (from polpo_external_tasks)"),
      claim_id: z.string().min(1).describe("From polpo_external_claim"),
      status: z.enum(["done", "failed"]).describe("done: the work is finished; failed: it could not be done (retried like any failure)"),
      result: z.string().optional().describe("Your final answer or summary (failed: why)"),
      outcomes: z.array(outcomeSchema).max(50).optional().describe("The deliverables, as register_outcome (at most 50)"),
      usage: z.object({
        tokens: z.object({ input: z.number().min(0).optional(), output: z.number().min(0).optional(), cacheRead: z.number().min(0).optional(), cacheWrite: z.number().min(0).optional() }).optional(),
        model: z.string().optional(),
        duration_ms: z.number().min(0).optional().describe("Default: from the claim to now"),
        cost_usd: z.number().min(0).optional().describe("What it actually cost (0 on a subscription)"),
        equivalent_cost_usd: z.number().min(0).optional().describe("What it would cost pay-as-you-go"),
        note: z.string().optional(),
      }).optional().describe("Usage: tokens, model, duration, actual cost (0 on a subscription) and the pay-as-you-go equivalent"),
    },
    outputSchema: { run: looseObject },
    annotations: WRITE,
    scope: "polpo:external",
  }, async ({ task_id, claim_id, status, result, outcomes, usage }) => {
    const r = await apiSend(deps, "POST", `/external/tasks/${enc(task_id)}/complete`, {
      claimId: claim_id, status, ...(result !== undefined ? { result } : {}),
      ...(outcomes?.length ? {
        outcomes: outcomes.map(({ content_base64, mime_type, ...o }) => ({ ...o, ...(content_base64 ? { contentBase64: content_base64 } : {}), ...(mime_type ? { mimeType: mime_type } : {}) })),
      } : {}),
      ...(usage ? {
        usage: {
          ...(usage.tokens ? { tokens: usage.tokens } : {}), ...(usage.model ? { model: usage.model } : {}),
          ...(usage.duration_ms !== undefined ? { durationMs: usage.duration_ms } : {}), ...(usage.cost_usd !== undefined ? { costUsd: usage.cost_usd } : {}),
          ...(usage.equivalent_cost_usd !== undefined ? { equivalentCostUsd: usage.equivalent_cost_usd } : {}), ...(usage.note ? { note: usage.note } : {}),
        },
      } : {}),
    });
    if (!r.ok) return apiError(r, "Completing the task");
    const run = (r.data as { run: { cost?: { harnessUsd?: number; equivalentUsd?: number; tokens?: number }; durationMs?: number } }).run;
    const cost = run.cost ?? {};
    return ok(`Recorded: ${status}${cost.tokens ? ` · ${cost.tokens.toLocaleString("en-US")} tokens` : ""} · actual ${costUsdText(cost.harnessUsd ?? 0)}`
      + `${cost.equivalentUsd !== undefined ? ` · pay-as-you-go equivalent ${costUsdText(cost.equivalentUsd)}` : ""}${run.durationMs !== undefined ? ` · ${Math.round(run.durationMs / 1000)} s` : ""}. `
      + `The task is being assessed; its dependents start when it is done. ${dashboardLink(deps, `/tasks/${enc(task_id)}`)}`, { run: run as Record<string, unknown> });
  });

  tool("tasks", "polpo_external_release", {
    title: "Release an external claim",
    description: "Give back a claimed task you will not finish: it is pending again, claimable by any worker (the claim is closed without cost).",
    inputSchema: { task_id: z.string().min(1).describe("The task's id (from polpo_external_tasks)"), claim_id: z.string().min(1).describe("From polpo_external_claim"), reason: z.string().optional().describe("Why it is given back") },
    outputSchema: { task: looseObject },
    annotations: UPDATE,
    scope: "polpo:external",
  }, async ({ task_id, claim_id, reason }) => {
    const r = await apiSend(deps, "POST", `/external/tasks/${enc(task_id)}/release`, { claimId: claim_id, ...(reason ? { reason } : {}) });
    if (!r.ok) return apiError(r, "Releasing the claim");
    return ok("Released: the task is claimable again.", { task: r.data as Record<string, unknown> });
  });
}
