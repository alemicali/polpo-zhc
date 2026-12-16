/**
 * Gateways and engine profiles in the dashboard (docs/engine-profiles.md): labels, one-line
 * summaries, the Settings → Engines forms (strings in the inputs ↔ the API's shapes), where a task,
 * an agent or a mission picks a profile, and the selection trace of a run. Pure helpers: the
 * components (config/engines-section.tsx, shared/profile-badge.tsx, missions/mission-engine.tsx,
 * agents/agent-engine-card.tsx, tasks/task-engine.tsx) and their tests share them.
 */
import { formatDistanceToNow } from "date-fns";
import { ENGINE_PARAMS_FOR, engineCompatibilityProblem } from "@polpo-ai/core/engine-profiles";
import { profileLogos, type ProfileLogos } from "@/lib/engine-logos";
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
  instance: "instance", agent: "agent", endpoint: "endpoint", mission: "mission", "mission-agent": "mission (agent)", task: "task", run: "run",
};
/** The cascade, in order (later levels win). */
export const TRACE_LEVELS = ["instance", "agent", "endpoint", "mission", "mission-agent", "task", "run"] as const;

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
/** Who names a profile, one line each ("Agent nina", "Mission Launch", "Task Fix the header", "The instance default"). */
export function profileUsers(u: ProfileView["usage"] | undefined): string[] {
  if (!u) return [];
  return [
    ...(u.default ? ["The instance default (agents with no engine of their own)"] : []),
    ...u.agents.map((a) => `Agent ${a}`),
    ...u.missions.map((m) => `Mission ${m.name}`),
    ...u.tasks.map((t) => `Task ${t.title}`),
  ];
}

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
  /** OpenCode: the model's providerOptions, as JSON text (an object). */
  providerOptions: string;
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
    providerOptions: p?.params?.providerOptions && Object.keys(p.params.providerOptions).length ? JSON.stringify(p.params.providerOptions, null, 2) : "",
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
  const options = providerOptionsFrom(form.providerOptions ?? "");
  const error = budget.error ?? steps.error ?? options.error;
  if (error) return { error };
  const params: Record<string, unknown> = { ...(existing?.params ?? {}) };
  for (const k of ["effort", "maxBudgetUsd", "loopGuardSteps", "permissionMode", "providerOptions"]) delete params[k];
  if (form.effort) params.effort = form.effort;
  if (budget.value !== undefined) params.maxBudgetUsd = budget.value;
  if (steps.value !== undefined) params.loopGuardSteps = steps.value;
  if (form.permissionMode.trim()) params.permissionMode = form.permissionMode.trim();
  if (options.value) params.providerOptions = options.value;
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

/** providerOptions typed as JSON: an object, or nothing. */
export function providerOptionsFrom(raw: string): { value?: Record<string, unknown>; error?: string } {
  const s = raw.trim();
  if (!s) return {};
  const invalid = { error: "Provider options are a JSON object, e.g. { \"temperature\": 0.4 }" };
  let v: unknown;
  try { v = JSON.parse(s); } catch { return invalid; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return invalid;
  return Object.keys(v).length ? { value: v as Record<string, unknown> } : {};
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
  /** Its marks (harness, gateway, model maker) and the sentence that reads them. */
  logos?: ProfileLogos;
}

type BadgeGateway = { id: string; label?: string; kind?: string; provider?: string; baseUrl?: string; cli?: { cli?: string } | null };

/** The badge info of a profile from the engines view (its gateway's label and marks when known). */
export function profileBadgeInfo(
  id: string | undefined,
  engines: { profiles: ReadonlyArray<{ id: string; label?: string; harness: string; gateway?: string; model?: string }>; gateways: ReadonlyArray<BadgeGateway> } | null | undefined,
): ProfileBadgeInfo | undefined {
  const p = id ? engines?.profiles.find((x) => x.id === id) : undefined;
  if (!p) return undefined;
  const gw = p.gateway ? engines?.gateways.find((g) => g.id === p.gateway) : undefined;
  const logos = profileLogos(p, gw?.kind ? { ...gw, kind: gw.kind } : undefined);
  return { ...(p.label ? { label: p.label } : {}), harness: p.harness, ...(p.gateway ? { gateway: p.gateway } : {}), ...(gw?.label ? { gatewayLabel: gw.label } : {}), ...(p.model ? { model: p.model } : {}), logos };
}

// ── Composition (Settings → Engines: harness → gateway → model → params) ──

/** What each harness runs on, in a line (the composer's step 1). */
export const HARNESS_HINTS: Record<EngineHarness, string> = {
  polpo: "Polpo's own engine: any provider; a gateway is optional.",
  "claude-code": "Anthropic's API, Bedrock, Vertex AI, the AI Gateway or an Anthropic-format endpoint.",
  codex: "OpenAI's API, the AI Gateway, an OpenAI Responses endpoint, or a ChatGPT plan.",
  opencode: "A provider key, a Bedrock key, the AI Gateway or any custom endpoint.",
  cli: "The official Claude or Codex CLI on a person's plan.",
};

/** When a rate-limited task runs again, in words: "in 4 minutes", or "now" once due. */
export function retryInText(retryAt: string, now: number = Date.now()): string {
  const at = new Date(retryAt);
  return at.getTime() > now ? formatDistanceToNow(at, { addSuffix: true }) : "now";
}

export type ComposerParam ="effort" | "maxBudgetUsd" | "loopGuardSteps" | "permissionMode" | "providerOptions";

/** Whether an engine takes a param (the server drops the others with a warning). */
export function harnessTakes(harness: EngineHarness, param: ComposerParam): boolean {
  return (ENGINE_PARAMS_FOR[harness] as readonly string[] | undefined)?.includes(param) ?? true;
}

/**
 * Why this harness cannot run through this gateway with this model (null: it can). The server's
 * own rules (@polpo-ai/core engineCompatibilityProblem: the harness × gateway matrix and the
 * gateway's model catalog), so the composer says it before saving.
 */
export function compositionProblem(
  harness: EngineHarness,
  gateway: (Partial<ModelGateway> & Pick<ModelGateway, "id" | "kind">) | undefined,
  model?: string,
): string | null {
  const m = model?.trim() || undefined;
  return engineCompatibilityProblem(harness, gateway ? ({ source: "settings", ...gateway } as never) : undefined, m);
}

/** How a gateway bills: explicit (pricing.billing), else subscription for plans, metered otherwise. */
export function gatewayBilling(g: Pick<ModelGateway, "kind" | "pricing">): "metered" | "subscription" {
  return g.pricing?.billing ?? (g.kind === "cli-plan" || g.kind === "chatgpt-subscription" ? "subscription" : "metered");
}

/** The models a gateway offers (main and the Claude tiers first, then its catalog), without repeats. */
export function gatewayModelCatalog(g: Pick<ModelGateway, "models"> | undefined): string[] {
  const m = g?.models;
  if (!m) return [];
  return [...new Set([m.main, m.sonnet, m.opus, m.haiku, ...(m.available ?? [])].filter((x): x is string => !!x))];
}

/** A read-only gateway's origin in words (env, OAuth, a legacy custom provider); undefined for a settings gateway. */
export function derivedGatewayLabel(g: Pick<GatewayView, "source" | "origin" | "envVar">): string | undefined {
  if (g.source === "env") return g.envVar ? `derived · env ${g.envVar}` : "derived · env";
  if (g.source === "oauth") return "derived · OAuth sign-in";
  if (g.source === "custom-provider") return "legacy · custom provider";
  return g.origin === "derived" ? "derived" : undefined;
}

/** Budget levels in a line: "alert at 80% · hold new runs at 100%". */
export function budgetLevelsText(levels: ReadonlyArray<GatewayBudgetLevel> | undefined): string {
  return (levels ?? []).map((l) => `${l.action === "alert" ? "alert" : "hold new runs"} at ${l.atPercent}%`).join(" · ");
}

/** A suggested profile id from what was composed: "cf-workers-glm-5.3". */
export function suggestProfileId(harness: string, gateway: string | undefined, model: string | undefined): string {
  const tail = model?.split(/[/:]/).filter(Boolean).at(-1);
  return [gateway || harness, tail].filter(Boolean).join("-").toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|-+$/g, "").slice(0, 64);
}

/** A task waiting out a provider's rate limit (HTTP 429). */
export interface RateLimitWait { taskId: string; title: string; provider: string; retryAt: string; retries: number }

/** Tasks waiting out a rate limit, by the profile they run on (their run's, else the task's, else the default). */
export function rateLimitWaitsByProfile(tasks: ReadonlyArray<{
  id: string;
  title?: string;
  rateLimit?: { provider: string; retryAt: string; retries: number } | null;
  runs?: ReadonlyArray<{ profile?: string }>;
  lastRun?: unknown;
  engineProfile?: string;
  engineOverride?: { profile?: string; run?: { profile?: string } } | null;
}>, defaultProfile?: string): Map<string, RateLimitWait[]> {
  const out = new Map<string, RateLimitWait[]>();
  for (const t of tasks) {
    if (!t.rateLimit) continue;
    const profile = taskProfileOf(t)?.profile ?? defaultProfile;
    if (!profile) continue;
    const list = out.get(profile) ?? [];
    list.push({ taskId: t.id, title: t.title ?? t.id, provider: t.rateLimit.provider, retryAt: t.rateLimit.retryAt, retries: t.rateLimit.retries });
    out.set(profile, list);
  }
  return out;
}

// ── What a resolved engine comes from ──

/**
 * The profile a resolved engine runs (null: a custom engine — the agent's own, or levels that set
 * harness / gateway / model without naming a profile). The server leaves `resolved.profile` unset
 * then (an effort or a param changed on top keeps it); `overrides`: the levels below the profile's
 * that changed something on top of it, from the trace.
 */
export function effectiveProfile(resolved: {
  profile?: string;
  trace?: ReadonlyArray<{ level: string; profile?: string; fields: string[] }>;
} | null | undefined): { profile: string | null; overrides: string[] } {
  const profile = resolved?.profile;
  if (!profile) return { profile: null, overrides: [] };
  const trace = resolved?.trace ?? [];
  let at = -1;
  for (let i = trace.length - 1; i >= 0; i--) if (trace[i]!.profile === profile) { at = i; break; }
  if (at < 0) return { profile, overrides: [] };
  const overrides = trace.slice(at + 1).filter((s) => !s.profile && s.fields.length).map((s) => TRACE_LEVEL_LABELS[s.level] ?? s.level);
  return { profile, overrides: [...new Set(overrides)] };
}
