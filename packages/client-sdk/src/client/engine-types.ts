/**
 * Gateways and engine profiles (/api/v1/engines, docs/engine-profiles.md). Plain JSON shapes of
 * @polpo-ai/core's model-gateways.ts / engine-profiles.ts / engine-runtime.ts (this SDK has no dependencies).
 */

export type ModelGatewayKind = "provider-api" | "bedrock" | "vertex" | "vercel-ai-gateway" | "custom" | "chatgpt-subscription" | "cli-plan";
export type ModelGatewaySource = "settings" | "custom-provider" | "env" | "oauth";
export type EngineHarness = "polpo" | "claude-code" | "codex" | "opencode" | "cli";
export type EngineEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type EngineLevel = "instance" | "agent" | "endpoint" | "mission" | "mission-agent" | "task" | "run";

export interface EngineVaultRef { owner: string; service: string }
export interface GatewayBudgetLevel { atPercent: number; action: "alert" | "hold-new" }
export interface GatewayBudget { monthlyUsd: number; levels: GatewayBudgetLevel[] }

export interface ModelGateway {
  id: string;
  label?: string;
  description?: string;
  kind: ModelGatewayKind;
  source: ModelGatewaySource;
  provider?: string;
  preset?: string;
  format?: "anthropic" | "openai-responses" | "openai-chat" | "google";
  baseUrl?: string;
  authScheme?: string;
  headers?: Array<{ name: string; value?: string; credentialRef?: EngineVaultRef; field?: string; prefix?: string }>;
  /** The key's vault entry (never the key). */
  credentialRef?: EngineVaultRef;
  bedrock?: { region: string };
  vertex?: { region: string; projectId: string };
  cli?: { cli: "claude" | "codex"; owner?: string; accounts: string[] };
  providerOptions?: Record<string, unknown>;
  models?: { main?: string; haiku?: string; sonnet?: string; opus?: string; available?: string[] };
  nonClaude?: boolean;
  pricing?: Record<string, unknown> & { billing?: "metered" | "subscription" };
  budget?: GatewayBudget;
  rateLimits?: { maxConcurrentRuns?: number; rpm?: number };
  readOnly?: boolean;
  envVar?: string;
  cloneOf?: string;
  version?: number;
  updatedAt?: string;
  updatedBy?: string;
}

export interface GatewayBudgetStatus {
  gateway: string;
  monthlyUsd: number;
  spentUsd: number;
  percent: number;
  reached: GatewayBudgetLevel[];
  holdsNew: boolean;
}

export interface GatewayView extends ModelGateway {
  origin: "settings" | "derived";
  editable: boolean;
  profiles: string[];
  credential?: { status: "present" | "missing" | "unchecked"; owner: string; service: string };
  budgetStatus?: GatewayBudgetStatus;
}

export interface EngineParams {
  effort?: EngineEffort;
  maxBudgetUsd?: number;
  loopGuardSteps?: number;
  permissionMode?: string;
  providerOptions?: Record<string, unknown>;
  args?: string[];
  cliAccount?: string;
  cli?: "claude" | "codex";
  maxTurns?: number;
}

export interface EngineProfile {
  id: string;
  label?: string;
  description?: string;
  harness: EngineHarness;
  gateway?: string;
  model?: string;
  params?: EngineParams;
  /** Preferred computers (used when the task, mission and agent name none). */
  computers?: string[];
  /**
   * The safety switch (absent: enabled). false: new runs whose engine cascade names it are paused,
   * never moved to another engine; running runs go on. Only settings profiles can be disabled.
   */
  enabled?: boolean;
  version?: number;
  updatedAt?: string;
  updatedBy?: string;
}

export interface EngineUsage {
  agents: string[];
  missions: Array<{ id: string; name: string }>;
  tasks: Array<{ id: string; title: string }>;
  default: boolean;
}

export interface ProfileView extends EngineProfile {
  origin: "settings" | "derived";
  editable: boolean;
  /** The safety switch (always set in views; derived profiles are always enabled). */
  enabled: boolean;
  /** Unhealthy: why its engine cannot run (never set for being disabled). */
  problem?: string;
  usage: EngineUsage;
  /** Tasks paused because it is disabled (they resume when it is enabled again). */
  pausedTasks: number;
}

/** What turning a profile's safety switch did (POST /engines/profiles/:id/enable | disable). */
export interface ProfileSwitchResult {
  profile: EngineProfile;
  enabled: boolean;
  /** Absent: it already was in that state. */
  change?: EngineConfigChange;
  /** Enabled again: the paused tasks that resumed. */
  resumed: string[];
  /** Who names it (disabled: their new runs are paused). */
  usage: EngineUsage;
  warnings: string[];
}

export interface EnginesView {
  gateways: GatewayView[];
  profiles: ProfileView[];
  defaultProfile?: string;
  warnings: string[];
}

/** A choice at one level of the cascade: a profile id, or a profile and / or partial overrides. */
export type EngineSelection = string | { profile?: string; harness?: EngineHarness; gateway?: string; model?: string; params?: EngineParams; computers?: string[] };

export interface EngineConfigChange {
  kind: "gateway" | "profile";
  id: string;
  version: number;
  at: string;
  by?: string;
  /** enable / disable: a profile's safety switch turned. */
  action: "create" | "update" | "delete" | "enable" | "disable";
  fields?: string[];
  before?: unknown;
  after?: unknown;
}

export interface EngineTraceStep { level: EngineLevel; profile?: string; fields: string[] }

export interface ResolvedEngine {
  harness: EngineHarness;
  profile?: string;
  gateway?: string;
  model?: string;
  params: EngineParams;
  computers?: string[];
  trace: EngineTraceStep[];
  warnings: string[];
  problem?: string;
  /** Disabled profiles its cascade names: the run does not start (its task is paused). */
  disabledProfiles?: string[];
}

export interface EngineSnapshot extends ResolvedEngine {
  resolvedAt?: string;
  profileInfo?: { id: string; label?: string; version?: number };
  gatewayInfo?: { id: string; label?: string; kind: ModelGatewayKind; source: ModelGatewaySource; provider?: string; baseUrl?: string; version?: number };
}

export interface EngineResolution {
  resolved: ResolvedEngine;
  snapshot: EngineSnapshot;
  /** A profile is in the cascade: the run uses the resolved engine (otherwise the agent's own configuration). */
  profileDriven: boolean;
  problem?: string;
  computers?: string[];
}

export interface SaveGatewayResult { gateway: ModelGateway; warnings: string[]; change: EngineConfigChange }
export interface SaveProfileResult { profile: EngineProfile; warnings: string[]; change: EngineConfigChange }

export interface SecretMigrationItem {
  kind: "env" | "oauth";
  id: string;
  provider: string;
  envVar?: string;
  profiles?: number;
  target: EngineVaultRef;
  status: "moved" | "updated" | "already" | "missing" | "would-move" | "would-update";
}
export interface SecretMigrationResult { dryRun: boolean; items: SecretMigrationItem[]; moved: number }

export interface CloneMigrationStep {
  clone: string;
  base: string;
  profile: string;
  status: "planned" | "migrated" | "done" | "skipped";
  reason?: string;
  definition?: EngineProfile;
  gateways: string[];
  tasks: Array<{ id: string; title: string; status: string }>;
  missions: Array<{ id: string; name: string; tasks: string[] }>;
  disabled: boolean;
  warnings: string[];
}
export interface CloneMigrationResult { dryRun: boolean; steps: CloneMigrationStep[] }

/** engine:changed event payload. */
export interface EngineChangedEvent {
  kind: "gateway" | "profile" | "default" | "migration"; id?: string;
  /** "disabled" / "enabled": a profile's safety switch turned (`resumed`: the paused tasks that resumed). */
  action: "created" | "updated" | "deleted" | "migrated" | "enabled" | "disabled"; version?: number;
  label?: string; resumed?: number; inUse?: { agents: number; tasks: number }; by?: string;
}
