/**
 * Gateways and engine profiles through MCP (docs/engine-profiles.md):
 *
 * - polpo_engines_list (read): gateways (settings and derived: harness settings, custom providers,
 *   env / OAuth), profiles with who uses each, the default profile, gateway budgets; with history_of,
 *   the change log of a gateway or profile.
 * - polpo_engine_gateway_save / polpo_engine_profile_save (settings, admin): create or replace (a new
 *   version, the change logged). A gateway's key is a vault reference: when the entry is missing the
 *   tool returns setup_url + setup_id (polpo_setup_wait); inline secrets are refused.
 * - polpo_engine_profile_enable (settings, admin): a profile's safety switch (disabling asks confirm:
 *   new runs naming it are paused, running ones go on; enabling resumes the tasks paused for it).
 * - polpo_engine_delete (settings, admin, confirm): a gateway or a profile (force when in use).
 * - polpo_engine_assign (settings, admin): a profile (or overrides) for an agent, a mission, a mission's
 *   agent, or the instance default. A task's profile: polpo_task_create / polpo_task_update `profile`.
 * - polpo_engine_resolve (read): which engine a run would use, level by level.
 * - polpo_engine_migrate (settings, admin): env / OAuth secrets into the vault, or clone agents into
 *   profiles of their base agent (dry run by default).
 * - polpo_engines_show (card): engine-profile-cards.ts.
 */
import { z } from "zod";
import {
  DESTRUCTIVE, READ, UPDATE, apiError, apiGet, apiSend, confirmParam, enc, fail, looseObject, ok,
  type McpDeps, type Register,
} from "./kit.js";
import { setupHandoff } from "./setup.js";

type Gateway = {
  id: string; label?: string; kind: string; source: string; origin: "settings" | "derived"; provider?: string; baseUrl?: string; format?: string;
  credentialRef?: { owner: string; service: string }; credential?: { status: string; owner: string; service: string }; profiles: string[]; version?: number;
  budget?: { monthlyUsd: number; levels: Array<{ atPercent: number; action: string }> }; budgetStatus?: { spentUsd: number; monthlyUsd: number; percent: number; holdsNew: boolean };
};
type Profile = {
  id: string; label?: string; harness: string; gateway?: string; model?: string; params?: Record<string, unknown>; computers?: string[]; origin: "settings" | "derived";
  version?: number; problem?: string; usage: { agents: string[]; missions: Array<{ id: string; name: string }>; tasks: Array<{ id: string; title: string }>; default: boolean };
  enabled?: boolean; pausedTasks?: number;
};
type Engines = { gateways: Gateway[]; profiles: Profile[]; defaultProfile?: string; warnings: string[] };

const HARNESS_TEXT: Record<string, string> = { polpo: "Polpo", "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode", cli: "CLI" };

export const gatewayLine = (g: Gateway) => [
  `- gateway ${g.id}${g.label ? ` (${g.label})` : ""}: ${g.kind}${g.provider ? ` ${g.provider}` : ""}${g.baseUrl ? ` ${g.baseUrl}` : ""}`,
  g.origin === "derived" ? `derived from ${g.source} (read-only)` : `v${g.version ?? 1}`,
  g.credential ? `key ${g.credential.owner}/${g.credential.service} ${g.credential.status}` : "",
  g.budgetStatus ? `budget $${g.budgetStatus.spentUsd.toFixed(2)} of $${g.budgetStatus.monthlyUsd} (${g.budgetStatus.percent}%${g.budgetStatus.holdsNew ? ", HOLDING new runs" : ""})` : g.budget ? `budget $${g.budget.monthlyUsd}/month` : "",
  g.profiles.length ? `profiles ${g.profiles.join(", ")}` : "",
].filter(Boolean).join(" · ");

export const profileLine = (p: Profile, def?: string) => [
  `- profile ${p.id}${p.label ? ` (${p.label})` : ""}${p.id === def ? " [default]" : ""}: ${HARNESS_TEXT[p.harness] ?? p.harness}${p.gateway ? ` via ${p.gateway}` : ""}${p.model ? ` · ${p.model}` : ""}`,
  p.params && Object.keys(p.params).length ? `params ${JSON.stringify(p.params)}` : "",
  p.computers?.length ? `prefers ${p.computers.join(", ")}` : "",
  p.origin === "derived" ? "derived (read-only)" : `v${p.version ?? 1}`,
  p.enabled === false ? `DISABLED (new runs paused${p.pausedTasks ? `, ${p.pausedTasks} tasks paused` : ""})` : "",
  p.problem ? `UNHEALTHY: ${p.problem}` : "healthy",
  p.usage.agents.length ? `agents ${p.usage.agents.join(", ")}` : "",
  p.usage.missions.length ? `missions ${p.usage.missions.map((m) => m.name).join(", ")}` : "",
  p.usage.tasks.length ? `${p.usage.tasks.length} open tasks` : "",
].filter(Boolean).join(" · ");

const selection = z.union([
  z.string().describe("A profile id"),
  z.object({
    profile: z.string().optional(), harness: z.enum(["polpo", "claude-code", "codex", "opencode", "cli"]).optional(), gateway: z.string().optional(),
    model: z.string().optional(), params: z.record(z.string(), z.unknown()).optional(), computers: z.array(z.string()).optional(),
  }).describe("A profile and / or partial overrides (e.g. { profile, params: { effort: \"low\" } })"),
]);

export function registerEngineTools(tool: Register, deps: McpDeps): void {
  tool("settings", "polpo_engines_list", {
    title: "List gateways and engine profiles",
    description: "The model gateways (where an engine's model requests go and how they authenticate: provider APIs, Bedrock, Vertex, Vercel AI Gateway, custom gateways such as "
      + "Cloudflare Workers AI, ChatGPT plans, CLI plans; settings ones and the ones derived from the harness settings, custom providers and this server's env / OAuth) and the "
      + "engine profiles (harness + gateway + model + params + preferred computers), with who uses each profile, the default profile and each gateway's monthly budget. "
      + "One agent runs with several profiles (picked by the agent, a mission, a task or a single run) instead of clone agents. history_of: the change log of one gateway or profile.",
    inputSchema: {
      history_of: z.string().optional().describe("A gateway or profile id: its change log (who, when, what changed)"),
    },
    outputSchema: { gateways: z.array(looseObject), profiles: z.array(looseObject), defaultProfile: z.string().optional(), warnings: z.array(z.string()), history: z.array(looseObject).optional() },
    annotations: { title: "List gateways and engine profiles", ...READ },
  }, async ({ history_of }) => {
    const r = await apiGet(deps, "/engines");
    if (!r.ok) return apiError(r, "Listing the engines");
    const e = r.data as Engines;
    const lines = [
      `${e.gateways.length} gateways, ${e.profiles.length} profiles${e.defaultProfile ? `, default profile ${e.defaultProfile}` : ""}.`,
      ...e.gateways.map(gatewayLine), ...e.profiles.map((p) => profileLine(p, e.defaultProfile)),
      ...(e.warnings.length ? [`Warnings: ${e.warnings.join("; ")}`] : []),
    ];
    let history: unknown[] | undefined;
    if (history_of) {
      const h = await apiGet(deps, `/engines/history?id=${enc(history_of)}&limit=30`);
      if (h.ok) {
        history = (h.data as { changes: unknown[] }).changes;
        lines.push(`Changes of ${history_of}:`, ...(history as Array<{ version: number; action: string; at: string; by?: string; fields?: string[] }>).map((c) => `- v${c.version} ${c.action} ${c.at}${c.by ? ` by ${c.by}` : ""}${c.fields?.length ? ` (${c.fields.join(", ")})` : ""}`));
      }
    }
    return ok(lines.join("\n"), { ...e, ...(history ? { history } : {}) } as Record<string, unknown>);
  });

  tool("settings", "polpo_engine_gateway_save", {
    title: "Create or change a model gateway",
    description: "Create (create: true) or replace a settings gateway: { id, kind (provider-api, bedrock, vertex, vercel-ai-gateway, custom, chatgpt-subscription, cli-plan), "
      + "label?, provider? (provider-api), format? + base_url (custom: anthropic, openai-responses, openai-chat), auth_scheme?, credential_ref? { owner, service } (the key's "
      + "vault entry — never the key itself), bedrock? { region }, vertex? { region, projectId }, models? { main, available }, pricing?, budget? { monthlyUsd, levels: "
      + "[{ atPercent, action: alert | hold-new }] } (hold-new makes new runs wait; running runs are never stopped), rate_limits? }. Each save is a new version, logged. "
      + "When the key's vault entry is missing the result has setup_url / setup_id: give the person the link, then polpo_setup_wait.",
    inputSchema: {
      gateway: z.record(z.string(), z.unknown()).describe("The gateway (camelCase fields as in polpo_engines_list: id, kind, label, provider, format, baseUrl, authScheme, credentialRef, budget…)"),
      create: z.boolean().optional().describe("true: a new gateway (refused when the id exists); default: replace it"),
    },
    outputSchema: {
      gateway: looseObject, warnings: z.array(z.string()), change: looseObject.optional(),
      setup_url: z.string().optional(), setup_id: z.string().optional(), next_step: z.string().optional(),
    },
    annotations: { title: "Save a model gateway", ...UPDATE },
  }, async ({ gateway, create }) => {
    const id = typeof gateway.id === "string" ? gateway.id : "";
    if (!id) return fail("gateway.id is required (lowercase letters, digits, \".\", \"_\" or \"-\").");
    const r = create ? await apiSend(deps, "POST", "/engines/gateways", gateway) : await apiSend(deps, "PUT", `/engines/gateways/${enc(id)}`, gateway);
    if (!r.ok) return apiError(r, `Saving gateway ${id}`, r.status === 404 ? "It is not a settings gateway yet: pass create: true." : undefined);
    const d = r.data as { gateway: { id: string; version: number; credentialRef?: { owner: string; service: string } }; warnings: string[] };
    const ref = d.gateway.credentialRef;
    const missing = ref && d.warnings.some((w) => w.includes(`${ref.owner} / ${ref.service}`));
    const handoff = missing && ref ? setupHandoff(deps, { kind: "vault", item: ref.owner, field: ref.service }, `key of gateway ${id}`) : undefined;
    return ok([`Saved gateway ${d.gateway.id} (v${d.gateway.version}).`, ...d.warnings, ...(handoff ? [handoff.next_step] : [])].join("\n"), { ...d, ...(handoff ?? {}) } as Record<string, unknown>);
  });

  tool("settings", "polpo_engine_profile_save", {
    title: "Create or change an engine profile",
    description: "Create (create: true) or replace an engine profile: { id, label?, harness (polpo, claude-code, codex, opencode, cli), gateway? (a gateway id; harnesses need "
      + "one), model?, params? { effort, maxBudgetUsd, loopGuardSteps, permissionMode, providerOptions, args, cliAccount, cli, maxTurns }, computers? (preferred computers), "
      + "enabled? (the safety switch; absent on a replace keeps it — prefer polpo_engine_profile_enable to turn it) }. "
      + "Checked: the gateway exists and the engine can run on it (healthy). Each save is a new version, logged; runs keep the snapshot they ran with.",
    inputSchema: {
      profile: z.record(z.string(), z.unknown()).describe("The profile (id, harness, gateway, model, params, computers, label)"),
      create: z.boolean().optional().describe("true: a new profile (refused when the id exists); default: replace it"),
    },
    outputSchema: { profile: looseObject, warnings: z.array(z.string()), change: looseObject.optional() },
    annotations: { title: "Save an engine profile", ...UPDATE },
  }, async ({ profile, create }) => {
    const id = typeof profile.id === "string" ? profile.id : "";
    if (!id) return fail("profile.id is required.");
    const r = create ? await apiSend(deps, "POST", "/engines/profiles", profile) : await apiSend(deps, "PUT", `/engines/profiles/${enc(id)}`, profile);
    if (!r.ok) return apiError(r, `Saving profile ${id}`, r.status === 404 ? "It is not a settings profile yet: pass create: true." : undefined);
    const d = r.data as { profile: { id: string; version: number; enabled?: boolean }; warnings: string[] };
    return ok([`Saved profile ${d.profile.id} (v${d.profile.version}${d.profile.enabled === false ? ", disabled" : ""}).`, ...d.warnings].join("\n"), d as unknown as Record<string, unknown>);
  });

  tool("settings", "polpo_engine_profile_enable", {
    title: "Enable or disable an engine profile",
    description: "The safety switch of an engine profile, e.g. to stop all use of a model or gateway at once. enabled: false — new runs whose engine cascade names it "
      + "(instance default, agent, mission, mission agent, task or run) are paused with the reason «engine profile X disabled», never moved to another engine; runs "
      + "already going are NOT stopped. Disabling needs confirm: true: tell the person first who uses it (polpo_engines_list usage) and that their new runs will be paused. "
      + "enabled: true — the tasks paused for it resume. Logged with who and when. Derived profiles are always enabled (adopt them first).",
    inputSchema: {
      id: z.string().describe("The profile id (polpo_engines_list)"),
      enabled: z.boolean().describe("true: enable (paused tasks resume); false: disable (new runs paused)"),
      confirm: z.boolean().optional().describe("Required (true) to disable: the person agreed"),
    },
    outputSchema: { profile: looseObject, enabled: z.boolean(), resumed: z.array(z.string()), usage: looseObject, warnings: z.array(z.string()), change: looseObject.optional() },
    annotations: { title: "Enable or disable an engine profile", ...UPDATE },
  }, async ({ id, enabled, confirm }) => {
    if (!enabled && confirm !== true) return fail(`Disabling profile ${id} pauses the new runs of everyone using it: ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "POST", `/engines/profiles/${enc(id)}/${enabled ? "enable" : "disable"}`);
    if (!r.ok) return apiError(r, `${enabled ? "Enabling" : "Disabling"} profile ${id}`, r.status === 409 ? "A derived profile is always enabled: adopt it first (polpo_engine_profile_save create: true)." : undefined);
    const d = r.data as { enabled: boolean; resumed: string[]; change?: unknown; usage: { agents: string[]; tasks: unknown[] }; warnings: string[] };
    const head = !d.change
      ? `Profile ${id} was already ${enabled ? "enabled" : "disabled"}.`
      : enabled
        ? `Enabled profile ${id}${d.resumed.length ? `: ${d.resumed.length} paused task${d.resumed.length === 1 ? "" : "s"} resumed` : ""}.`
        : `Disabled profile ${id}: new runs naming it are paused (running runs go on).`;
    return ok([head, ...d.warnings].join("\n"), d as unknown as Record<string, unknown>);
  });

  tool("settings", "polpo_engine_delete", {
    title: "Delete a gateway or an engine profile",
    description: "Delete a settings gateway or profile (derived ones are read-only). Refused when in use (profiles naming the gateway; agents, open missions or tasks, the default naming the profile) unless force: true.",
    inputSchema: {
      kind: z.enum(["gateway", "profile"]).describe("What to delete"),
      id: z.string().describe("Its id (polpo_engines_list)"),
      force: z.boolean().optional().describe("Delete even when in use (its users' runs fail until they get another profile)"),
      confirm: confirmParam("the gateway or profile"),
    },
    outputSchema: { change: looseObject.optional(), warnings: z.array(z.string()) },
    annotations: { title: "Delete a gateway or profile", ...DESTRUCTIVE },
  }, async ({ kind, id, force, confirm }) => {
    if (confirm !== true) return fail(`Deleting ${kind} ${id} needs confirm: true (ask the person first).`);
    const r = await apiSend(deps, "DELETE", `/engines/${kind === "gateway" ? "gateways" : "profiles"}/${enc(id)}${force ? "?force=true" : ""}`);
    if (!r.ok) return apiError(r, `Deleting ${kind} ${id}`, r.status === 409 ? "It is in use or read-only: see polpo_engines_list (usage), change its users first, or pass force: true." : undefined);
    const d = r.data as { warnings: string[] };
    return ok([`Deleted ${kind} ${id}.`, ...d.warnings].join("\n"), d as unknown as Record<string, unknown>);
  });

  tool("settings", "polpo_engine_assign", {
    title: "Pick the engine profile of an agent, a mission or the instance",
    description: "Set (or clear with null) the engine profile at one level of the cascade: an agent (agent: its engine becomes the profile's; identity, skills, vault, computers "
      + "stay its own), a mission (mission_id: the default of its runs), one agent within a mission (mission_id + mission_agent), or the instance default (default: true; agents "
      + "with no engine and no model of their own). The value is a profile id or { profile?, model?, params? } (same profile, other effort…). A level naming a profile resets "
      + "the levels above. A task's profile: polpo_task_update { profile }.",
    inputSchema: {
      profile: selection.nullable().describe("A profile id, a selection object, or null to clear"),
      agent: z.string().optional().describe("An agent name"),
      mission_id: z.string().optional().describe("A mission id"),
      mission_agent: z.string().optional().describe("With mission_id: the agent within the mission"),
      default: z.boolean().optional().describe("true: the instance default profile (profile must be an id or null)"),
    },
    outputSchema: { level: z.enum(["agent", "mission", "mission-agent", "instance"]), target: z.string().optional(), profile: z.unknown() },
    annotations: { title: "Assign an engine profile", ...UPDATE },
  }, async ({ profile, agent, mission_id, mission_agent, default: isDefault }) => {
    const targets = [agent ? 1 : 0, mission_id ? 1 : 0, isDefault ? 1 : 0].reduce((a, b) => a + b, 0);
    if (targets !== 1) return fail("Give exactly one target: agent, mission_id (optionally with mission_agent) or default: true.");
    if (isDefault) {
      if (profile !== null && typeof profile !== "string") return fail("The instance default is a profile id (or null).");
      const r = await apiSend(deps, "PUT", "/engines/default", { profile });
      return r.ok ? ok(profile ? `Default profile: ${profile}.` : "Default profile cleared.", { level: "instance", profile }) : apiError(r, "Setting the default profile");
    }
    if (agent) {
      const r = await apiSend(deps, "PATCH", `/agents/${enc(agent)}`, { engineProfile: profile });
      return r.ok ? ok(profile ? `Agent ${agent} now runs on profile ${typeof profile === "string" ? profile : JSON.stringify(profile)}.` : `Agent ${agent} runs on its own engine again.`, { level: "agent", target: agent, profile }) : apiError(r, `Setting agent ${agent}'s profile`);
    }
    const body = mission_agent ? { agentEngineProfiles: { [mission_agent]: profile } } : { engineProfile: profile };
    const r = await apiSend(deps, "PUT", `/engines/missions/${enc(mission_id!)}`, body);
    if (!r.ok) return apiError(r, `Setting mission ${mission_id}'s profile`);
    return ok(`Mission ${mission_id}${mission_agent ? ` (${mission_agent})` : ""}: ${profile === null ? "profile cleared" : `profile ${typeof profile === "string" ? profile : JSON.stringify(profile)}`}.`, { level: mission_agent ? "mission-agent" : "mission", target: mission_agent ? `${mission_id}/${mission_agent}` : mission_id, profile });
  });

  tool("settings", "polpo_engine_resolve", {
    title: "Which engine would a run use",
    description: "Preview the engine a run of the agent would use (with a mission's and a task's selections and an optional run-level one): harness, gateway, model, params, "
      + "preferred computers, what each level chose, warnings, or why it cannot run. Nothing changes.",
    inputSchema: {
      agent: z.string().describe("The agent's name"),
      mission_id: z.string().optional().describe("A mission: its engine selections apply"),
      task_id: z.string().optional().describe("A task: its engine override applies"),
      run: selection.optional().describe("A run-level selection (e.g. a profile id to try)"),
    },
    outputSchema: { resolved: looseObject, snapshot: looseObject.optional(), profileDriven: z.boolean(), problem: z.string().optional(), computers: z.array(z.string()).optional() },
    annotations: { title: "Preview a run's engine", ...READ },
  }, async ({ agent, mission_id, task_id, run }) => {
    const r = await apiSend(deps, "POST", "/engines/resolve", { agent, ...(mission_id ? { missionId: mission_id } : {}), ...(task_id ? { taskId: task_id } : {}), ...(run !== undefined ? { run } : {}) });
    if (!r.ok) return apiError(r, "Resolving the engine");
    const d = r.data as { resolved: { harness: string; profile?: string; gateway?: string; model?: string; params: Record<string, unknown>; trace: Array<{ level: string; profile?: string; fields: string[] }>; warnings: string[] }; profileDriven: boolean; problem?: string; computers?: string[] };
    const x = d.resolved;
    return ok([
      `${agent}: ${HARNESS_TEXT[x.harness] ?? x.harness}${x.profile ? ` (profile ${x.profile})` : x.trace.some((t) => t.profile) ? " (custom engine, no profile: a later level changed harness, gateway or model)" : ""}${x.gateway ? ` via ${x.gateway}` : ""}${x.model ? ` · ${x.model}` : ""}${Object.keys(x.params).length ? ` · ${JSON.stringify(x.params)}` : ""}`,
      d.profileDriven ? "The run uses this resolved engine." : "No profile in the cascade: the agent's own engine configuration runs as before.",
      ...x.trace.map((t) => `- ${t.level}: ${t.profile ? `profile ${t.profile}` : t.fields.join(", ")}`),
      ...(d.computers?.length ? [`Preferred computers: ${d.computers.join(", ")}`] : []),
      ...x.warnings.map((w) => `Warning: ${w}`),
      ...(d.problem ? [`${/profile "[^"]+" is disabled/.test(d.problem) ? "DISABLED" : "UNHEALTHY"}: ${d.problem}`] : []),
    ].join("\n"), d as unknown as Record<string, unknown>);
  });

  tool("settings", "polpo_engine_migrate", {
    title: "Run an engine migration",
    description: "what: \"secrets\" copies this server's env provider keys into the vault section $gateways and its OAuth sign-ins into $oauth (only Polpo reads them; idempotent, "
      + "the env file and sign-ins stay as a fallback). what: \"clones\" turns clone agents (default nina-ds, nina-ink → nina; kimi-k3, kimi-k3pro, kimi-sol → kimi; claudio-max → "
      + "claudio) into profiles of their base agent: profile from the clone's engine, open tasks and open missions' tasks moved to the base agent with that profile, the clone kept "
      + "and disabled. dry_run defaults to true: show the plan to the person before running it for real.",
    inputSchema: {
      what: z.enum(["secrets", "clones"]).describe("secrets: env / OAuth into the vault; clones: clone agents into profiles"),
      dry_run: z.boolean().optional().describe("Default true: report only"),
      clones: z.record(z.string(), z.string()).optional().describe("clones: clone → base agent (default: the map above)"),
    },
    outputSchema: { dryRun: z.boolean(), items: z.array(looseObject).optional(), moved: z.number().optional(), steps: z.array(looseObject).optional() },
    annotations: { title: "Run an engine migration", ...UPDATE },
  }, async ({ what, dry_run, clones }) => {
    const dryRun = dry_run !== false;
    const r = await apiSend(deps, "POST", `/engines/migrations/${what}`, { dryRun, ...(clones ? { clones } : {}) });
    if (!r.ok) return apiError(r, `The ${what} migration`);
    if (what === "secrets") {
      const d = r.data as { items: Array<{ kind: string; id: string; envVar?: string; profiles?: number; target: { owner: string; service: string }; status: string }>; moved: number };
      return ok([
        `${dryRun ? "Dry run — " : ""}${d.items.length} secrets checked${dryRun ? "" : `, ${d.moved} moved`}.`,
        ...d.items.map((i) => `- ${i.kind} ${i.id}${i.envVar ? ` (${i.envVar})` : ""}${i.profiles ? ` (${i.profiles} sign-ins)` : ""} → ${i.target.owner}/${i.target.service}: ${i.status}`),
      ].join("\n"), d as unknown as Record<string, unknown>);
    }
    const d = r.data as { steps: Array<{ clone: string; base: string; status: string; reason?: string; tasks: unknown[]; missions: unknown[]; gateways: string[]; warnings: string[]; definition?: { harness: string; gateway?: string; model?: string } }> };
    return ok([
      dryRun ? "Dry run — the plan (nothing changed):" : "Clone migration:",
      ...d.steps.map((s) => `- ${s.clone} → ${s.base}: ${s.status}${s.reason ? ` (${s.reason})` : ""}${s.definition ? ` · profile ${s.clone}: ${HARNESS_TEXT[s.definition.harness] ?? s.definition.harness}${s.definition.gateway ? ` via ${s.definition.gateway}` : ""}${s.definition.model ? ` · ${s.definition.model}` : ""}` : ""}${s.tasks.length ? ` · ${s.tasks.length} open tasks` : ""}${s.missions.length ? ` · ${s.missions.length} missions` : ""}${s.gateways.length ? ` · adopts gateways ${s.gateways.join(", ")}` : ""}${s.warnings.length ? ` · ${s.warnings.join("; ")}` : ""}`),
    ].join("\n"), d as unknown as Record<string, unknown>);
  });
}
