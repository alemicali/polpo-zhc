/**
 * Gateways and engine profiles as an editable configuration (docs/engine-profiles.md):
 *
 * - settings.gateways / settings.engineProfiles / settings.defaultEngineProfile in polpo.json, plus
 *   the gateways and profiles derived from today's configuration (projectLegacyConfig: harness
 *   settings, CLI accounts, custom providers, env / OAuth providers), shown read-only. A settings
 *   entry with a derived id shadows it ("adopted"); env / OAuth gateways cannot be shadowed.
 * - Mutable with a change log (who, what, when, before / after: FileEngineChangeStore) and a
 *   version stamp on every object; each run keeps the full resolved snapshot (Task.runs[].engineSnapshot).
 * - Secrets never: a gateway's credential is a vault reference (inline keys are refused by the parser).
 * - Who uses what: a profile in use (agents, missions, open tasks, the default) or a gateway used
 *   by a profile is not deleted unless forced.
 * - The safety switch: a settings profile can be disabled (enabled: false). New runs whose cascade
 *   names it are paused (never rerouted); runs going on are not stopped. Enabling it again resumes
 *   the tasks paused for it. Both are logged (action "disable" / "enable") and announced
 *   (engine:changed "disabled" / "enabled").
 */
import {
  deletionChange, engineProfileProblem, gatewayBudgetStatus, HarnessConfigError, isReservedVaultOwner, parseEngineProfile, parseEngineSelection, parseModelGateway,
  readEngineSelection, resolveRunEngine, stampChange,
  type AgentConfig, type EngineCatalog, type EngineConfigChange, type EngineProfile, type EngineSelection, type GatewayBudgetStatus, type Mission, type ModelGateway,
  type PolpoSettings, type RunEngineResolution, type Task, type VaultStore,
} from "@polpo-ai/core";
import type { FileEngineChangeStore } from "../stores/engine-change-store.js";

export class EngineConfigError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400, readonly code = "INVALID_ENGINE_CONFIG", readonly extra?: Record<string, unknown>) {
    super(message);
    this.name = "EngineConfigError";
  }
}

export interface EngineConfigDeps {
  settings: () => PolpoSettings | undefined;
  catalog: () => Promise<EngineCatalog>;
  /** Write one settings key (undefined removes it) and reload the configuration. */
  saveSettingsKey: (key: "gateways" | "engineProfiles" | "defaultEngineProfile", value: unknown) => Promise<void>;
  changes: FileEngineChangeStore;
  agents: () => Promise<AgentConfig[]>;
  missions: () => Promise<Mission[]>;
  tasks: () => Promise<Task[]>;
  vault: () => VaultStore | undefined;
  /** A gateway's monthly budget at this month's spend (the cost service). */
  budget?: (g: ModelGateway) => Promise<GatewayBudgetStatus | undefined>;
  emit?: (event: "engine:changed", payload: Record<string, unknown>) => void;
  /** A profile was enabled again: resume the tasks paused because it was disabled; their ids. */
  resumePausedFor?: (profileId: string) => Promise<string[]>;
  now?: () => Date;
}

export interface EngineUsage {
  agents: string[];
  missions: Array<{ id: string; name: string }>;
  /** Open tasks (not done / failed) whose override names it. */
  tasks: Array<{ id: string; title: string }>;
  default: boolean;
}

export interface GatewayView extends ModelGateway {
  origin: "settings" | "derived";
  editable: boolean;
  /** Profiles that use it. */
  profiles: string[];
  /** The credential's vault entry: present / missing; unchecked for application sections ("$…") and no vault. */
  credential?: { status: "present" | "missing" | "unchecked"; owner: string; service: string };
  budgetStatus?: GatewayBudgetStatus;
}

export interface ProfileView extends EngineProfile {
  origin: "settings" | "derived";
  editable: boolean;
  /** The safety switch (always set here; derived profiles are always enabled). */
  enabled: boolean;
  /** Why it is unhealthy: its engine cannot run (unknown gateway, incompatible gateway…). Not set for being disabled. */
  problem?: string;
  usage: EngineUsage;
  /** Tasks paused because it is disabled (they resume when it is enabled again). */
  pausedTasks: number;
}

/** What turning a profile's safety switch did. */
export interface ProfileSwitchResult {
  profile: EngineProfile;
  enabled: boolean;
  /** Absent when it already was in that state (nothing changed, nothing logged). */
  change?: EngineConfigChange;
  /** Enabled again: the tasks paused for it that were resumed. */
  resumed: string[];
  /** Disabled: who names it (their new runs are paused; running runs go on). */
  usage: EngineUsage;
  warnings: string[];
}

export interface EnginesView {
  gateways: GatewayView[];
  profiles: ProfileView[];
  defaultProfile?: string;
  warnings: string[];
}

const OPEN = new Set(["draft", "pending", "assigned", "in_progress", "review", "paused", "awaiting_approval"]);
const OPEN_MISSION = new Set(["draft", "scheduled", "active", "paused", "recurring"]);

function selectionNames(raw: unknown): { profile?: string; gateway?: string } {
  const s = readEngineSelection(raw);
  return { ...(s?.profile ? { profile: s.profile } : {}), ...(s?.gateway ? { gateway: s.gateway } : {}) };
}

function missionDoc(m: Mission): { engineProfile?: unknown; agentEngineProfiles?: Record<string, unknown> } {
  try { return JSON.parse(m.data) ?? {}; } catch { return {}; }
}

export class EngineConfigService {
  constructor(private readonly deps: EngineConfigDeps) {}

  private at(): string { return (this.deps.now?.() ?? new Date()).toISOString(); }

  private ownGateways(): ModelGateway[] {
    const raw = this.deps.settings()?.gateways;
    return Array.isArray(raw) ? raw.map((g) => structuredClone(g)) : [];
  }

  private ownProfiles(): EngineProfile[] {
    const raw = this.deps.settings()?.engineProfiles;
    return Array.isArray(raw) ? raw.map((p) => structuredClone(p)) : [];
  }

  /** Who uses each profile and gateway (agents, open missions, open tasks, the default); tasks paused per disabled profile. */
  async usage(): Promise<{ profiles: Record<string, EngineUsage>; gateways: Record<string, EngineUsage>; paused: Record<string, number> }> {
    const [agents, missions, tasks] = await Promise.all([
      this.deps.agents().catch(() => [] as AgentConfig[]),
      this.deps.missions().catch(() => [] as Mission[]),
      this.deps.tasks().catch(() => [] as Task[]),
    ]);
    const profiles: Record<string, EngineUsage> = {};
    const gateways: Record<string, EngineUsage> = {};
    const of = (map: Record<string, EngineUsage>, id: string): EngineUsage => (map[id] ??= { agents: [], missions: [], tasks: [], default: false });
    const note = (names: { profile?: string; gateway?: string }, add: (u: EngineUsage) => void) => {
      if (names.profile) add(of(profiles, names.profile));
      if (names.gateway) add(of(gateways, names.gateway));
    };
    for (const a of agents) note(selectionNames(a.engineProfile), (u) => { if (!u.agents.includes(a.name)) u.agents.push(a.name); });
    for (const m of missions) {
      if (m.status && !OPEN_MISSION.has(m.status)) continue;
      const doc = missionDoc(m);
      const all = [doc.engineProfile, ...Object.values(doc.agentEngineProfiles ?? {})];
      for (const v of all) note(selectionNames(v), (u) => { if (!u.missions.some((x) => x.id === m.id)) u.missions.push({ id: m.id, name: m.name }); });
    }
    for (const t of tasks) {
      if (!OPEN.has(t.status)) continue;
      for (const p of [t.engineOverride?.profile, t.engineOverride?.run?.profile]) {
        if (p) { const u = of(profiles, p); if (!u.tasks.some((x) => x.id === t.id)) u.tasks.push({ id: t.id, title: t.title }); }
      }
    }
    const d = this.deps.settings()?.defaultEngineProfile;
    if (d) of(profiles, d).default = true;
    const paused: Record<string, number> = {};
    for (const t of tasks) {
      const id = t.status === "paused" ? t.pause?.engineProfile?.id : undefined;
      if (id) paused[id] = (paused[id] ?? 0) + 1;
    }
    return { profiles, gateways, paused };
  }

  private async credentialOf(g: ModelGateway): Promise<GatewayView["credential"]> {
    if (!g.credentialRef) return undefined;
    const { owner, service } = g.credentialRef;
    const vault = this.deps.vault();
    if (!vault || isReservedVaultOwner(owner)) return { status: "unchecked", owner, service };
    try { return { status: (await vault.get(owner, service)) ? "present" : "missing", owner, service }; } catch { return { status: "unchecked", owner, service }; }
  }

  async list(): Promise<EnginesView> {
    const catalog = await this.deps.catalog();
    const usage = await this.usage();
    const gateways: GatewayView[] = [];
    for (const g of catalog.gateways) {
      const origin = catalog.origin.gateways[g.id] ?? "derived";
      const credential = await this.credentialOf(g);
      const budgetStatus = g.budget ? await this.deps.budget?.(g).catch(() => undefined) ?? gatewayBudgetStatus(g, 0) : undefined;
      gateways.push({
        ...g, origin, editable: origin === "settings",
        profiles: catalog.profiles.filter((p) => p.gateway === g.id).map((p) => p.id),
        ...(credential ? { credential } : {}), ...(budgetStatus ? { budgetStatus } : {}),
      });
    }
    const profiles: ProfileView[] = catalog.profiles.map((p) => {
      const origin = catalog.origin.profiles[p.id] ?? "derived";
      const problem = engineProfileProblem(catalog, p.id);
      return {
        ...p, origin, editable: origin === "settings", enabled: origin === "settings" ? p.enabled !== false : true, ...(problem ? { problem } : {}),
        usage: usage.profiles[p.id] ?? { agents: [], missions: [], tasks: [], default: false },
        pausedTasks: usage.paused[p.id] ?? 0,
      };
    });
    return { gateways, profiles, ...(catalog.defaultProfile ? { defaultProfile: catalog.defaultProfile } : {}), warnings: catalog.warnings };
  }

  async getGateway(id: string): Promise<GatewayView> {
    const g = (await this.list()).gateways.find((x) => x.id === id);
    if (!g) throw new EngineConfigError(`Gateway "${id}" not found`, 404, "NOT_FOUND");
    return g;
  }

  async getProfile(id: string): Promise<ProfileView> {
    const p = (await this.list()).profiles.find((x) => x.id === id);
    if (!p) throw new EngineConfigError(`Engine profile "${id}" not found`, 404, "NOT_FOUND");
    return p;
  }

  private emit(payload: Record<string, unknown>): void {
    try { this.deps.emit?.("engine:changed", payload); } catch { /* best effort */ }
  }

  // ── Gateways ─────────────────────────────────────────────────────────

  /** Create (create: true, refused when it exists) or replace a settings gateway. Returns it with the warnings. */
  async saveGateway(raw: unknown, o: { by?: string; create?: boolean; id?: string } = {}): Promise<{ gateway: ModelGateway; warnings: string[]; change: EngineConfigChange }> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new EngineConfigError("The gateway must be an object { id, kind, ... }");
    const input = { ...(raw as Record<string, unknown>) };
    if (o.id) {
      if (input.id !== undefined && input.id !== o.id) throw new EngineConfigError(`The gateway's id is "${o.id}" (the path); rename by creating a new one`);
      input.id = o.id;
    }
    delete input.version; delete input.updatedAt; delete input.updatedBy; delete input.readOnly;
    if (input.source === undefined) input.source = "settings";
    let parsed: ModelGateway;
    try { parsed = parseModelGateway(input, "gateway"); } catch (err) {
      throw new EngineConfigError(err instanceof HarnessConfigError ? err.message : String(err));
    }
    if (parsed.source !== "settings") throw new EngineConfigError(`gateway.source "${parsed.source}": only settings gateways are edited here (custom providers: Settings → Providers; env and OAuth: derived)`);
    const catalog = await this.deps.catalog();
    const derived = catalog.gateways.find((g) => g.id === parsed.id && catalog.origin.gateways[g.id] === "derived");
    if (derived && (derived.source === "env" || derived.source === "oauth")) {
      throw new EngineConfigError(`"${parsed.id}" is this server's ${derived.source === "env" ? "environment" : "OAuth sign-in"} gateway (read-only): choose another id`, 409, "READ_ONLY");
    }
    if (parsed.cloneOf && !catalog.gateways.some((g) => g.id === parsed.cloneOf)) throw new EngineConfigError(`gateway.cloneOf "${parsed.cloneOf}": unknown gateway`);
    const list = this.ownGateways();
    const before = list.find((g) => g.id === parsed.id);
    if (o.create && before) throw new EngineConfigError(`Gateway "${parsed.id}" already exists`, 409, "EXISTS");
    if (!o.create && !before && o.id) throw new EngineConfigError(`Gateway "${parsed.id}" not found in the settings${derived ? " (it is derived: create it to adopt it)" : ""}`, 404, "NOT_FOUND");
    const { next, change } = stampChange("gateway", before, parsed, { at: this.at(), ...(o.by ? { by: o.by } : {}) });
    const warnings: string[] = [];
    const cred = await this.credentialOf(next);
    if (cred?.status === "missing") warnings.push(`No vault entry ${cred.owner} / ${cred.service} yet: add the key in the vault (Vault → ${cred.owner} → ${cred.service}) before runs use this gateway`);
    if (derived && !before) warnings.push(`It adopts the derived gateway "${parsed.id}": profiles naming it now use this definition`);
    const out = before ? list.map((g) => (g.id === next.id ? next : g)) : [...list, next];
    await this.deps.saveSettingsKey("gateways", out);
    this.deps.changes.append(change);
    this.emit({ kind: "gateway", id: next.id, action: before ? "updated" : "created", version: next.version, ...(o.by ? { by: o.by } : {}) });
    return { gateway: next, warnings, change };
  }

  async deleteGateway(id: string, o: { by?: string; force?: boolean } = {}): Promise<{ change: EngineConfigChange; warnings: string[] }> {
    const list = this.ownGateways();
    const before = list.find((g) => g.id === id);
    if (!before) {
      const catalog = await this.deps.catalog();
      if (catalog.gateways.some((g) => g.id === id)) throw new EngineConfigError(`Gateway "${id}" is derived from the configuration (read-only): change its source (harness settings, custom provider, environment) instead`, 409, "READ_ONLY");
      throw new EngineConfigError(`Gateway "${id}" not found`, 404, "NOT_FOUND");
    }
    const users = this.ownProfiles().filter((p) => p.gateway === id).map((p) => p.id);
    const usage = (await this.usage()).gateways[id];
    const inUse = users.length || usage?.agents.length || usage?.missions.length;
    if (inUse && !o.force) {
      throw new EngineConfigError(`Gateway "${id}" is in use (${[users.length ? `profiles ${users.join(", ")}` : "", usage?.agents.length ? `agents ${usage.agents.join(", ")}` : "", usage?.missions.length ? `missions ${usage.missions.map((m) => m.name).join(", ")}` : ""].filter(Boolean).join("; ")}): change them first or pass force`, 409, "IN_USE", { profiles: users, usage });
    }
    const change = deletionChange("gateway", before, { at: this.at(), ...(o.by ? { by: o.by } : {}) });
    const next = list.filter((g) => g.id !== id);
    await this.deps.saveSettingsKey("gateways", next.length ? next : undefined);
    this.deps.changes.append(change);
    this.emit({ kind: "gateway", id, action: "deleted", ...(o.by ? { by: o.by } : {}) });
    return { change, warnings: inUse ? [`Profiles ${users.join(", ") || "(none)"} now name an unknown gateway: their runs fail until fixed`] : [] };
  }

  // ── Profiles ─────────────────────────────────────────────────────────

  async saveProfile(raw: unknown, o: { by?: string; create?: boolean; id?: string } = {}): Promise<{ profile: EngineProfile; warnings: string[]; change: EngineConfigChange }> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new EngineConfigError("The profile must be an object { id, harness, gateway?, model?, params?, computers? }");
    const input = { ...(raw as Record<string, unknown>) };
    if (o.id) {
      if (input.id !== undefined && input.id !== o.id) throw new EngineConfigError(`The profile's id is "${o.id}" (the path); rename by creating a new one`);
      input.id = o.id;
    }
    delete input.version; delete input.updatedAt; delete input.updatedBy;
    // views carry these (GET): not profile fields
    delete input.origin; delete input.editable; delete input.problem; delete input.usage; delete input.pausedTasks;
    const before0 = this.ownProfiles().find((p) => p.id === (o.id ?? input.id));
    // a replace that says nothing about the switch keeps it (editing a disabled profile never enables it)
    if (input.enabled === undefined && before0 && !o.create) input.enabled = before0.enabled !== false;
    let parsed: EngineProfile;
    try { parsed = parseEngineProfile(input, "profile"); } catch (err) {
      throw new EngineConfigError(err instanceof HarnessConfigError ? err.message : String(err));
    }
    const list = this.ownProfiles();
    const before = list.find((p) => p.id === parsed.id);
    const catalog = await this.deps.catalog();
    if (o.create && before) throw new EngineConfigError(`Engine profile "${parsed.id}" already exists`, 409, "EXISTS");
    const derived = catalog.profiles.some((p) => p.id === parsed.id && catalog.origin.profiles[p.id] === "derived");
    if (!o.create && !before && o.id) throw new EngineConfigError(`Engine profile "${parsed.id}" not found in the settings${derived ? " (it is derived: create it to adopt it)" : ""}`, 404, "NOT_FOUND");
    // the profile as it would be: its engine must be able to run (gateway known and compatible)
    const trial: EngineCatalog = { ...catalog, profiles: [parsed, ...catalog.profiles.filter((p) => p.id !== parsed.id)] };
    const problem = engineProfileProblem(trial, parsed.id);
    if (problem) throw new EngineConfigError(`Engine profile "${parsed.id}": ${problem}`);
    const warnings: string[] = [];
    const known = new Set(["host", ...(this.deps.settings()?.computers ?? []).map((c) => c.id)]);
    const unknownComputers = (parsed.computers ?? []).filter((c) => !known.has(c));
    if (unknownComputers.length) warnings.push(`computers ${unknownComputers.join(", ")} are not this instance's computers: ignored`);
    const enabled = catalog.harnesses?.enabled ?? [];
    if ((parsed.harness === "claude-code" || parsed.harness === "codex" || parsed.harness === "opencode") && !enabled.includes(parsed.harness)) {
      warnings.push(`${parsed.harness} is not enabled (Settings → Harnesses): runs on this profile fail until it is`);
    }
    if (derived && !before) warnings.push(`It adopts the derived profile "${parsed.id}"`);
    const { next, change } = stampChange("profile", before, parsed, { at: this.at(), ...(o.by ? { by: o.by } : {}) });
    const switched = !!before && (before.enabled !== false) !== (next.enabled !== false);
    if (switched && change.fields?.length === 1) change.action = next.enabled === false ? "disable" : "enable";
    if (!before && next.enabled === false) warnings.push(`It is created disabled: runs naming it are paused until it is enabled`);
    const out = before ? list.map((p) => (p.id === next.id ? next : p)) : [...list, next];
    await this.deps.saveSettingsKey("engineProfiles", out);
    this.deps.changes.append(change);
    this.emit({ kind: "profile", id: next.id, action: before ? "updated" : "created", version: next.version, ...(o.by ? { by: o.by } : {}) });
    if (switched) {
      const r = await this.afterSwitch(next, o.by);
      warnings.push(...r.warnings);
    }
    return { profile: next, warnings, change };
  }

  /**
   * The safety switch of a settings profile (derived ones are always enabled: 409 READ_ONLY).
   * Disabling it: new runs whose cascade names it are paused, running runs go on. Enabling it again
   * resumes the tasks paused for it. Logged (action "disable" / "enable", who and when) and announced.
   */
  async setProfileEnabled(id: string, enabled: boolean, o: { by?: string } = {}): Promise<ProfileSwitchResult> {
    const list = this.ownProfiles();
    const before = list.find((p) => p.id === id);
    if (!before) {
      const catalog = await this.deps.catalog();
      if (catalog.profiles.some((p) => p.id === id)) throw new EngineConfigError(`Engine profile "${id}" is derived from the configuration: it is always enabled (adopt it to get a settings copy you can disable)`, 409, "READ_ONLY");
      throw new EngineConfigError(`Engine profile "${id}" not found`, 404, "NOT_FOUND");
    }
    if ((before.enabled !== false) === enabled) {
      const usage = (await this.usage()).profiles[id] ?? { agents: [], missions: [], tasks: [], default: false };
      return { profile: before, enabled, resumed: [], usage, warnings: [`Engine profile "${id}" is already ${enabled ? "enabled" : "disabled"}`] };
    }
    const { enabled: _e, ...rest } = before;
    const after: EngineProfile = enabled ? rest : { ...rest, enabled: false };
    const { next, change } = stampChange("profile", before, after, { at: this.at(), ...(o.by ? { by: o.by } : {}) });
    change.action = enabled ? "enable" : "disable";
    await this.deps.saveSettingsKey("engineProfiles", list.map((p) => (p.id === id ? next : p)));
    this.deps.changes.append(change);
    const r = await this.afterSwitch(next, o.by);
    return { profile: next, enabled, change, ...r };
  }

  /** After the switch turned: announce it; enabled again, resume the tasks paused for it. */
  private async afterSwitch(p: EngineProfile, by: string | undefined): Promise<{ resumed: string[]; usage: EngineUsage; warnings: string[] }> {
    const enabled = p.enabled !== false;
    const usage = (await this.usage()).profiles[p.id] ?? { agents: [], missions: [], tasks: [], default: false };
    const warnings: string[] = [];
    let resumed: string[] = [];
    if (enabled) {
      try { resumed = (await this.deps.resumePausedFor?.(p.id)) ?? []; } catch (err) {
        warnings.push(`The tasks paused for it could not all be resumed: ${(err as Error).message}`);
      }
    } else {
      const users = [
        usage.agents.length ? `${usage.agents.length} agent${usage.agents.length === 1 ? "" : "s"}` : "",
        usage.missions.length ? `${usage.missions.length} mission${usage.missions.length === 1 ? "" : "s"}` : "",
        usage.tasks.length ? `${usage.tasks.length} open task${usage.tasks.length === 1 ? "" : "s"}` : "",
        usage.default ? "the instance default" : "",
      ].filter(Boolean);
      if (users.length) warnings.push(`Used by ${users.join(", ")}: their new runs are paused until it is enabled again (runs already going are not stopped)`);
    }
    this.emit({
      kind: "profile", id: p.id, action: enabled ? "enabled" : "disabled", version: p.version, ...(p.label ? { label: p.label } : {}),
      ...(enabled ? { resumed: resumed.length } : { inUse: { agents: usage.agents.length, tasks: usage.tasks.length } }),
      ...(by ? { by } : {}),
    });
    return { resumed, usage, warnings };
  }

  async deleteProfile(id: string, o: { by?: string; force?: boolean } = {}): Promise<{ change: EngineConfigChange; warnings: string[] }> {
    const list = this.ownProfiles();
    const before = list.find((p) => p.id === id);
    if (!before) {
      const catalog = await this.deps.catalog();
      if (catalog.profiles.some((p) => p.id === id)) throw new EngineConfigError(`Engine profile "${id}" is derived from the configuration (read-only)`, 409, "READ_ONLY");
      throw new EngineConfigError(`Engine profile "${id}" not found`, 404, "NOT_FOUND");
    }
    const usage = (await this.usage()).profiles[id];
    const inUse = !!usage && (usage.agents.length || usage.missions.length || usage.tasks.length || usage.default);
    if (inUse && !o.force) {
      throw new EngineConfigError(`Engine profile "${id}" is in use (${[
        usage!.agents.length ? `agents ${usage!.agents.join(", ")}` : "", usage!.missions.length ? `missions ${usage!.missions.map((m) => m.name).join(", ")}` : "",
        usage!.tasks.length ? `${usage!.tasks.length} open tasks` : "", usage!.default ? "the instance default" : "",
      ].filter(Boolean).join("; ")}): pick another profile there first or pass force`, 409, "IN_USE", { usage });
    }
    const change = deletionChange("profile", before, { at: this.at(), ...(o.by ? { by: o.by } : {}) });
    const next = list.filter((p) => p.id !== id);
    await this.deps.saveSettingsKey("engineProfiles", next.length ? next : undefined);
    if (usage?.default) await this.deps.saveSettingsKey("defaultEngineProfile", undefined);
    this.deps.changes.append(change);
    this.emit({ kind: "profile", id, action: "deleted", ...(o.by ? { by: o.by } : {}) });
    return { change, warnings: inUse ? ["Runs that named it fail until they get another profile"] : [] };
  }

  /** The instance level of the cascade (agents with no engine and no model of their own); null clears it. */
  async setDefaultProfile(id: string | null, o: { by?: string } = {}): Promise<{ defaultProfile?: string }> {
    if (id !== null) {
      const catalog = await this.deps.catalog();
      const problem = engineProfileProblem(catalog, id);
      if (problem) throw new EngineConfigError(`Engine profile "${id}": ${problem}`);
    }
    await this.deps.saveSettingsKey("defaultEngineProfile", id ?? undefined);
    this.emit({ kind: "default", ...(id ? { id } : {}), action: id ? "updated" : "deleted", ...(o.by ? { by: o.by } : {}) });
    return id ? { defaultProfile: id } : {};
  }

  history(q: { kind?: "gateway" | "profile"; id?: string; limit?: number }): EngineConfigChange[] {
    return this.deps.changes.list(q);
  }

  /** A gateway's budget status for every gateway with a budget. */
  async budgets(): Promise<GatewayBudgetStatus[]> {
    const catalog = await this.deps.catalog();
    const out: GatewayBudgetStatus[] = [];
    for (const g of catalog.gateways) {
      if (!g.budget) continue;
      const s = (await this.deps.budget?.(g).catch(() => undefined)) ?? gatewayBudgetStatus(g, 0);
      if (s) out.push(s);
    }
    return out;
  }

  /**
   * Which engine a run would use (a preview): the agent, optionally a mission and a task (their
   * selections), and an extra selection for the run. Nothing is changed.
   */
  async resolve(i: { agent: string; missionId?: string; taskId?: string; run?: unknown }): Promise<RunEngineResolution<AgentConfig> & { levels?: undefined }> {
    const agents = await this.deps.agents();
    const agent = agents.find((a) => a.name === i.agent);
    if (!agent) throw new EngineConfigError(`Agent "${i.agent}" not found`, 404, "NOT_FOUND");
    let mission: { engineProfile?: unknown; agentEngineProfiles?: unknown } | undefined;
    if (i.missionId) {
      const m = (await this.deps.missions()).find((x) => x.id === i.missionId || x.name === i.missionId);
      if (!m) throw new EngineConfigError(`Mission "${i.missionId}" not found`, 404, "NOT_FOUND");
      mission = missionDoc(m);
    }
    let task: Pick<Task, "engineOverride"> | undefined;
    if (i.taskId) {
      const t = (await this.deps.tasks()).find((x) => x.id === i.taskId);
      if (!t) throw new EngineConfigError(`Task "${i.taskId}" not found`, 404, "NOT_FOUND");
      task = { engineOverride: t.engineOverride };
    }
    let run: EngineSelection | undefined;
    try { run = parseEngineSelection(i.run, "run"); } catch (err) { throw new EngineConfigError((err as Error).message); }
    if (run) {
      const sel = { ...(run.profile ? { profile: run.profile } : {}), ...(run.model ? { model: run.model } : {}), ...(run.params?.effort ? { effort: run.params.effort } : {}) };
      task = { engineOverride: { ...(task?.engineOverride ?? {}), run: sel as never } };
    }
    const catalog = await this.deps.catalog();
    return resolveRunEngine({ catalog, agent, ...(mission ? { mission } : {}), ...(task ? { task } : {}), at: this.at() });
  }
}
