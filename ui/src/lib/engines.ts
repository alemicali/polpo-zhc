/**
 * Gateways and engine profiles in the dashboard (docs/engine-profiles.md): labels, one-line
 * summaries, the Settings → Engines forms (strings in the inputs ↔ the API's shapes), where a task,
 * an agent or a mission picks a profile, and the selection trace of a run. Pure helpers: the
 * components (config/engines-section.tsx, shared/profile-badge.tsx, missions/mission-engine.tsx,
 * agents/agent-engine-card.tsx, tasks/task-engine.tsx) and their tests share them.
 */
import type {
  EngineEffort, EngineHarness, EngineProfile, EngineSelection, GatewayBudgetLevel, GatewayView, ModelGateway, ModelGatewayKind, ProfileView,
} from "@polpo-ai/react";

export const HARNESS_LABELS: Record<EngineHarness, string> = {
  polpo: "Polpo", "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode", cli: "CLI",
};
export const ENGINE_HARNESSES = Object.keys(HARNESS_LABELS) as EngineHarness[];

export const GATEWAY_KIND_LABELS: Record<ModelGatewayKind, string> = {
  "provider-api": "Provider API",
  bedrock: "Amazon Bedrock",
  vertex: "Google Vertex AI",
  "vercel-ai-gateway": "Vercel AI Gateway",
  custom: "Custom endpoint",
  "chatgpt-subscription": "ChatGPT plan",
  "cli-plan": "CLI plan",
};
export const GATEWAY_KINDS = Object.keys(GATEWAY_KIND_LABELS) as ModelGatewayKind[];

export const ENGINE_EFFORTS: EngineEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export const TRACE_LEVEL_LABELS: Record<string, string> = {
  instance: "instance", agent: "agent", mission: "mission", "mission-agent": "mission (agent)", task: "task", run: "run",
};
/** The cascade, in order (later levels win). */
export const TRACE_LEVELS = ["instance", "agent", "mission", "mission-agent", "task", "run"] as const;

/** The profile id a selection names (a string, or { profile }); undefined for none or overrides only. */
export function selectionProfileId(sel: EngineSelection | null | undefined): string | undefined {
  if (!sel) return undefined;
  if (typeof sel === "string") return sel || undefined;
  return typeof sel.profile === "string" && sel.profile ? sel.profile : undefined;
}

/** The profile an agent is set to (agent.engineProfile), if any. */
export function agentProfileId(agent: { engineProfile?: unknown } | null | undefined): string | undefined {
  return selectionProfileId(agent?.engineProfile as EngineSelection | undefined);
}

/**
 * The profile to badge a task with: its latest run's (what ran), else the next run's, else the
 * task's own override (what will run). Loose shapes: a list row (slim) or the full task.
 */
export function taskProfileOf(task: {
  runs?: ReadonlyArray<{ profile?: string }>;
  lastRun?: { profile?: string } | unknown;
  /** The slim list row's engineOverride.profile. */
  engineProfile?: string;
  engineOverride?: { profile?: string; run?: { profile?: string } } | null;
} | null | undefined): { profile: string; source: "run" | "next-run" | "task" } | undefined {
  if (!task) return undefined;
  const run = task.runs?.at(-1)?.profile ?? (task.lastRun as { profile?: unknown } | undefined)?.profile;
  if (typeof run === "string" && run) return { profile: run, source: "run" };
  const next = task.engineOverride?.run?.profile;
  if (next) return { profile: next, source: "next-run" };
  const own = task.engineOverride?.profile ?? task.engineProfile;
  return own ? { profile: own, source: "task" } : undefined;
}

/** "Codex · chatgpt-nina · gpt-6.2-sol · high" (the parts a profile sets). */
export function profileSummary(p: Pick<EngineProfile, "harness" | "gateway" | "model" | "params">, gateways?: ReadonlyArray<Pick<GatewayView, "id" | "label">>): string {
  const gw = p.gateway ? gateways?.find((g) => g.id === p.gateway)?.label ?? p.gateway : undefined;
  return [HARNESS_LABELS[p.harness] ?? p.harness, gw, p.model, p.params?.effort].filter(Boolean).join(" · ");
}

/** Where a gateway's requests go, in a few words (provider, endpoint, region, CLI). */
export function gatewayTarget(g: Pick<ModelGateway, "kind" | "provider" | "baseUrl" | "bedrock" | "vertex" | "cli" | "format">): string {
  switch (g.kind) {
    case "provider-api": return g.provider ?? "";
    case "custom": return [g.format, g.baseUrl].filter(Boolean).join(" · ");
    case "bedrock": return g.bedrock?.region ?? "";
    case "vertex": return [g.vertex?.projectId, g.vertex?.region].filter(Boolean).join(" · ");
    case "cli-plan": return g.cli ? `${g.cli.cli}${g.cli.owner ? ` · ${g.cli.owner}` : ""}` : "";
    default: return g.provider ?? g.baseUrl ?? "";
  }
}

/** The vault entry of an owner (an agent's Credentials tab): where a missing key is added. */
export function vaultEntryLink(owner: string, service: string): string | undefined {
  // application sections ($gateways, $oauth, $providers) are not an agent's tab
  if (!owner || owner.startsWith("$")) return undefined;
  return `/agents/${encodeURIComponent(owner)}?tab=credentials&service=${encodeURIComponent(service)}`;
}

/** The server refused a delete because the object is used (409 IN_USE): ask to force it. */
export function isInUseError(e: unknown): boolean {
  const err = e as { status?: unknown; code?: unknown } | null;
  return !!err && (err.status === 409 || err.code === "IN_USE");
}

/** Usage in a line: "2 agents · 1 mission · 3 open tasks". */
export function usageText(u: ProfileView["usage"] | undefined): string {
  if (!u) return "";
  const n = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
  const parts = [u.agents.length ? n(u.agents.length, "agent") : "", u.missions.length ? n(u.missions.length, "mission") : "", u.tasks.length ? n(u.tasks.length, "open task") : ""].filter(Boolean);
  return parts.length ? parts.join(" · ") : "not used";
}

// ── Profile form ──

export interface ProfileForm {
  id: string;
  label: string;
  harness: EngineHarness;
  gateway: string;
  model: string;
  effort: string;
  maxBudgetUsd: string;
  loopGuardSteps: string;
  permissionMode: string;
  computers: string[];
}

export function profileFormFrom(p?: Partial<EngineProfile>): ProfileForm {
  return {
    id: p?.id ?? "",
    label: p?.label ?? "",
    harness: p?.harness ?? "polpo",
    gateway: p?.gateway ?? "",
    model: p?.model ?? "",
    effort: p?.params?.effort ?? "",
    maxBudgetUsd: p?.params?.maxBudgetUsd !== undefined ? String(p.params.maxBudgetUsd) : "",
    loopGuardSteps: p?.params?.loopGuardSteps !== undefined ? String(p.params.loopGuardSteps) : "",
    permissionMode: p?.params?.permissionMode ?? "",
    computers: p?.computers ?? [],
  };
}

const ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;

const positive = (raw: string, field: string, int = false): { value?: number; error?: string } => {
  const s = raw.trim();
  if (!s) return {};
  const v = Number(s.replace(",", "."));
  if (!Number.isFinite(v) || v <= 0 || (int && !Number.isInteger(v))) return { error: `${field} is a positive ${int ? "whole number" : "number"}` };
  return { value: v };
};

/** The profile to save (the params the form sets; the rest of an existing profile's params kept). */
export function profileFromForm(form: ProfileForm, existing?: Partial<EngineProfile>): { profile?: EngineProfile; error?: string } {
  const id = form.id.trim();
  if (!ID_RE.test(id)) return { error: "The id is letters, digits, dots, dashes or underscores" };
  if (form.harness !== "polpo" && !form.gateway) return { error: `${HARNESS_LABELS[form.harness]} needs a gateway` };
  const budget = positive(form.maxBudgetUsd, "The budget per run");
  const steps = positive(form.loopGuardSteps, "The loop guard", true);
  const error = budget.error ?? steps.error;
  if (error) return { error };
  const params: Record<string, unknown> = { ...(existing?.params ?? {}) };
  for (const k of ["effort", "maxBudgetUsd", "loopGuardSteps", "permissionMode"]) delete params[k];
  if (form.effort) params.effort = form.effort;
  if (budget.value !== undefined) params.maxBudgetUsd = budget.value;
  if (steps.value !== undefined) params.loopGuardSteps = steps.value;
  if (form.permissionMode.trim()) params.permissionMode = form.permissionMode.trim();
  return {
    profile: {
      id,
      ...(form.label.trim() ? { label: form.label.trim() } : {}),
      ...(existing?.description ? { description: existing.description } : {}),
      harness: form.harness,
      ...(form.gateway ? { gateway: form.gateway } : {}),
      ...(form.model.trim() ? { model: form.model.trim() } : {}),
      ...(Object.keys(params).length ? { params } : {}),
      ...(form.computers.length ? { computers: form.computers } : {}),
    },
  };
}

/** A derived profile adopted into settings (same id, its definition; read-only fields dropped). */
export function adoptedProfile(p: ProfileView): EngineProfile {
  return {
    id: p.id, harness: p.harness,
    ...(p.label ? { label: p.label } : {}), ...(p.description ? { description: p.description } : {}),
    ...(p.gateway ? { gateway: p.gateway } : {}), ...(p.model ? { model: p.model } : {}),
    ...(p.params && Object.keys(p.params).length ? { params: p.params } : {}), ...(p.computers?.length ? { computers: p.computers } : {}),
  };
}

// ── Gateway form ──

export interface GatewayForm {
  id: string;
  label: string;
  kind: ModelGatewayKind;
  provider: string;
  format: string;
  baseUrl: string;
  authScheme: string;
  bedrockRegion: string;
  vertexRegion: string;
  vertexProjectId: string;
  credentialOwner: string;
  credentialService: string;
  mainModel: string;
  monthlyUsd: string;
  levels: Array<{ atPercent: string; action: GatewayBudgetLevel["action"] }>;
  maxConcurrentRuns: string;
  rpm: string;
}

export const DEFAULT_BUDGET_LEVELS: GatewayBudgetLevel[] = [{ atPercent: 80, action: "alert" }, { atPercent: 100, action: "hold-new" }];

export function gatewayFormFrom(g?: Partial<ModelGateway> & { credential?: { owner: string; service: string } }): GatewayForm {
  // a view carries the key's entry as credential (with its status) too
  const ref = g?.credentialRef ?? (g?.credential ? { owner: g.credential.owner, service: g.credential.service } : undefined);
  return {
    id: g?.id ?? "",
    label: g?.label ?? "",
    kind: g?.kind ?? "provider-api",
    provider: g?.provider ?? "",
    format: g?.format ?? "openai-chat",
    baseUrl: g?.baseUrl ?? "",
    authScheme: g?.authScheme ?? "",
    bedrockRegion: g?.bedrock?.region ?? "",
    vertexRegion: g?.vertex?.region ?? "",
    vertexProjectId: g?.vertex?.projectId ?? "",
    credentialOwner: ref?.owner ?? "",
    credentialService: ref?.service ?? "",
    mainModel: g?.models?.main ?? "",
    monthlyUsd: g?.budget ? String(g.budget.monthlyUsd) : "",
    levels: (g?.budget?.levels ?? DEFAULT_BUDGET_LEVELS).map((l) => ({ atPercent: String(l.atPercent), action: l.action })),
    maxConcurrentRuns: g?.rateLimits?.maxConcurrentRuns !== undefined ? String(g.rateLimits.maxConcurrentRuns) : "",
    rpm: g?.rateLimits?.rpm !== undefined ? String(g.rateLimits.rpm) : "",
  };
}

/** Fields the form edits: everything else of an existing gateway (pricing, headers, models' aliases…) is kept. */
const FORM_FIELDS = ["label", "provider", "format", "baseUrl", "authScheme", "bedrock", "vertex", "credentialRef", "budget", "rateLimits"] as const;
const READ_ONLY_FIELDS = ["source", "version", "updatedAt", "updatedBy", "origin", "editable", "profiles", "credential", "budgetStatus", "readOnly"] as const;

/** The gateway to save: the credential is a vault reference (owner + service), never a key. */
export function gatewayFromForm(form: GatewayForm, existing?: Partial<ModelGateway>): { gateway?: Omit<ModelGateway, "source">; error?: string } {
  const id = form.id.trim();
  if (!ID_RE.test(id)) return { error: "The id is letters, digits, dots, dashes or underscores" };
  if (form.kind === "provider-api" && !form.provider.trim()) return { error: "A provider API gateway needs its provider (anthropic, openai…)" };
  if (form.kind === "custom" && !/^https?:\/\//.test(form.baseUrl.trim())) return { error: "A custom gateway needs its base URL (https://…)" };
  if (form.kind === "bedrock" && !form.bedrockRegion.trim()) return { error: "Bedrock needs its region" };
  if (form.kind === "vertex" && (!form.vertexRegion.trim() || !form.vertexProjectId.trim())) return { error: "Vertex needs its region and project id" };
  const owner = form.credentialOwner.trim();
  const service = form.credentialService.trim();
  if (!!owner !== !!service) return { error: "The key's vault entry needs both its owner and its service" };
  const monthly = positive(form.monthlyUsd, "The monthly budget");
  const runs = positive(form.maxConcurrentRuns, "Concurrent runs", true);
  const rpm = positive(form.rpm, "Requests per minute", true);
  const error = monthly.error ?? runs.error ?? rpm.error;
  if (error) return { error };
  const levels: GatewayBudgetLevel[] = [];
  for (const l of form.levels) {
    const at = Number(l.atPercent);
    if (!l.atPercent.trim()) continue;
    if (!Number.isFinite(at) || at <= 0 || at > 1000) return { error: "A budget level is a percentage above 0" };
    levels.push({ atPercent: at, action: l.action });
  }

  const base: Record<string, unknown> = { ...(existing ?? {}) };
  for (const k of [...FORM_FIELDS, ...READ_ONLY_FIELDS]) delete base[k];
  const models = { ...(existing?.models ?? {}) };
  delete models.main;
  if (form.mainModel.trim()) models.main = form.mainModel.trim();
  delete base.models;

  const gateway = {
    ...base,
    id,
    kind: form.kind,
    ...(form.label.trim() ? { label: form.label.trim() } : {}),
    ...(form.kind === "provider-api" && form.provider.trim() ? { provider: form.provider.trim() } : {}),
    ...(form.kind === "custom" ? {
      format: form.format as NonNullable<ModelGateway["format"]>,
      baseUrl: form.baseUrl.trim(),
      ...(form.authScheme.trim() ? { authScheme: form.authScheme.trim() } : {}),
    } : {}),
    ...(form.kind === "bedrock" ? { bedrock: { region: form.bedrockRegion.trim() } } : {}),
    ...(form.kind === "vertex" ? { vertex: { region: form.vertexRegion.trim(), projectId: form.vertexProjectId.trim() } } : {}),
    ...(owner ? { credentialRef: { owner, service } } : {}),
    ...(Object.keys(models).length ? { models } : {}),
    ...(monthly.value !== undefined ? { budget: { monthlyUsd: monthly.value, levels: levels.length ? levels : DEFAULT_BUDGET_LEVELS } } : {}),
    ...(runs.value !== undefined || rpm.value !== undefined ? {
      rateLimits: { ...(runs.value !== undefined ? { maxConcurrentRuns: runs.value } : {}), ...(rpm.value !== undefined ? { rpm: rpm.value } : {}) },
    } : {}),
  } as Omit<ModelGateway, "source">;
  return { gateway };
}

// ── Missions ──

/** A mission document's engine selections (its `data` JSON): the mission's profile and each agent's. */
export function missionEngineSelections(data: string | undefined): { engineProfile?: string; agentEngineProfiles: Record<string, string> } {
  let doc: { engineProfile?: EngineSelection; agentEngineProfiles?: Record<string, EngineSelection> } = {};
  try { doc = data ? JSON.parse(data) : {}; } catch { doc = {}; }
  const agentEngineProfiles: Record<string, string> = {};
  for (const [agent, sel] of Object.entries(doc?.agentEngineProfiles ?? {})) {
    const id = selectionProfileId(sel);
    if (id) agentEngineProfiles[agent] = id;
  }
  const engineProfile = selectionProfileId(doc?.engineProfile);
  return { ...(engineProfile ? { engineProfile } : {}), agentEngineProfiles };
}

// ── Runs ──

/** A run's selection trace as rows, in cascade order: what each level chose ("profile nina-sol", "effort"). */
export function traceRows(trace: ReadonlyArray<{ level: string; profile?: string; fields: string[] }> | undefined): Array<{ level: string; label: string; choice: string }> {
  if (!trace?.length) return [];
  const order = (l: string) => { const i = (TRACE_LEVELS as readonly string[]).indexOf(l); return i < 0 ? TRACE_LEVELS.length : i; };
  return [...trace].sort((a, b) => order(a.level) - order(b.level)).map((s) => {
    const fields = s.fields.filter((f) => f !== "profile");
    const choice = [s.profile ? `profile ${s.profile}` : "", fields.join(", ")].filter(Boolean).join(" + ");
    return { level: s.level, label: TRACE_LEVEL_LABELS[s.level] ?? s.level, choice: choice || "—" };
  });
}

// ── Badges ──

/** What a profile badge's tooltip says (shared/profile-badge.tsx). */
export interface ProfileBadgeInfo {
  label?: string;
  harness?: string;
  gateway?: string;
  /** The gateway's label (else its id). */
  gatewayLabel?: string;
  model?: string;
}

/** The badge info of a profile from the engines view (its gateway's label when known). */
export function profileBadgeInfo(
  id: string | undefined,
  engines: { profiles: ReadonlyArray<{ id: string; label?: string; harness: string; gateway?: string; model?: string }>; gateways: ReadonlyArray<{ id: string; label?: string }> } | undefined,
): ProfileBadgeInfo | undefined {
  const p = id ? engines?.profiles.find((x) => x.id === id) : undefined;
  if (!p) return undefined;
  const gw = p.gateway ? engines?.gateways.find((g) => g.id === p.gateway) : undefined;
  return { ...(p.label ? { label: p.label } : {}), harness: p.harness, ...(p.gateway ? { gateway: p.gateway } : {}), ...(gw?.label ? { gatewayLabel: gw.label } : {}), ...(p.model ? { model: p.model } : {}) };
}
