/**
 * OpenPolpo API types — mirrors the server contract.
 * Intentionally decoupled from @polpo-ai/core to avoid pulling
 * server-side dependencies (blessed, sqlite, etc.) into the client bundle.
 */

// === Task ===

export type TaskStatus =
  | "draft"
  | "pending"
  | "awaiting_approval"
  | "assigned"
  | "in_progress"
  | "review"
  | "done"
  | "failed"
  /** Held by a person (or a blocking computer takeover) until resumed: not scheduled, not finished. */
  | "paused"
  /**
   * Stopped on purpose (killed, its mission aborted, a task it depends on cancelled): finished but
   * not a failure (failure counts and rates leave it out). Retry puts it back to pending.
   */
  | "cancelled";

/** Who cancelled a task, when and why (status "cancelled"; kept after a retry as the last one). */
export interface TaskCancellation {
  at: string;
  /** Who: a member's email, "Polpo", "mcp"… absent when unknown. */
  by?: string;
  reason?: string;
  /** A person's kill, its mission's abort, or a cancelled dependency (`dependencyId`). */
  cause: "kill" | "mission_abort" | "dependency";
  /** The status it was cancelled from. */
  from: TaskStatus;
  dependencyId?: string;
  /** Killed with `cascade: false`: its dependents were left pending (they wait for its retry, or for dependsOn to change). */
  keepDependents?: boolean;
}

/** POST /tasks/:id/kill: what the kill cancelled with the task, or left waiting (`cascade: false`). */
export interface TaskKillResult {
  killed: boolean;
  /** Whether its dependents were cancelled with it (the default). */
  cascade: boolean;
  /** Tasks cancelled with it, down the dependency chain. */
  cascaded: Array<{ id: string; title: string }>;
  /** cascade false: the waiting dependents left pending. */
  waiting: Array<{ id: string; title: string }>;
}

/** Why and by whom a task is (status "paused") or was last paused (with resumedAt). */
export interface TaskPause {
  at: string;
  /** Who paused it: a member's email, "Polpo", or the agent of a blocking takeover. */
  by?: string;
  reason?: string;
  /** The status it was paused from. */
  from: TaskStatus;
  /** The run the pause stopped: resuming continues it. */
  runId?: string;
  /** A blocking (hard) computer takeover nobody took paused it: completing the takeover resumes it. */
  takeover?: { requestId: string; computerId: string };
  /** Polpo paused it because its computer is broken (no retry spent): recovering the computer resumes it. */
  computer?: { id: string; reason: string };
  /** Set when Polpo paused it because its engine cascade names a disabled profile: enabling the profile resumes it. */
  engineProfile?: { id: string };
  /** Set when a subscription usage rule paused it: the account, the window, its used percent, the rule's threshold, the reset. */
  usage?: { account: string; window: string; usedPercent: number; threshold: number; resetsAt?: string };
  /** It resumes by itself at `at` (with `check`: after the account's usage is read again and is under the threshold). */
  autoResume?: { at: string; check?: { kind: "usage"; account: string; window: string; threshold: number }; setBy?: string; attempts?: number };
  resumedAt?: string;
  resumedBy?: string;
}

/**
 * Set while a task waits out a model provider's rate limit (HTTP 429): pending, not started again
 * before `retryAt`; these waits do not count as retries (after 8 in a row it fails).
 */
export interface TaskRateLimit {
  /** Rate limits in a row. */
  retries: number;
  /** When it runs again (ISO). */
  retryAt: string;
  /** Who rate limited it ("Cloudflare Workers AI", "Anthropic", …). */
  provider: string;
  /** The cool-down key (engine + model). */
  key?: string;
  /** The provider's message, in a line. */
  message?: string;
  /** When the rate limit was seen (ISO). */
  at: string;
}

/** A computer at its cap (settings.computers[].maxConcurrentRuns). */
export interface TaskQueueFullComputer {
  id: string;
  running: number;
  max: number;
}

/**
 * Why a ready (pending) task waits for a free slot: its agent is at its maxConcurrency ("agent"),
 * the computer it runs on is at its maxConcurrentRuns ("computer": every computer it could use,
 * for an agent with several), or the instance is at settings.maxConcurrency ("instance"). "external":
 * an external agent's ready task waits for an outside worker to claim it (running/max 0).
 * GET /tasks, /tasks/:id and the task:queued event; absent when it does not wait for a slot.
 */
export interface TaskQueueReason {
  reason: "agent" | "computer" | "instance" | "external";
  /** "Queued: computer ms-nina-01 is full (2/2)". */
  message: string;
  agent: string;
  computer?: string;
  computers?: TaskQueueFullComputer[];
  running: number;
  max: number;
  /** When it started waiting for this reason (ISO). */
  since: string;
}

/** POST /tasks/:id/resume. */
export interface ResumeTaskResult {
  resumed: boolean;
  /** Its pause stopped a run: the next run continues it (same session). */
  continued: boolean;
  task: Task;
  direction?: TaskDirection;
}

export interface EvalDimension {
  name: string;
  description: string;
  weight: number;
  rubric?: Record<number, string>;
}

export interface DimensionScoreEvidence {
  file: string;
  line: number;
  note: string;
}

export interface DimensionScore {
  dimension: string;
  score: number;
  reasoning: string;
  weight: number;
  evidence?: DimensionScoreEvidence[];
}

export interface TaskExpectation {
  type: "test" | "file_exists" | "script" | "llm_review";
  command?: string;
  paths?: string[];
  criteria?: string;
  dimensions?: EvalDimension[];
  threshold?: number;
  confidence?: "firm" | "estimated";
}

export interface TaskMetric {
  name: string;
  command: string;
  threshold: number;
}

export interface RetryPolicy {
  escalateAfter?: number;
  fallbackAgent?: string;
  escalateModel?: string;
}

export type TaskPhase = "execution" | "review" | "fix" | "clarification";

// === Outcomes ===

export type OutcomeType = "file" | "text" | "url" | "json" | "media";

export interface TaskOutcome {
  id: string;
  type: OutcomeType;
  label: string;
  path?: string;
  mimeType?: string;
  size?: number;
  text?: string;
  url?: string;
  data?: unknown;
  producedBy?: string;
  producedAt: string;
  tags?: string[];
  /** file/media moved to a bucket (settings.outputs): `path` stays readable through the files API. */
  storage?: import("./outputs-types.js").OutcomeStorageLocation;
}

export interface ExpectedOutcome {
  type: OutcomeType;
  label: string;
  description?: string;
  path?: string;
  mimeType?: string;
  required?: boolean;
  tags?: string[];
}

/** An approval gate's request on a task and its resolution (GET /tasks/:id `approvals`). */
export interface TaskApprovalInfo {
  requestId: string;
  gateId: string;
  gateName: string;
  status: "pending" | "approved" | "rejected" | "timeout";
  note?: string;
  resolvedBy?: string;
  requestedAt: string;
  resolvedAt?: string;
}

export interface Task {
  id: string;
  title: string;
  description: string;
  /** The task level of the outputs cascade (absent: inherit). */
  outputStorage?: import("./outputs-types.js").OutputStorageChoice;
  /** GET /tasks/:id: where its outputs go through the cascade and which level decided. */
  outputStorageEffective?: import("./outputs-types.js").EffectiveOutputStorage;
  assignTo: string;
  /** A published version of the assignee the task is pinned to (absent: production). */
  agentVersion?: string;
  group?: string;
  /** The mission the task belongs to (missions created before names were unique can share a group). */
  missionId?: string;
  dependsOn: string[];
  status: TaskStatus;
  expectations: TaskExpectation[];
  metrics: TaskMetric[];
  retries: number;
  maxRetries: number;
  maxDuration?: number;
  retryPolicy?: RetryPolicy;
  result?: TaskResult;
  phase?: TaskPhase;
  fixAttempts?: number;
  questionRounds?: number;
  resolutionAttempts?: number;
  originalDescription?: string;
  sessionId?: string;
  /** Absolute deadline (ISO timestamp). */
  deadline?: string;
  /** Priority weight for quality scoring. Default: 1.0 */
  priority?: number;
  expectedOutcomes?: ExpectedOutcome[];
  outcomes?: TaskOutcome[];
  /** Number of approval revision rounds. */
  revisionCount?: number;
  /** Scoped notification rules for this task. */
  notifications?: ScopedNotificationRules;
  /** Whether this task produces irreversible side effects. Blocks automatic retry/fix. */
  sideEffects?: boolean;
  /** Where and with what each run executed (engine, model, computer, egress, session, cost), newest last. */
  runs?: TaskRunContext[];
  /** Why it failed, in a line (GET /tasks/:id and slim lists; failed tasks only). */
  failure?: TaskFailure;
  /** A mission decision node took another branch: closed (done) without running (GET /tasks and /tasks/:id). */
  notReached?: import("./task-skip.js").TaskSkip;
  /** Optional narrowing of the run's tools; absent: everything the agent has. */
  toolScope?: TaskToolScope;
  /** Where its runs execute: `computer` is one of its agent's computers (absent: the agent's default). */
  sandbox?: TaskSandbox;
  /** Reasoning effort and/or model for its runs over its agent's (absent: the agent's). Retries and continuations keep it. */
  engineOverride?: TaskEngineOverride;
  /** The member (email) who started it, when known: a CLI engine on a personal sign-in runs only its owner's tasks. */
  requestedBy?: string;
  /** What started it, when not a person: a trigger's delivery (open it from the task). */
  origin?: WorkOrigin;
  /** The current pause (status "paused") or the last one (resumedAt set). */
  pause?: TaskPause;
  /** The current cancellation (status "cancelled") or the last one. */
  cancellation?: TaskCancellation;
  /** Waiting out a provider's rate limit: it runs again at `retryAt` (not counted as a retry). */
  rateLimit?: TaskRateLimit;
  /** Pending and ready, waiting for a free slot: its agent's, its computer's or the instance's cap. */
  queue?: TaskQueueReason;
  /** An external agent's task claimed by an outside worker (in progress): who, since when, last heartbeat. */
  externalClaim?: ExternalClaim;
  /** GET /tasks/:id: what of the tool scope the agent no longer has (connector removed, access revoked…). */
  toolScopeStale?: string[];
  /**
   * GET /tasks/:id: the approval gates the task met and how a person resolved them, oldest first.
   * The latest resolution and its note also reach the prompt of the tasks that depend on it.
   */
  approvals?: TaskApprovalInfo[];
  /**
   * What every run cost in all (first run, retries, continuations, directions): the breakdown on
   * GET /tasks/:id, the compact total in slim lists. Absent on records from events (compute it from `runs`).
   */
  cost?: TaskCost | TaskCostSummary;
  /** How long it took, both ways: its runs' working time and creation → end (waits and pauses included). In lists only for ended tasks (stable ETag); GET /tasks/{id} always has it, else computeTaskTiming(task). */
  timing?: TaskTiming;
  createdAt: string;
  updatedAt: string;
}

/** model_access: the model is not enabled for the account; auth: credentials refused; budget: a spend limit; killed: stopped or timed out. */
export type TaskFailureKind = "model_access" | "auth" | "budget" | "killed" | "assessment" | "error";

/** Why a task failed: the labelled reason of its last run, whether a retry could help, a kind for badges. */
export interface TaskFailure {
  /** The reason in a line (a harness error says what to change). */
  reason: string;
  /** false: not retried automatically (a re-run of the same agent fails the same way). */
  retryable: boolean;
  kind: TaskFailureKind;
}

/**
 * Optional narrowing of the tools a task's runs may use. It only narrows what the agent has
 * (never grants); absent fields inherit from the agent.
 */
export interface TaskToolScope {
  /** Connector ids (each account of an app is its own connector), or "none". */
  connectors?: string[] | "none";
  /** Per connector id: "*" or the server's raw tool names. */
  connectorTools?: Record<string, "*" | string[]>;
  /** Built-in tools or patterns (read, bash, browser_*); not connector tools. */
  allowedTools?: string[];
}

/** Reasoning efforts a task may ask for (the agent engine enum). */
export type TaskEngineEffort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Optional reasoning effort and/or model for one task's runs, on top of its agent's engine settings
 * (production's, or the pinned agentVersion's). Absent fields: the agent's. Applied on every engine:
 * Polpo's (model + thinking level), Claude Code / Codex / OpenCode and the CLI engine (their model
 * and effort). An effort or model the agent's engine does not accept: 400 INVALID_ENGINE_OVERRIDE.
 */
export interface TaskEngineOverride {
  /** Engine profile for this task's runs (Settings → Engines); resets the agent's and mission's choice. */
  profile?: string;
  effort?: TaskEngineEffort;
  /** "provider:model" on Polpo's engine; the runtime's model id on a harness or CLI engine. */
  model?: string;
  /** The next run only ({ profile?, effort?, model? }); cleared when that run starts. */
  run?: Omit<TaskEngineOverride, "run">;
}

/**
 * The task level of the sandbox cascade (it may only tighten what the agent allows). Above all
 * `computer`: which of the assigned agent's computers the task runs on.
 */
export interface TaskSandbox {
  /**
   * One of the agent's computers (its `computers`, its `defaultComputer`, or "host" for the server),
   * or "ephemeral" for a fresh sandbox. Absent: the agent's default computer. Any other id is
   * rejected with 400 INVALID_COMPUTER.
   */
  computer?: string;
  /** The sandbox provider; with computer "ephemeral" the machine made for each run ("daytona": a Daytona v2 VM, where agent harnesses run too). */
  provider?: "local" | "bwrap" | "docker" | "daytona" | "e2b";
  /** An ephemeral machine's size. */
  resources?: { cpus?: number; memoryMb?: number; diskMb?: number; timeoutMin?: number };
  /** Volumes attached at /volumes/<name> (granted to the agent on their storage entry). */
  volumes?: Array<{ name: string; access?: "read-only" | "read-write"; [key: string]: unknown }>;
  /** An egress proxy (settings.egressProxies) an ephemeral remote machine goes out through, via Tailscale. */
  egress?: string;
  /** What goes through the egress proxy: "browser" (default) or "all" (also the commands). */
  egressScope?: "browser" | "all";
  /** A registry computer image an ephemeral machine is created from (absent: the runner image). */
  imageRef?: { image: string; version?: string };
  /** Other sandbox settings (network, resources, isolation, volumes…), normalized server-side. */
  [key: string]: unknown;
}

/**
 * An agent's CLI engine (agent.engine { type: "cli" }): the official Claude Code / Codex program,
 * signed in with a person's own plan through a CLI account (a config directory, never a token).
 */
export interface AgentCliEngine {
  type: "cli";
  cli: "claude" | "codex";
  account?: string;
  model?: string;
  permissionMode?: "allow-all" | "allow-edits" | "allow-reads";
  args?: string[];
}

/** A vault entry (owner + service): where a credential is, never the credential. */
export interface HarnessVaultRef { owner: string; service: string }

/**
 * OpenCode: an agent's own upstream (engine.openCode), in place of settings.harnesses.opencode
 * (same shape, without model: the model is engine.model or gateway.models.main).
 */
export interface OpenCodeEngineSettings {
  auth: "api-key" | "bedrock" | "ai-gateway" | "gateway";
  /** api-key: OpenCode's provider id (anthropic, openai, google, xai, openrouter…). */
  provider?: string;
  /** The key's vault entry (default: engine.credentialRef). */
  credentialRef?: HarnessVaultRef;
  /** ai-gateway: { baseUrl? (default https://ai-gateway.vercel.sh), credentialRef?, pricing? }; gateway: { format, baseUrl, authScheme, headers?, models?, pricing? }. */
  gateway?: {
    preset?: string;
    format?: "anthropic" | "openai-responses" | "openai-chat";
    baseUrl?: string;
    credentialRef?: HarnessVaultRef;
    authScheme?: "x-api-key" | "bearer" | "none";
    headers?: Array<{ name: string; credentialRef?: HarnessVaultRef; field?: string; prefix?: string; value?: string }>;
    models?: { main: string; haiku?: string; sonnet?: string; opus?: string };
    pricing?: { neuronUsdPer1k?: number; models?: Record<string, { inputPerM: number; outputPerM: number; cacheReadPerM?: number; cacheWritePerM?: number }> };
  };
  bedrock?: { region: string };
  /**
   * The model's AI SDK providerOptions, as OpenCode sends them on every request (plain JSON, at most
   * 4 KB, no secrets). Vercel AI Gateway: `{ gateway: { only: ["moonshotai"] } }` (also order,
   * models…); an OpenAI-compatible gateway: its keys are merged into the request body.
   */
  providerOptions?: Record<string, unknown>;
}

/** An agent's harness engine (agent.engine { harness }): Claude Code, Codex or OpenCode in its computer. */
export interface AgentHarnessEngine {
  harness: "claude-code" | "codex" | "opencode";
  model?: string;
  permissionMode?: "allow-all" | "allow-edits" | "allow-reads";
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  maxBudgetUsd?: number;
  /** Loop guard: close a turn after this many model steps in a row without a tool call (0: off; default 3 for OpenCode, off for the others). */
  loopGuardSteps?: number;
  /** This agent's own key (cost separation): replaces the harness's API key or gateway key. */
  credentialRef?: HarnessVaultRef;
  /** Any harness: this agent's own upstream (e.g. the Vercel AI Gateway, its own Bedrock account) instead of the instance setting. */
  upstream?: EngineUpstreamSettings;
  /** OpenCode only: the former name of upstream. */
  openCode?: OpenCodeEngineSettings;
}

/** An agent's own upstream for any harness: settings.harnesses.<harness> without the model. */
export interface EngineUpstreamSettings extends Omit<OpenCodeEngineSettings, "auth" | "gateway"> {
  auth: "api-key" | "bedrock" | "vertex" | "ai-gateway" | "gateway" | "chatgpt";
  gateway?: NonNullable<OpenCodeEngineSettings["gateway"]> & { nonClaude?: boolean };
  vertex?: { region: string; projectId: string };
}

/** A CLI account (settings.harnesses.cli.accounts; GET /harnesses/cli/accounts adds report, agents, manageable). */
export interface CliAccount {
  id: string;
  cli: "claude" | "codex";
  /** "host" or a computer id. */
  computer: string;
  configDir: string;
  /** The member who signed in, or "instance". */
  owner: string;
  label?: string;
  report?: { installed: boolean; version?: string; status?: { signedIn: boolean; who?: string; method?: string; plan?: string; detail?: string }; error?: string };
  agents?: string[];
  manageable?: boolean;
}

/** The engine a run used: Polpo's own, an agent harness, a CLI on a personal plan (claude-cli, codex-cli), or an outside worker (external). */
export type TaskRunEngine = "polpo" | "claude-code" | "codex" | "opencode" | "claude-cli" | "codex-cli" | "external";

/** An outside worker's open claim on an external agent's task. */
export interface ExternalClaim {
  claimId: string;
  worker?: string;
  claimedAt: string;
  heartbeatAt?: string;
  note?: string;
  /** Since the claim, ms, at the time of the read. */
  ageMs: number;
}

/** Where and with what a task run executed (no secrets). */
export interface TaskRunContext {
  runId: string;
  startedAt: string;
  endedAt?: string;
  /** paused: stopped by a pause of its task (resuming continues it); released: an outside worker gave its claim back. */
  status: "running" | "completed" | "failed" | "killed" | "paused" | "released";
  /** The run continued the previous one (a "continue" direction). */
  continuation?: boolean;
  /** The agent that ran it. */
  agent?: string;
  /** The agent's published version the run used. */
  agentVersion?: string;
  engine: TaskRunEngine;
  model?: string;
  /** The harness authentication kind (never the credential); provider: OpenCode's model provider (anthropic, openai, amazon-bedrock, vercel, polpo-gateway…). */
  auth?: { kind: "api-key" | "bedrock" | "vertex" | "ai-gateway" | "gateway" | "subscription"; region?: string; provider?: string };
  permissionMode?: string;
  effort?: string;
  computer: {
    /** "host", a computer id, or "ephemeral". */
    id: string;
    name?: string;
    kind: "host" | "daytona" | "e2b" | "ssh" | "ephemeral" | "external";
    provider?: "daytona" | "e2b" | "ssh";
    daytonaApi?: "v0" | "v2";
    remoteId?: string;
    /** An ephemeral machine: provisioning → running → destroyed ("leaked": not deleted yet, the server's reaper deletes it). */
    state?: "provisioning" | "running" | "destroyed" | "leaked";
    /** An ephemeral machine's compute time, ms. */
    runningMs?: number;
    cpus?: number;
    memoryMb?: number;
  };
  sandbox?: { provider: string; ephemeral: boolean; fallbackFrom?: string };
  egress: { mode: "direct" | "proxy"; proxy?: string; tailscale?: boolean; scope?: "browser" | "all" };
  session?: { resumed: boolean; bootstrapMs?: number; sessionId?: string };
  cost?: {
    harnessUsd?: number;
    modelUsd?: number;
    tokens?: number;
    /** Cached input tokens (cache read + write), not in tokens. */
    cachedTokens?: number;
    /** Where harnessUsd comes from (gateway, the runtime's estimate, tokens only; external: an outside worker's report). */
    costSource?: "gateway" | "runtime" | "runtime-estimate" | "neurons" | "price-list" | "tokens-only" | "subscription" | "external";
    /** An external worker's run: the pay-as-you-go equivalent, USD (harnessUsd is the actual cost). */
    equivalentUsd?: number;
    /** An external worker's run: the tokens as reported, split. */
    tokenDetail?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  };
  budgetUsd?: number;
  durationMs?: number;
  exitCode?: number;
  /** The task's engine override this run had (model / effort above are the effective ones). */
  engineOverride?: TaskEngineOverride;
  /** The model gateway the run went through (never a credential). */
  gateway?: { id: string; label?: string; kind: string };
  /** The engine profile the run resolved. */
  profile?: string;
  /** How the engine was chosen, level by level (instance → agent → mission → task → run). */
  selectionTrace?: Array<{ level: string; profile?: string; fields: string[] }>;
  /** The full resolved engine as the run used it. */
  engineSnapshot?: import("./engine-types.js").EngineSnapshot;
  /** An external worker's run: who claimed it, its last heartbeat and latest note. */
  worker?: string;
  heartbeatAt?: string;
  note?: string;
}

/** One run in a task's cost breakdown (oldest first). */
export interface TaskCostRun {
  runId: string;
  startedAt: string;
  endedAt?: string;
  status: TaskRunContext["status"];
  continuation?: boolean;
  agent?: string;
  engine: TaskRunEngine;
  model?: string;
  durationMs?: number;
  /** USD; absent when the run recorded none (yet). */
  usd?: number;
  tokens?: number;
  costSource?: NonNullable<TaskRunContext["cost"]>["costSource"];
  /** An external worker's run: the pay-as-you-go equivalent (usd is the actual cost), and who did it. */
  equivalentUsd?: number;
  worker?: string;
}

/** What a task cost: every recorded run of it (GET /tasks/:id → cost). A mission's cost adds these up. */
export interface TaskCost extends MissionCostBucket {
  currency: "USD";
  unpricedRuns: number;
  runsActive: number;
  byEngine: Array<MissionCostBucket & { engine: TaskRunEngine }>;
  perRun: TaskCostRun[];
  /** The latest run's cost, USD. */
  lastRunUsd?: number;
  /** Older runs were dropped (20 kept per task) and not recovered: the total may be higher. */
  partial: boolean;
  /** Harness cost of dropped runs, taken from the token-usage records. */
  recoveredUsd?: number;
  recovered?: { usd: number; tokens: number; agent: string; engine: TaskRunEngine };
  /** Present when an external worker did some runs: every run's pay-as-you-go equivalent (usd stays the actual cost). */
  equivalentUsd?: number;
}

/**
 * How long a task took. `workMs`: its runs' working time in all (first run, retries,
 * continuations; a running run up to now), pauses and waits excluded. `totalMs`: creation → end
 * (or now), what it took in the end — queue, waits on other tasks, rate limits and pauses included.
 */
export interface TaskTiming {
  workMs: number;
  totalMs: number;
  /** totalMs − workMs */
  waitMs: number;
  runs: number;
  /** Ended (done, failed, cancelled): totalMs no longer grows. */
  finished: boolean;
  /** Older runs were dropped: workMs may be short. */
  partial?: boolean;
}

/** The compact task cost in slim lists. */
export interface TaskCostSummary {
  usd: number;
  tokens: number;
  runs: number;
  partial?: boolean;
}

/** The latest run in a slim task row (list badges). */
export interface TaskRunSummary {
  engine: TaskRunEngine;
  model?: string;
  computerId: string;
  computerName?: string;
  computerKind: TaskRunContext["computer"]["kind"];
  provider?: string;
  status: TaskRunContext["status"];
  /** The engine profile and gateway (id) the run resolved. */
  profile?: string;
  gateway?: string;
}

/**
 * Slim projection returned by `GET /tasks?slim=true`. Drops the heavy
 * tail (outcomes, stdout/stderr, expectations, metrics, maxRetries) so
 * list rows over Tailscale stay sub-100KB even with hundreds of tasks.
 * The full record is still served by `GET /tasks/:id`.
 */
export interface TaskSlim {
  id: string;
  title: string;
  status: TaskStatus;
  phase?: TaskPhase;
  assignTo: string;
  group?: string;
  missionId?: string;
  dependsOn: string[];
  retries: number;
  createdAt: string;
  updatedAt: string;
  descriptionPreview?: string;
  result?: {
    assessment?: {
      globalScore?: number;
      passed?: boolean;
      checksCount?: number;
    };
  };
  /** Where and with what the latest run executed. */
  lastRun?: TaskRunSummary;
  /** The engine profile its runs use (engineOverride.profile), when set. */
  engineProfile?: string;
  /** What every run cost in all (not just the latest). */
  cost?: TaskCostSummary;
  /** How long it took: its runs' working time and creation → end (waits and pauses included). Only for ended tasks; compute the rest with computeTaskTiming. */
  timing?: TaskTiming;
  /** Why it failed, in a line (failed tasks only). */
  failure?: TaskFailure;
  /** A mission decision node took another branch: closed (done) without running. */
  notReached?: import("./task-skip.js").TaskSkip;
  /** Its runs get only part of the agent's tools. */
  toolScope?: TaskToolScope;
  /** The task's priority (when set): the list's priority sort. */
  priority?: number;
  /** How many expectations it has (the full record's `expectations` are left out). */
  expectationsCount?: number;
  /** Paused: why, by whom, when (paused tasks only). */
  pause?: TaskPause;
  /** Cancelled: who, when, why (cancelled tasks only). */
  cancellation?: TaskCancellation;
  /** Pending, waiting out a provider's rate limit until `retryAt` (pending tasks only). */
  rateLimit?: TaskRateLimit;
  /** Pending and ready, waiting for a free slot (agent, computer or instance cap). */
  queue?: TaskQueueReason;
  /** An external agent's task claimed by an outside worker. */
  externalClaim?: ExternalClaim;
}

export interface TaskResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  duration: number;
  /**
   * false: the run failed for a reason a re-run of the same agent cannot fix (the model is not
   * enabled for the account, the credentials are refused): no automatic retry. Omitted: retryable.
   */
  retryable?: boolean;
  /** true: the provider rate limited the run (429): the task waits and runs again, no retry counted. */
  rateLimited?: boolean;
  rateLimitProvider?: string;
  assessment?: AssessmentResult;
  /** All previous assessments (oldest first). Current assessment is always in `assessment`. */
  assessmentHistory?: AssessmentResult[];
  /**
   * Set when a mission decision node took another branch: the task was closed (done) without
   * running ("not reached"). Read it with `taskSkip()`, which also understands older skipped tasks.
   */
  skipped?: import("./task-skip.js").TaskSkip;
}

// === Agent ===

// === MCP Server Config ===

/** Stdio-based MCP server — spawns a child process */
export interface McpStdioServerConfig {
  type?: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/** SSE-based MCP server (legacy, prefer HTTP) */
export interface McpSseServerConfig {
  type: "sse";
  url: string;
  headers?: Record<string, string>;
}

/** HTTP-based MCP server (streamable HTTP, recommended for remote) */
export interface McpHttpServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string>;
}

/** Union of all supported MCP server configs */
export type McpServerConfig =
  | McpStdioServerConfig
  | McpSseServerConfig
  | McpHttpServerConfig;

// === Agent Identity & Vault ===

/** Agent identity — who this agent is and how it behaves */
/** A structured responsibility area */
export interface AgentResponsibility {
  area: string;
  description: string;
  priority?: "critical" | "high" | "medium" | "low";
}

export interface AgentIdentity {
  displayName?: string;
  title?: string;
  company?: string;
  email?: string;
  bio?: string;
  timezone?: string;
  /** Avatar image path relative to project root, served via /api/v1/files/read?path=<avatar> */
  avatar?: string;
  /** Its colour on screen: an agent colour token, "agent1" … "agent10" (default: picked from its name) */
  color?: string;
  /** Responsibilities — simple strings or structured objects with area/description/priority */
  responsibilities?: (string | AgentResponsibility)[];
  /** Communication tone — HOW the agent communicates */
  tone?: string;
  /** Personality traits — WHO the agent IS as a persona */
  personality?: string;
  /** Social & web accounts — keys are platform names, values are handles/URLs */
  socials?: Record<string, string>;
}

export interface Condition {
  expression: string;
}

export interface LoopOutputConfig {
  schema?: unknown;
}

export interface LoopConfig {
  name?: string;
  systemPrompt?: string;
  tools?: string[];
  model?: string;
  reasoning?: ReasoningLevel | string;
  maxTurns?: number;
  stopWhen?: Condition;
  output?: LoopOutputConfig;
}

export interface SwitchCase {
  when: string;
  steps: PipelineStep[];
}

export type PipelineStep =
  | { loop: string; when?: string }
  | { parallel: PipelineStep[]; join?: "all" | "any" | number; when?: string }
  | { switch: { cases: SwitchCase[]; default?: { steps: PipelineStep[] } }; when?: string }
  | { human: string; output?: LoopOutputConfig; notify?: string[]; when?: string };

export interface Pipeline {
  mode?: "sequential" | "parallel";
  context?: "shared";
  steps: PipelineStep[];
}

/** An agent's speaking voice: a gender or a provider's voice name. */
export interface AgentVoice { gender?: "male" | "female"; name?: string; provider?: "openai" | "elevenlabs" | "edge"; /** The service's speech model (eleven_v4, tts-1…). */ model?: string }
/** Realtime voice calls from the chat (docs/chat-voice.md). */
export interface AgentVoiceCall {
  enabled: boolean;
  /** ElevenLabs voice id (default: the agent's ElevenLabs voice, else ElevenLabs' default). */
  voiceId?: string;
  /** ISO 639-1 (default "it"). */
  language?: string;
  /** ElevenLabs speech model (default eleven_flash_v2_5). */
  ttsModel?: string;
  /** Seconds of silence that end what you say (0.3–3, default 0.6). */
  silenceSecs?: number;
  /** The engine of spoken turns, over the agent's. */
  engine?: import("./engine-types.js").EngineSelection;
}
/** A voice call's session: single-use ElevenLabs tokens (15 minutes) and the call's settings. */
export interface VoiceCallSession {
  agent: string;
  /** Scribe realtime (speech to text). */
  sttToken: string;
  sttModel: string;
  /** TTS WebSocket (text to speech). */
  ttsToken: string;
  voiceId: string;
  ttsModel: string;
  language: string;
  silenceSecs: number;
}

export interface AgentConfig {
  name: string;
  /** Voice replies in Telegram / WhatsApp chats. */
  voiceReplies?: "off" | "voice" | "always";
  /** Its voice when it speaks (voice replies). */
  voice?: AgentVoice;
  /** Realtime voice calls from the chat. */
  voiceCall?: AgentVoiceCall;
  /** Its image model, "gateway:provider/model" (e.g. "codex-cli:gpt-image": the ChatGPT subscription). */
  imageModel?: string;
  /** The agent level of the outputs cascade for its tasks (absent: inherit the instance's). */
  outputStorage?: import("./outputs-types.js").OutputStorageChoice;
  /** ISO timestamp of when this agent was created / added to the team. */
  createdAt?: string;
  /** GET/PATCH /agents/{name}: the production version, the latest and the draft's state. */
  versioning?: AgentVersioningSummary;
  role?: string;
  model?: string;
  allowedTools?: string[];
  /** MCP servers to connect to. */
  mcpServers?: Record<string, McpServerConfig>;
  /** Filesystem sandbox — directories the agent is allowed to access.
   *  When omitted, defaults to the project workDir. */
  allowedPaths?: string[];
  /** Agent's identity — persona, responsibilities, communication style */
  identity?: AgentIdentity;
  // NOTE: Vault credentials are stored in encrypted .polpo/vault.enc — not on AgentConfig.
  /** Agent this one reports to — org chart hierarchy for escalation */
  reportsTo?: string;
  /** Communication lines: who it may talk to. Missing: anyone (an agent from before the lines). */
  talksTo?: AgentTalksTo;
  systemPrompt?: string;
  skills?: string[];
  /** Suggested starter prompts shown when opening a new chat with this agent. */
  suggestions?: AgentSuggestion[];
  maxTurns?: number;
  /** Max concurrent tasks for this agent. Default: unlimited. */
  maxConcurrency?: number;
  /** Which tools of each granted connector it gets, keyed by connector id: "*" (or no key) = all, a list = only those raw MCP tool names. */
  connectorTools?: Record<string, "*" | string[]>;
  /** Reasoning / deep thinking level for this agent's LLM calls. */
  reasoning?: ReasoningLevel;
  /** Runtime profile used by deterministic loop execution. */
  runtime?: string;
  /** Named deterministic loops available to this agent. */
  loops?: Record<string, LoopConfig>;
  /** Optional deterministic pipeline that composes the agent's loops. */
  pipeline?: Pipeline;
  volatile?: boolean;
  missionGroup?: string;

  // Tool categories are activated via allowedTools (e.g. ["browser_*", "email_*", "image_*", "video_*", "audio_*", "excel_*", "pdf_*", "docx_*", "search_*", "whatsapp_*", "phone_*"])
  // Note: HTTP tools (http_fetch, http_download) and vault tools (vault_get, vault_list) are always available as core tools.
  // Agents on a Claude Code / Codex / OpenCode harness also get run_with_vault (granted by "run_with_vault" or "bash", or no list).
  /** Browser profile name for persistent context (cookies, auth). Used with agent-browser --profile. */
  browserProfile?: string;
  /** Name of an egress proxy (settings.egressProxies) its browser goes out through. */
  browserEgress?: string;
  /** Headed browser (a visible window on its computer's display, watchable and controllable live). Unset: headed on a remote computer, headless on this server. */
  browserHeaded?: boolean;
  /** Computers (settings.computers ids) it may use; "host" (this server) always. */
  computers?: string[];
  /** Its default machine for chats and tasks: a computer id or "host" (unset: this server). */
  defaultComputer?: string;
  /** Allowed recipient email domains for email_send. Overrides global setting. */
  emailAllowedDomains?: string[];
  /** Notification channels it may post to with send_notification (also needs send_notification in allowedTools). */
  notifyChannels?: AgentNotifyChannels;
  /** send_notification messages per minute (default 5, at most 60). */
  notifyRateLimit?: number;
  /** Its engine: "polpo" (default), an official harness, a CLI on a person's plan, or "external" (an outside worker claims and completes its tasks). */
  engine?: "polpo" | "external" | AgentHarnessEngine | AgentCliEngine;
  /** Engine profile (Settings → Engines): set, it is the agent's engine (engine above is ignored at run time). */
  engineProfile?: import("./engine-types.js").EngineSelection;
  /** Disabled: takes no new work (its tasks wait). */
  disabled?: boolean;
}

/** A notification channel an agent may post to, and the targets it may pick with `to`. */
export interface AgentNotifyChannel {
  /** A configured channel's name (settings.notifications.channels). */
  channel: string;
  /** Slack channel ids, Telegram chat ids, email addresses, or "*" for any; absent = the channel's default target only. */
  targets?: string[];
}

/** "*" = every configured channel's default target. */
export type AgentNotifyChannels = "*" | AgentNotifyChannel[];

/** Who sent a notification that no rule sent: an agent with its task, mission or chat. */
export interface NotificationOrigin {
  kind: "agent";
  agent: string;
  taskId?: string;
  missionId?: string;
  sessionId?: string;
  runId?: string;
}

export type AgentSuggestion = string | AgentSuggestionConfig;

export interface AgentSuggestionConfig {
  /** Short label shown in the UI. */
  title: string;
  /** Optional prompt sent to the agent. Defaults to title. */
  prompt?: string;
  /** Optional secondary text shown below the title. */
  description?: string;
}

export interface AgentActivity {
  lastTool?: string;
  lastFile?: string;
  filesCreated: string[];
  filesEdited: string[];
  toolCalls: number;
  totalTokens: number;
  lastUpdate: string;
  summary?: string;
  sessionId?: string;
}

export interface AgentProcess {
  agentName: string;
  pid: number;
  taskId: string;
  startedAt: string;
  alive: boolean;
  activity: AgentActivity;
}

// === Team ===

export interface Team {
  name: string;
  description?: string;
  agents: AgentConfig[];
}

// === Assessment ===

/** Serializable representation of a single message in the reviewer's conversation */
export interface ReviewerMessage {
  role: "user" | "assistant" | "toolResult";
  /** For user/assistant: text content. For toolResult: the tool output text. */
  content: string;
  /** Tool calls made by the assistant (if role === "assistant") */
  toolCalls?: { id: string; name: string; arguments: Record<string, unknown> }[];
  /** For toolResult messages */
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  timestamp: number;
}

/** Phase 1 exploration trace from a single reviewer */
export interface ReviewerExploration {
  /** Full analysis text produced by the reviewer during exploration */
  analysis: string;
  /** Files read by the reviewer during exploration */
  filesRead: string[];
  /** Complete conversation (user prompts, assistant responses, tool calls & results) */
  messages: ReviewerMessage[];
}

/** Individual reviewer result from llm_review multi-evaluator consensus */
export interface ReviewerResult {
  index: number;
  scores: { dimension: string; score: number; reasoning: string; evidence?: { file: string; line: number; note: string }[] }[];
  summary: string;
  globalScore: number;
  /** Phase 1 exploration trace (analysis, files read, full conversation) */
  exploration?: ReviewerExploration;
  /** Errors from scoring strategy attempts (Phase 2 fallback chain) */
  scoringAttemptErrors?: string[];
}

export interface CheckResult {
  type: TaskExpectation["type"];
  passed: boolean;
  message: string;
  details?: string;
  scores?: DimensionScore[];
  globalScore?: number;
  /** Individual reviewer results (llm_review only) — shows how each reviewer voted */
  reviewers?: ReviewerResult[];
}

export interface MetricResult {
  name: string;
  value: number;
  threshold: number;
  passed: boolean;
}

export type AssessmentTrigger = "initial" | "reassess" | "fix" | "retry" | "auto-correct" | "judge";

export interface AssessmentResult {
  passed: boolean;
  checks: CheckResult[];
  metrics: MetricResult[];
  llmReview?: string;
  scores?: DimensionScore[];
  globalScore?: number;
  timestamp: string;
  /** What triggered this assessment. */
  trigger?: AssessmentTrigger;
}

// === Mission ===

export type MissionStatus = "draft" | "scheduled" | "recurring" | "active" | "paused" | "completed" | "failed" | "cancelled";

export interface Mission {
  id: string;
  name: string;
  data: string;
  /** The mission level of the outputs cascade, inherited by its tasks (absent: inherit). */
  outputStorage?: import("./outputs-types.js").OutputStorageChoice;
  prompt?: string;
  status: MissionStatus;
  /** Absolute deadline (ISO timestamp). */
  deadline?: string;
  /** Cron expression or ISO timestamp for scheduled execution. */
  schedule?: string;
  /** End date for recurring schedules (ISO timestamp). After this date the schedule stops. */
  endDate?: string;
  /** Minimum average score for the mission to pass. */
  qualityThreshold?: number;
  /** Mission-level scoped notification rules. */
  notifications?: ScopedNotificationRules;
  /** How many times this mission has been executed. */
  executionCount?: number;
  /** Spending limit in USD for the whole mission: at it, no new task starts and it pauses. */
  budgetUsd?: number;
  /** Why the orchestrator paused it on its own: "budget". */
  pauseReason?: "budget";
  /** The member (email) who created it or set its schedule: its scheduled runs are their work (tasks' requestedBy). */
  owner?: string;
  /** What started it, when not a person: a trigger's delivery (its tasks carry it too). */
  origin?: WorkOrigin;
  /** What it cost so far: full on GET /missions/:id, compact (MissionCostSummary) in lists. */
  cost?: MissionCost | MissionCostSummary;
  createdAt: string;
  updatedAt: string;
}

/** USD, tokens and runs of a slice of a mission's cost. */
export interface MissionCostBucket {
  usd: number;
  /** The harness runtimes' own estimate (Claude Code, Codex, OpenCode). */
  harnessUsd: number;
  /** The model cost the provider reported (Polpo's engine). */
  modelUsd: number;
  tokens: number;
  runs: number;
}

/** What a mission cost: every recorded run of its tasks (retries and continuations included). */
export interface MissionCost extends MissionCostBucket {
  currency: "USD";
  tasks: number;
  unpricedRuns: number;
  runsActive: number;
  byAgent: Array<MissionCostBucket & { agent: string }>;
  byEngine: Array<MissionCostBucket & { engine: TaskRunEngine }>;
  /** Older runs of some task were dropped (20 kept per task): the total may be higher. */
  partial: boolean;
  partialTaskIds?: string[];
  recoveredUsd?: number;
  budgetUsd?: number;
  remainingUsd?: number;
  /** usd / budgetUsd. */
  budgetUsed?: number;
  overBudget?: boolean;
  /** No budget: the per-run harness budgets of the tasks' agents, summed (informational). */
  agentBudgetCapUsd?: number;
}

/** The compact cost in mission lists. */
export interface MissionCostSummary {
  usd: number;
  tokens: number;
  runs: number;
  partial?: boolean;
  budgetUsd?: number;
  overBudget?: boolean;
}

/**
 * Slim projection returned by `GET /missions?slim=true`. Drops the
 * potentially-multi-KB `data` JSON blob and the full `prompt`; surfaces
 * derived `taskCount` so list rows can render the badge without parsing
 * `data` themselves. The full record is still served by `GET /missions/:id`.
 */
export interface MissionSlim {
  id: string;
  name: string;
  status: MissionStatus;
  schedule?: string;
  deadline?: string;
  endDate?: string;
  qualityThreshold?: number;
  budgetUsd?: number;
  pauseReason?: "budget";
  owner?: string;
  cost?: MissionCostSummary;
  createdAt: string;
  updatedAt: string;
  taskCount?: number;
  promptPreview?: string;
}

// === Mission Document Types (parsed from Mission.data JSON) ===

/** Checkpoint defined within a mission — planned stopping point for human review.
 *  Pauses the mission when afterTasks complete; blocked tasks wait until resumed. */
export interface MissionCheckpoint {
  /** Checkpoint name (unique within the mission, used in events and resume calls). */
  name: string;
  /** Task titles that must all complete before this checkpoint triggers. */
  afterTasks: string[];
  /** Task titles that are blocked until the checkpoint is resumed. */
  blocksTasks: string[];
  /** Optional message shown when the checkpoint activates. */
  message?: string;
  /** Notification channels to alert when the checkpoint is reached. */
  notifyChannels?: string[];
}

/** Delay defined within a mission — timed wait between task groups.
 * Unlike checkpoints (which pause until a human resumes), delays automatically
 * resume after a specified duration elapses. */
export interface MissionDelay {
  /** Delay name (unique within the mission). */
  name: string;
  /** Task titles that must all complete before the delay timer starts. */
  afterTasks: string[];
  /** Task titles that are blocked until the delay timer expires. */
  blocksTasks: string[];
  /** ISO 8601 duration (e.g. "PT2H" = 2 hours, "PT30M" = 30 minutes, "P1D" = 1 day). */
  duration: string;
  /** Optional message shown when the delay starts. */
  message?: string;
  /** Notification channels to alert when the delay starts / expires. */
  notifyChannels?: string[];
}

/** Runtime state of an active delay (timer started, waiting to expire). */
export interface ActiveDelay {
  /** Mission group name. */
  group: string;
  /** Delay name. */
  delayName: string;
  /** Full delay definition. */
  delay: MissionDelay;
  /** ISO timestamp when the delay timer started. */
  startedAt: string;
  /** ISO timestamp when the delay will expire. */
  expiresAt: string;
}

/** Quality gate defined within a mission — automatic score-based blocking between task phases. */
export interface MissionQualityGate {
  /** Gate name (unique within the mission). */
  name: string;
  /** Task titles whose assessment scores are evaluated. */
  afterTasks: string[];
  /** Task titles blocked until the gate passes. */
  blocksTasks: string[];
  /** Minimum average score (1-5) of afterTasks required to pass. */
  minScore?: number;
  /** If true, all afterTasks must be "done" (not "failed") to pass. */
  requireAllPassed?: boolean;
  /** Custom condition expression. */
  condition?: string;
  /** Notification channels for pass/fail events. */
  notifyChannels?: string[];
}

export interface MissionReport {
  missionId: string;
  group: string;
  allPassed: boolean;
  totalDuration: number;
  tasks: {
    title: string;
    status: "done" | "failed" | "cancelled";
    duration: number;
    score?: number;
    filesCreated: string[];
    filesEdited: string[];
    outcomes?: TaskOutcome[];
    /** A decision node took another branch: done without running. */
    notReached?: boolean;
  }[];
  filesCreated: string[];
  filesEdited: string[];
  outcomes?: TaskOutcome[];
  avgScore?: number;
  /** Tasks a decision node left out (done without running), when any. */
  notReached?: number;
}

// === Notifications ===

export type NotificationSeverity = "info" | "warning" | "critical";
export type NotificationChannelType = "slack" | "email" | "telegram" | "whatsapp" | "whatsapp-business" | "webhook" | "push" | "expo-push";
export type NotificationStatus = "sent" | "failed";

export type DmPolicy = "pairing" | "allowlist" | "open" | "disabled";

export interface ChannelGatewayConfig {
  dmPolicy?: DmPolicy;
  allowFrom?: string[];
  enableInbound?: boolean;
  /** Minutes of inactivity before a new session starts. 0 = never expire. */
  sessionIdleMinutes?: number;
  /** "per-peer" (default) keeps channel chats separate; "shared" continues the web UI session. */
  sessionMode?: "per-peer" | "shared";
  /** Per-agent overrides, keyed by agent name. */
  agentSessions?: Record<string, { sessionMode?: "per-peer" | "shared"; sessionIdleMinutes?: number }>;
  /** Dedicate the channel to one agent (no /agent switching). */
  agent?: string;
  /**
   * Answer through an agent endpoint (its id) instead of an agent: each person (a group: the group) is
   * one of its users, with their own memory and conversation, the endpoint's tools and no vault.
   */
  endpoint?: string;
  /** Endpoint in task mode: what the person reads while the task runs (its result follows). */
  endpointAck?: string;
  /** Live progress while the agent works: "tools" sends a short line per notable step; "off" (default) only typing. */
  progress?: "off" | "tools";
  /** Conversation pipe: deliver chat replies through another channel (e.g. in from a webhook, out on Telegram). */
  replyTo?: { channel: string; chatId?: string; echoInbound?: boolean };
  /** "mentions" (default) or "intent": also answer group messages a classifier judges are for this agent. */
  groupReplies?: "mentions" | "intent";
  /** Telegram: the answer appears while it is being written. Default off. */
  liveReplies?: boolean;
  /** Telegram: the menu button opens this Mini App. */
  miniApp?: { text: string; url: string };
  /** Telegram: payments in Stars (invoices) on; default off. */
  starsPayments?: boolean;
  /** groupReplies "intent": how sure the classifier must be (0–1). Default 0.7. */
  intentThreshold?: number;
  /** Who may use slash commands: all (default), operators, none. */
  commands?: "all" | "operators" | "none";
}

/** WhatsApp Business settings (defaults in brackets). */
export interface WaBusinessSettings {
  /** customers [default]: answered only by gateway.agent; operators: the team. */
  audience?: "customers" | "operators";
  /** Operators' wa_ids (phone numbers with country code, digits). */
  operators?: string[];
  markRead?: boolean;
  typing?: boolean;
  /** A notification outside the 24-hour window: the template, or fail [default]. */
  outsideWindow?: "template" | "fail";
  notificationTemplate?: { name: string; language: string; bodyParams?: string[] };
  /** [UTILITY] */
  allowedCategories?: Array<"UTILITY" | "MARKETING" | "AUTHENTICATION">;
  /** [true] */
  approveTemplates?: boolean;
  limits?: { businessInitiatedPerDay?: number; perAgentPerDay?: Record<string, number> };
  /** [90] */
  retentionDays?: number;
  /** Inbound media (images, documents, audio, voice notes, video, stickers): downloaded [true] and kept up to maxBytes [16 MB]. */
  media?: { download?: boolean; maxBytes?: number };
  /** The Commerce catalog connected to the account (product and multi-product messages). */
  catalogId?: string;
  /** Payments inside WhatsApp (order_details): India (a payment configuration) or Brazil (Pix, boleto, payment links). */
  payments?: { market: "IN" | "BR"; configurationName?: string };
  /** Marketing templates go out through the Marketing Messages API [false]. */
  marketingMessagesApi?: boolean;
  /** The Meta app's id: needed to upload the business profile photo. */
  appId?: string;
  /** One Meta app shared by several instances: phone_number_id → the owning instance's webhook URL (https). */
  sharedApp?: { routes?: Record<string, string> };
}

export interface NotificationChannelConfig {
  type: NotificationChannelType;
  webhookUrl?: string;
  to?: string[];
  provider?: string;
  apiKey?: string;
  botToken?: string;
  chatId?: string;
  profileDir?: string;
  url?: string;
  headers?: Record<string, string>;
  /** Webhook: secret for POST /api/v1/channels/<name>/inbound (Authorization: Bearer <secret>). */
  inboundSecret?: string;
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  vapidSubject?: string;
  ttl?: number;
  urgency?: "very-low" | "low" | "normal" | "high";
  host?: string;
  port?: number;
  from?: string;
  /** WhatsApp Business: the phone number's id and the WhatsApp Business Account id (Meta). */
  phoneNumberId?: string;
  wabaId?: string;
  graphApiVersion?: string;
  /** WhatsApp Business: vault references of the secrets (owner "$channels"), set from the dashboard. */
  accessTokenRef?: { owner: string; service: string };
  appSecretRef?: { owner: string; service: string };
  verifyTokenRef?: { owner: string; service: string };
  business?: WaBusinessSettings;
  /** Slack inbound (Socket Mode): the tokens are in the vault, set with setSlackSecrets. */
  slack?: { channelMessages?: "mentions" | "all" };
  gateway?: ChannelGatewayConfig;
}

export interface NotificationRule {
  id: string;
  name: string;
  events: string[];
  condition?: unknown;
  channels: string[];
  severity?: NotificationSeverity;
  template?: string;
  cooldownMs?: number;
  includeOutcomes?: boolean;
  outcomeFilter?: OutcomeType[];
  maxAttachmentSize?: number;
}

export interface ScopedNotificationRules {
  rules: NotificationRule[];
  /** If true, rules are added on top of parent scope. If false (default), they replace. */
  inherit?: boolean;
}

export interface NotificationRecord {
  id: string;
  timestamp: string;
  ruleId: string;
  ruleName: string;
  channel: string;
  channelType: string;
  status: NotificationStatus;
  error?: string;
  title: string;
  body: string;
  severity: NotificationSeverity;
  sourceEvent: string;
  attachmentCount: number;
  attachmentTypes?: OutcomeType[];
  /** Who sent it (an agent's send_notification); absent for rules. */
  origin?: NotificationOrigin;
}

export interface NotificationStats {
  total: number;
  sent: number;
  failed: number;
}

export interface SendNotificationRequest {
  channel: string;
  title: string;
  body: string;
  severity?: NotificationSeverity;
  delayMs?: number;
  /** Channels that can target a chat (Slack): the chat, e.g. a Slack channel id C0123. Default: the channel's own. */
  to?: string;
  /** Slack: post in this thread (the parent message's ts). */
  threadTs?: string;
  /** Fail (400) when the channel refuses the message, instead of only recording the failure. */
  throwOnError?: boolean;
}

// === Slack (Socket Mode) ===

export type SlackSecretKind = "botToken" | "appToken";
export type SlackConnectionState = "not-configured" | "stopped" | "connecting" | "connected" | "reconnecting" | "error";

/** A Slack channel's inbound connection (never a token's value). */
export interface SlackStatus {
  channel: string;
  inbound: boolean;
  /** Which tokens are in the vault. */
  secrets: Record<SlackSecretKind, boolean>;
  state: SlackConnectionState;
  team?: string;
  botUserId?: string;
  botName?: string;
  connectedAt?: string;
  lastEventAt?: string;
  lastError?: string;
  /** Messages handled since the connection started. */
  received: number;
}

// === Mobile push: the Expo app and the native iOS app (APNs) ===

/** APNs environment a device token was issued for: sandbox for development builds, production for TestFlight / App Store. */
export type ApnsEnvironment = "sandbox" | "production";

/** GET /apns/status: whether APNs is set up (never the key), the registered native iOS devices and the Live Activity tokens. */
export interface ApnsStatus {
  /** Key, key id and team id are set and the key is readable. */
  configured: boolean;
  /** What is missing (environment variable names), empty when configured. */
  missing: string[];
  /** The native iOS app's bundle id (the APNs topic). */
  bundleId: string;
  /** The Expo app's bundle id (its Live Activities go through APNs too). */
  expoBundleId: string;
  keyId?: string;
  teamId?: string;
  /** Registered devices, and the ones still active. */
  tokens: number;
  active: number;
  environments: Record<ApnsEnvironment, number>;
  liveActivities: {
    /** Devices that gave a push-to-start token. */
    start: number;
    /** Tokens of running activities. */
    update: number;
    /** Tasks with at least one activity token. */
    followedTasks: number;
  };
}

/** A native iOS device registered for APNs. */
export interface ApnsDevice {
  deviceId: string;
  token: string;
  environment: ApnsEnvironment;
  bundleId: string;
  platform: "ios";
  lastSeenAt: string;
}

export interface ApnsRegisterTokenRequest {
  /** The device token as hex. */
  token: string;
  environment: ApnsEnvironment;
  deviceId: string;
  /** Default: the configured native app (zhc.polpo.ios). */
  bundleId?: string;
}

/** POST /apns/test: every active device, or one token; `event` sends it as that event (badge, category, buttons). */
export interface ApnsTestRequest {
  token?: string;
  title?: string;
  body?: string;
  event?: string;
  data?: Record<string, unknown>;
}

/** What APNs answered per device; dead tokens are removed. */
export interface ApnsTestReport {
  sent: number;
  failed: number;
  removed: number;
  results: Array<{
    /** Masked token. */
    token: string;
    deviceId: string;
    environment: string;
    status: number;
    ok: boolean;
    reason?: string;
  }>;
}

/** POST /apns/live-activity (native app) or /expo-push/live-activity (Expo app). */
export interface LiveActivityTokenRequest {
  deviceId: string;
  /** update: one running activity's token (taskId required); start: the device's push-to-start token. */
  kind: "start" | "update";
  token: string;
  environment?: ApnsEnvironment;
  activityId?: string;
  taskId?: string;
  bundleId?: string;
}

export interface LiveActivityToken {
  kind: "start" | "update";
  deviceId: string;
  environment: ApnsEnvironment;
  bundleId: string;
  taskId?: string;
  activityId?: string;
}

/** GET /expo-push/status: the Expo app's registered devices. */
export interface ExpoPushStatus {
  tokens: number;
  active: number;
  /** expo-server-sdk is installed on the server (without it the Expo devices get nothing). */
  expoSdkAvailable: boolean;
}

// === Peers (people on the channels) ===

export interface ChannelPeer {
  /** "channel:externalId", e.g. slack:U0123. */
  id: string;
  channel: string;
  externalId: string;
  displayName?: string;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Shares sessions with this identity. */
  linkedTo?: string;
}

export interface PeerPresence {
  peerId: string;
  displayName?: string;
  channel: string;
  lastActivityAt: string;
  activity: "idle" | "chatting" | "approving";
}

export interface SendNotificationResult {
  id: string;
  scheduledAt: string;
  firesAt: string;
}

// === Approval Gates ===

export type ApprovalGateHandler = "auto" | "human";
/** withdrawn: nobody has to answer it any more (a newer version took its place, or what it was for is over). */
export type ApprovalStatus = "pending" | "approved" | "rejected" | "timeout" | "withdrawn";

/** gate (a configured approval gate), action (one of an agent's actions), intent (a plan of actions). */
export type ApprovalKind = "gate" | "action" | "intent";
/** How a person may answer an action or a plan: once, always allow it, run it with changes, ask for a new version (revise), refuse. */
export type ApprovalAnswer = "once" | "always" | "edit" | "revise" | "no";
/** Where a request comes from: the conversation (chat or task) that waits for it. */
export interface ApprovalOrigin {
  agent?: string; sessionId?: string; messageId?: string; toolCallId?: string; taskId?: string; missionId?: string; runId?: string; topicId?: string;
  /** chat, task, endpoint, channel_peer */
  context?: string;
}
/** What the person sees before answering. */
export interface ApprovalPreview {
  title: string; summary?: string; tool?: string; args?: unknown; fields?: Array<{ label: string; value: string }>; media?: string[];
  /** A new version of an earlier request. */
  revision?: ApprovalRevision;
}
/** What a new version changes: what the person asked, and what is different (before absent: new; after absent: gone). */
export interface ApprovalRevision {
  number: number; previousId: string; asked?: string; changes?: Array<{ label: string; before?: string; after?: string }>;
}

export interface ApprovalRequest {
  id: string;
  gateId: string;
  gateName: string;
  taskId?: string;
  missionId?: string;
  status: ApprovalStatus;
  payload: unknown;
  requestedAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  note?: string;
  /** Default "gate". */
  kind?: ApprovalKind;
  origin?: ApprovalOrigin;
  preview?: ApprovalPreview;
  /** Why the autonomy policy asked (action, intent). */
  decision?: { reason: string; source: string };
  answers?: ApprovalAnswer[];
  resolution?: { answer?: ApprovalAnswer; editedArgs?: unknown; replacedBy?: string };
}

// === Autonomy (docs/autonomy.md) ===

export type AutonomyLevel = "L0" | "L1" | "L2" | "L3" | "L4";
export type AutonomyContext = "chat" | "task" | "endpoint" | "channel_peer";
export type AutonomyDecisionKind = "auto" | "notify" | "ask" | "deny";
export type AutonomyEffect = "read" | "write_local" | "communicate" | "publish" | "spend" | "delete" | "credential" | "execute";

export interface AutonomyRule {
  id: string;
  match: {
    tools?: string[]; effect?: AutonomyEffect[]; connector?: string; audience?: Array<"self" | "known" | "new" | "public">;
    amountOver?: number; context?: AutonomyContext[]; topic?: string; hours?: string;
  };
  decision: AutonomyDecisionKind;
  note?: string;
}

export interface AutonomyPolicy {
  ceiling?: AutonomyLevel;
  /** Instance: the ceiling when the person is not the owner. */
  untrustedCeiling?: AutonomyLevel;
  /** Agent: one level, or per context. */
  level?: AutonomyLevel | Partial<Record<AutonomyContext, AutonomyLevel>>;
  rules?: AutonomyRule[];
  /** Instance: each team's ceiling and rules. */
  teams?: Record<string, { ceiling?: AutonomyLevel; rules?: AutonomyRule[] }>;
}

/** GET /autonomy: the instance policy and the reference data the UI shows. */
export interface AutonomyOverview {
  policy: AutonomyPolicy;
  levels: Array<{ id: AutonomyLevel; name: string }>;
  table: Array<{ key: string; label: string; decisions: Record<AutonomyLevel, AutonomyDecisionKind> }>;
  seeded: AutonomyRule[];
  defaults: Record<AutonomyContext, AutonomyLevel>;
  contexts: AutonomyContext[];
  effects: AutonomyEffect[];
}

/** GET /autonomy/agents/{name}. */
export interface AgentAutonomy {
  agent: string;
  policy: AutonomyPolicy;
  /** The actions a person allowed "always". */
  always: AutonomyRule[];
  /** The level the agent actually gets in each context, after the ceilings. */
  effectiveLevels: Record<AutonomyContext, AutonomyLevel>;
}

/** What the gate decides for a call, and why. */
export interface AutonomyDecision {
  decision: AutonomyDecisionKind;
  reason: string;
  source: { layer: string; ruleId?: string };
  level: AutonomyLevel;
  ceiling?: AutonomyLevel;
  effect: { effect: AutonomyEffect; audience?: string; reversible?: string };
}

export type IntentStatus = "proposed" | "approved" | "rejected" | "active" | "completed" | "expired" | "revoked" | "deviated";

/** What an intent covers (docs/autonomy.md §5). */
export interface IntentScope {
  tools?: string[]; effects?: AutonomyEffect[]; domains?: string[]; recipients?: string[];
  maxActions?: number; maxIrreversible?: number; maxSpend?: number; expiresAt?: string;
  /** Values the final submit must show. */
  preview?: Record<string, string>;
}

/** What an agent set out to do, approved once: the calls inside it run without asking. */
export interface Intent {
  id: string; agent: string; thread?: { kind: "session" | "task"; id: string }; topicId?: string;
  goal: string; outcome: string; scope: IntentScope; proof?: string; parentId?: string; standing?: boolean;
  status: IntentStatus;
  progress?: { step: number; of?: number; note?: string };
  usage: { actions: number; irreversible: number; spent?: number };
  evidence?: { text?: string; links?: string[]; media?: string[] };
  approvalId?: string; createdAt: string; updatedAt: string; resolvedBy?: string; note?: string;
  /** The newer plan that took its place. */
  replacedBy?: string;
  /** Not approved as it was: the person asked for a new version. */
  revise?: boolean;
}

/** An intent a person writes for an agent (active at once). */
export interface IntentCreate {
  agent: string; goal: string; outcome: string; scope: IntentScope; proof?: string; standing?: boolean;
  steps?: Array<{ goal: string; outcome: string; scope: IntentScope }>;
  sessionId?: string; taskId?: string;
}

/** One entry of the decision log. */
export interface AutonomyDecisionRecord {
  id: string; ts: string; agent?: string; context: AutonomyContext; thread?: { kind: "session" | "task"; id: string };
  tool: string; effect: AutonomyEffect; decision: AutonomyDecisionKind; reason: string; source: string; level: AutonomyLevel;
  approvalId?: string; intentId?: string; outcome?: "ran" | "refused" | "asked" | "approved" | "rejected" | "timeout" | "error";
}

/** One choice the agent offers in an approval (A, B, …). Mirrors @polpo-ai/core approval-context. */
export interface ApprovalOption {
  key: string;
  label: string;
  detail?: string;
  recommended?: boolean;
}

/** What an approval asks: a choice between options (with the recommended one) or approve/reject a summary. */
export interface ApprovalDecision {
  kind: "choice" | "summary";
  prompt?: string;
  options: ApprovalOption[];
  recommended?: string;
  recommendationReason?: string;
  summary?: string;
}

export type ApprovalAttachmentKind =
  | "image" | "svg" | "csv" | "markdown" | "pdf" | "html" | "json" | "text" | "audio" | "video" | "url" | "file";

/** A task outcome shown as supporting material of an approval. Files are read through fileUrl / downloadUrl. */
export interface ApprovalAttachment {
  id: string;
  label: string;
  kind: ApprovalAttachmentKind;
  path?: string;
  fileName?: string;
  mimeType?: string;
  size?: number;
  text?: string;
  data?: unknown;
  url?: string;
  /** Files API path (relative to the server root) to read the file inline. */
  fileUrl?: string;
  /** Files API path to download the file. */
  downloadUrl?: string;
}

/** GET /approvals/:id/context — the request with what a person needs to decide it. */
export interface ApprovalContext {
  request: ApprovalRequest;
  /** The question: the gate's human name. */
  question: string;
  gate?: { id: string; name: string; hook: string; handler: string; maxRevisions?: number; includeOutcomes?: boolean };
  task?: {
    id: string;
    title: string;
    status: TaskStatus;
    assignTo?: string;
    group?: string;
    missionId?: string;
    revisionCount?: number;
    /** The agent's final message (markdown); links to its outcome files point at the files API. */
    resultText?: string;
  };
  mission?: { id: string; name: string; status?: string };
  agent?: { name: string; displayName?: string; title?: string; avatar?: string; color?: string };
  /** Lead / zone codes in the task title ("LAV-001", "TP-91100G"). */
  codes: string[];
  decision: ApprovalDecision;
  attachments: ApprovalAttachment[];
  rejections?: { count: number; max: number; allowed: boolean };
  /** The task came from the request's payload snapshot (it no longer exists). */
  fromSnapshot?: boolean;
}

// === Scheduling ===

export interface ScheduleEntry {
  id: string;
  missionId: string;
  expression: string;
  recurring: boolean;
  /** false: paused (persisted: a restart keeps it). */
  enabled: boolean;
  /** Same as !enabled. */
  paused?: boolean;
  lastRunAt?: string;
  nextRunAt?: string;
  deadlineOffsetMs?: number;
  /** The member (email) who owns it (the mission's owner): its runs' tasks are that member's work. */
  owner?: string;
  /** A run missed while the server was down: "once" runs it at startup (at most one interval late), "none" skips it. */
  catchUp?: "none" | "once";
  /** How the last run went: started (running), completed, failed, skipped, missed (server down), expired. */
  lastOutcome?: "started" | "completed" | "failed" | "skipped" | "missed" | "expired";
  lastError?: string;
  /** Runs missed (not run) because the server was down, in total. */
  missedRuns?: number;
  lastMissedAt?: string;
  createdAt: string;
}

// === Quality & SLA ===

export interface QualityMetrics {
  entityId: string;
  entityType: "task" | "agent" | "mission";
  totalAssessments: number;
  passedAssessments: number;
  avgScore?: number;
  minScore?: number;
  maxScore?: number;
  dimensionScores: Record<string, number>;
  totalRetries: number;
  totalFixes: number;
  deadlinesMet: number;
  deadlinesMissed: number;
  updatedAt: string;
}

// === Playbooks ===

export interface PlaybookParameter {
  /** Parameter name — used as {{name}} in the mission playbook. */
  name: string;
  /** Human-readable description. */
  description: string;
  /** Value type. Default: "string". */
  type?: "string" | "number" | "boolean";
  /** Whether the parameter must be provided. Default: false. */
  required?: boolean;
  /** Default value when not provided. */
  default?: string | number | boolean;
  /** Allowed values (enum constraint). */
  enum?: (string | number)[];
}

/** Lightweight playbook metadata (no mission body). */
export interface PlaybookInfo {
  name: string;
  description: string;
  parameters: PlaybookParameter[];
  /** Template for the name of the mission a run creates. */
  missionName?: string;
  /** Absolute path to the playbook directory. */
  path: string;
}

/** Full playbook definition including the mission body. */
export interface PlaybookDefinition {
  name: string;
  description: string;
  mission: Record<string, unknown>;
  parameters?: PlaybookParameter[];
  /** Name of the mission a run creates, with {{param}} placeholders (default: the playbook's name). */
  missionName?: string;
}

/** Result of running a playbook. */
export interface PlaybookRunResult {
  mission: Mission;
  tasks: number;
  group: string;
  /** Non-blocking validation warnings (e.g. unknown parameters). */
  warnings?: string[];
}

// Backward-compat aliases
/** @deprecated Use PlaybookParameter instead. */
export type TemplateParameter = PlaybookParameter;
/** @deprecated Use PlaybookInfo instead. */
export type TemplateInfo = PlaybookInfo;
/** @deprecated Use PlaybookDefinition instead. */
export type TemplateDefinition = PlaybookDefinition;
/** @deprecated Use PlaybookRunResult instead. */
export type TemplateRunResult = PlaybookRunResult;

// === Config ===

/** Reasoning level for LLM calls. */
export type ReasoningLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Primary model with ordered fallbacks. */
export interface ModelConfig {
  /** Primary model spec (e.g. "anthropic:claude-opus-4-6"). */
  primary?: string;
  /** Ordered fallback models — tried when primary fails. */
  fallbacks?: string[];
}

/** Model allowlist entry with optional alias and parameter overrides. */
export interface ModelAllowlistEntry {
  /** Display alias for this model (e.g. "Sonnet", "GPT"). */
  alias?: string;
  /** Per-model parameter overrides. */
  params?: Record<string, unknown>;
}

/** Custom model definition for non-catalog providers (Ollama, vLLM, LM Studio, etc.) */
export interface CustomModelDef {
  /** Model ID used in API calls. */
  id: string;
  /** Human-readable name. */
  name: string;
  /** Whether the model supports extended thinking / reasoning. */
  reasoning?: boolean;
  /** Supported input types. Default: ["text"] */
  input?: ("text" | "image")[];
  /** Cost per million tokens. Default: all zeros (free/local). */
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Context window size in tokens. Default: 200000 */
  contextWindow?: number;
  /** Max output tokens. Default: 8192 */
  maxTokens?: number;
  /** Per-model compatibility flags (custom providers). */
  compat?: Record<string, unknown>;
}

export interface BrandingConfig {
  productName?: string;
  tagline?: string;
  logoUrl?: string;
  /** The logo in dark mode (falls back to logoUrl). */
  logoDarkUrl?: string;
  /** How the logo is shown: "box" (default) in a tile, "none" bare. */
  logoFrame?: "box" | "none";
}

/** A mode's design tokens (any subset): colours, fonts, radii (px), shadows, buttonGradient { from, to, angle }. See docs/appearance.md. */
export type AppearanceTokens = Record<string, string | number | { from: string; to: string; angle?: number }>;

/** A web font the dashboard loads: Google Fonts by family (and weights), or an https stylesheet on an allowed font host. */
export interface AppearanceWebFont {
  family: string;
  source: "google" | "url";
  url?: string;
  weights?: string;
}

/** The dashboard's default look for everyone (settings.appearance); a person may customize their own browser. */
export interface AppearanceConfig {
  theme?: "light" | "dark" | "system";
  palette?: "tide" | "lovable" | "chatgpt" | "claude" | "brutal" | "editorial" | "redline" | "cyber" | "mono";
  custom?: { enabled: boolean; derive?: boolean; light?: AppearanceTokens; dark?: AppearanceTokens };
  fonts?: AppearanceWebFont[];
  /**
   * The navigation sidebar everyone gets by default: "drill-in" (the default when unset: top-level
   * entries open their pages as a second level in the sidebar) or "classic" (every page in one list).
   * A person may still choose their own in the dashboard.
   */
  sidebarStyle?: SidebarStyle;
}

/** The dashboard's navigation sidebar style (settings.appearance.sidebarStyle). */
export type SidebarStyle = "classic" | "drill-in";

export interface PolpoSettings {
  maxRetries: number;
  workDir: string;
  logLevel: "quiet" | "normal" | "verbose";
  branding?: BrandingConfig;
  appearance?: AppearanceConfig;
  taskTimeout?: number;
  staleThreshold?: number;
  defaultRetryPolicy?: RetryPolicy;
  enableVolatileTeams?: boolean;
  /** Post-turn review of a chat's thread state (default true). */
  threadReview?: boolean;
  volatileCleanup?: "on_complete" | "manual";
  maxFixAttempts?: number;
  maxQuestionRounds?: number;
  maxResolutionAttempts?: number;
  autoCorrectExpectations?: boolean;
  /** Skills to load into the orchestrator's system prompt. Resolved against the orchestrator skill pool. */
  orchestratorSkills?: string[];
  /** Model for orchestrator LLM calls. Can be a string or a ModelConfig with fallbacks. */
  orchestratorModel?: string | ModelConfig;
  /** The orchestrator's display name (default "Polpo"). */
  orchestratorName?: string;
  imageModel?: string;
  /** Vision model for image analysis (image_analyze) when the agent's own model does not see images: "provider:model". */
  visionModel?: string;
  /** Decision model for decide(): "vercel-ai-gateway:typesafe-ai/jev" or the object form. */
  decisionModel?: import("./decision-types.js").DecisionModelSetting;
  /** Decisions: the policy without a decision model, the log's retention. */
  decisions?: import("./decision-types.js").DecisionSettings;
  /** Media: the image fallback model, the gateway key's vault entry, limits, the log's retention (imageModel is the model). */
  media?: import("./media-types.js").MediaSettings;
  modelAllowlist?: Record<string, ModelAllowlistEntry>;
  /** Global reasoning / deep thinking level. */
  reasoning?: ReasoningLevel;
  storage?: "file" | "sqlite";
  maxAssessmentRetries?: number;
  maxConcurrency?: number;
  approvalGates?: Array<Record<string, unknown>>;
  notifications?: Record<string, unknown>;
  escalationPolicy?: Record<string, unknown>;
  sla?: Record<string, unknown>;
  enableScheduler?: boolean;
  defaultQualityThreshold?: number;
  emailAllowedDomains?: string[];
  mcpToolAllowlist?: Record<string, string[]>;
  /** Where task outputs live: this server's disk (default) or a bucket of the storage registry. */
  outputs?: import("./outputs-types.js").OutputsSettings;
}

export type ProviderApi = "openai-completions" | "openai-responses" | "anthropic-messages" | "azure-openai-responses";

export interface ProviderAuthConfig {
  type: "none" | "bearer" | "x-api-key" | "header";
  headerName?: string;
  prefix?: string;
  envVar?: string;
}

export interface ProviderConfig {
  /** Display name (custom providers). */
  label?: string;
  /** Wizard preset the provider was created from. */
  preset?: string;
  /** Built-in provider proxied by this endpoint. */
  proxyFor?: string;
  baseUrl?: string;
  /** API compatibility mode for custom endpoints. */
  api?: ProviderApi;
  /** How the key is sent (key itself lives in the vault). */
  auth?: ProviderAuthConfig;
  /** Static, non-secret headers. */
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  allowPrivateNetwork?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  /** Custom model definitions for this provider. */
  models?: CustomModelDef[];
}

/** Custom provider as returned by /providers/custom (no secrets). */
export interface CustomProviderInfo extends ProviderConfig {
  id: string;
  hasKey: boolean;
  /** Last 4 chars of the stored key (long keys only). */
  keyHint?: string;
  secretHeaderNames: string[];
  envVar?: string;
  envKeyPresent: boolean;
  keySource?: "vault" | "env" | "none";
  configured: boolean;
  warnings?: string[];
}

export interface PolpoConfig {
  version: string;
  project: string;
  teams: Team[];
  tasks: Omit<Task, "status" | "retries" | "result" | "createdAt" | "updatedAt">[];
  settings: PolpoSettings;
  providers?: Record<string, ProviderConfig>;
}

export interface PolpoState {
  project: string;
  teams: Team[];
  tasks: Task[];
  processes: AgentProcess[];
  startedAt?: string;
  completedAt?: string;
}

export interface AddTeamRequest {
  name: string;
  description?: string;
}

// === API ===

export type ErrorCode =
  | "NOT_FOUND"
  | "INVALID_STATE"
  | "VALIDATION_ERROR"
  | "AUTH_REQUIRED"
  | "FORBIDDEN"
  | "CONFLICT"
  /** A deploy the agent's required suites blocked (details: { status, gate, entry }). */
  | "GATE_BLOCKED"
  /** A computer has tasks or sessions running on it: stop/restart need force (details: { busy: ComputerBusy }). */
  | "COMPUTER_BUSY"
  | "INTERNAL_ERROR";

export interface ApiResponse<T> {
  ok: true;
  data: T;
}

export interface ApiError {
  ok: false;
  error: string;
  code: ErrorCode;
  details?: unknown;
}

export type ApiResult<T> = ApiResponse<T> | ApiError;

// === Request DTOs ===

export interface CreateTaskRequest {
  title: string;
  description: string;
  assignTo: string;
  /** The task level of the outputs cascade (absent: inherit). */
  outputStorage?: import("./outputs-types.js").OutputStorageChoice;
  /** Create task as draft (won't be picked up until queued). Default: false. */
  draft?: boolean;
  expectations?: TaskExpectation[];
  expectedOutcomes?: ExpectedOutcome[];
  dependsOn?: string[];
  group?: string;
  maxDuration?: number;
  retryPolicy?: RetryPolicy;
  notifications?: ScopedNotificationRules;
  sideEffects?: boolean;
  /** Narrow the run's tools (rejected with INVALID_TOOL_SCOPE if it asks for more than the agent has). */
  toolScope?: TaskToolScope;
  /** Where it runs: `{ computer: "<id>" }`, one of the agent's computers (else 400 INVALID_COMPUTER). */
  sandbox?: TaskSandbox;
  /** Reasoning effort and/or model for its runs over the agent's (else 400 INVALID_ENGINE_OVERRIDE). */
  engineOverride?: TaskEngineOverride;
}

export interface UpdateTaskRequest {
  /** The task level of the outputs cascade; null: inherit again (files already moved stay in the bucket). */
  outputStorage?: import("./outputs-types.js").OutputStorageChoice | null;
  description?: string;
  assignTo?: string;
  status?: TaskStatus;
  expectations?: TaskExpectation[];
  sideEffects?: boolean;
  /** Narrow the run's tools; null clears it (everything the agent has). */
  toolScope?: TaskToolScope | null;
  /** Where its next runs execute (`{ computer: "<id>" }`); null clears it (the agent's default computer). */
  sandbox?: TaskSandbox | null;
  /** Reasoning effort and/or model for its next runs (replaces the whole override); null clears it (the agent's). */
  engineOverride?: TaskEngineOverride | null;
  /** true: drop the engine override (same as engineOverride: null). */
  inheritEngine?: true;
}

export type TaskDirectionMode = "steer" | "follow_up" | "continue";
export type TaskDirectionStatus = "queued" | "delivered" | "applied" | "failed";

export interface TaskDirection {
  id: string;
  taskId: string;
  runId?: string;
  mode: TaskDirectionMode;
  message: string;
  status: TaskDirectionStatus;
  createdAt: string;
  deliveredAt?: string;
  appliedAt?: string;
  error?: string;
}

export interface SendTaskDirectionRequest {
  message: string;
  mode?: "auto" | TaskDirectionMode;
  confirmSideEffects?: boolean;
}

export interface SendTaskDirectionResult {
  action: TaskDirectionMode;
  direction: TaskDirection;
  /** A continuation of a task of a finished mission (completed or failed) reopens it: active while the task runs. */
  reopenedMission?: { id: string; name: string; prevStatus: MissionStatus };
}

export interface CreateMissionRequest {
  /** The mission level of the outputs cascade (absent: inherit). */
  outputStorage?: import("./outputs-types.js").OutputStorageChoice;
  data: string;
  prompt?: string;
  name?: string;
  status?: MissionStatus;
  notifications?: ScopedNotificationRules;
  /** Spending limit in USD for the whole mission. */
  budgetUsd?: number;
}

export interface UpdateMissionRequest {
  /** The mission level of the outputs cascade; null: inherit again. */
  outputStorage?: import("./outputs-types.js").OutputStorageChoice | null;
  data?: string;
  status?: MissionStatus;
  name?: string;
  endDate?: string | null;
  /** Spending limit in USD; null clears it. */
  budgetUsd?: number | null;
}

// === Atomic Mission Data Request DTOs ===

export interface AddMissionTaskRequest {
  title: string;
  description: string;
  assignTo?: string;
  dependsOn?: string[];
  expectations?: TaskExpectation[];
  expectedOutcomes?: ExpectedOutcome[];
  maxDuration?: number;
  retryPolicy?: RetryPolicy;
  notifications?: ScopedNotificationRules;
  sideEffects?: boolean;
  toolScope?: TaskToolScope;
  /** Reasoning effort and/or model for the task's runs (absent: its agent's). */
  engineOverride?: TaskEngineOverride;
}

export interface UpdateMissionTaskRequest {
  title?: string;
  description?: string;
  assignTo?: string;
  dependsOn?: string[];
  expectations?: TaskExpectation[];
  expectedOutcomes?: ExpectedOutcome[];
  maxDuration?: number;
  retryPolicy?: RetryPolicy;
  notifications?: ScopedNotificationRules;
  sideEffects?: boolean;
  toolScope?: TaskToolScope | null;
  /** null clears it (the agent's effort and model). */
  engineOverride?: TaskEngineOverride | null;
}

export interface ReorderMissionTasksRequest {
  titles: string[];
}

export interface AddMissionCheckpointRequest {
  name: string;
  afterTasks: string[];
  blocksTasks: string[];
  message?: string;
  notifyChannels?: string[];
}

export interface UpdateMissionCheckpointRequest {
  name?: string;
  afterTasks?: string[];
  blocksTasks?: string[];
  message?: string;
  notifyChannels?: string[];
}

export interface AddMissionDelayRequest {
  name: string;
  afterTasks: string[];
  blocksTasks: string[];
  duration: string;
  message?: string;
  notifyChannels?: string[];
}

export interface UpdateMissionDelayRequest {
  name?: string;
  afterTasks?: string[];
  blocksTasks?: string[];
  duration?: string;
  message?: string;
  notifyChannels?: string[];
}

export interface AddMissionQualityGateRequest {
  name: string;
  afterTasks: string[];
  blocksTasks: string[];
  minScore?: number;
  requireAllPassed?: boolean;
  condition?: string;
  notifyChannels?: string[];
}

export interface UpdateMissionQualityGateRequest {
  name?: string;
  afterTasks?: string[];
  blocksTasks?: string[];
  minScore?: number;
  requireAllPassed?: boolean;
  condition?: string;
  notifyChannels?: string[];
}

export interface AddMissionTeamMemberRequest {
  name: string;
  role?: string;
  model?: string;
  systemPrompt?: string;
  allowedTools?: string[];
}

export interface UpdateMissionTeamMemberRequest {
  name?: string;
  role?: string;
  model?: string;
  systemPrompt?: string;
  allowedTools?: string[];
}

export interface UpdateMissionNotificationsRequest {
  notifications: ScopedNotificationRules | null;
}

/** Communication lines between agents (ask_agent, message_agent, rooms). Polpo always talks to every agent. */
export type AgentLinesMode = "org" | "list" | "anyone" | "none";

export interface AgentTalksTo {
  /** org: its manager, direct reports and the extra agents; list: only the listed agents; anyone; none. */
  mode: AgentLinesMode;
  /** Extra agents (org) or the only agents (list). */
  agents?: string[];
  /** lines: refuse senders outside its own lines (default anyone). */
  acceptFrom?: "anyone" | "lines";
}

/** One agent's resolved lines (GET /agents/lines). */
export interface AgentLines {
  agent: string;
  mode: AgentLinesMode;
  /** false: no lines set (an agent from before the lines: it talks to anyone). */
  explicit: boolean;
  manager?: string;
  reports: string[];
  agents: string[];
  acceptFrom: "anyone" | "lines";
  reachable: string[];
}

/** The team's org chart and communication lines (GET /agents/lines). */
export interface AgentLinesChart {
  agents: AgentLines[];
  edges: Array<{ from: string; to: string; kind: "manager" | "report" | "extra" | "open" }>;
  unrestricted: string[];
}

export interface AddAgentRequest {
  name: string;
  /** The agent level of the outputs cascade (absent: inherit). */
  outputStorage?: import("./outputs-types.js").OutputStorageChoice;
  role?: string;
  model?: string;
  /** Its engine profile (Settings → Engines): a profile id, or { profile, params } with small overrides. Unset: the instance default. */
  engineProfile?: import("./engine-types.js").EngineSelection;
  allowedTools?: string[];
  systemPrompt?: string;
  skills?: string[];
  suggestions?: AgentSuggestion[];
  maxTurns?: number;
  /** Max concurrent tasks for this agent. */
  maxConcurrency?: number;
  /** MCP servers to connect to. */
  mcpServers?: Record<string, McpServerConfig>;
  /** Filesystem sandbox — directories the agent is allowed to access. */
  allowedPaths?: string[];
  /** Agent identity (display name, bio, avatar). */
  identity?: AgentIdentity;
  // NOTE: Vault credentials managed via encrypted store, not in API body.
  /** Org chart: who this agent reports to. */
  reportsTo?: string;
  /** Communication lines (omitted: { mode: "org" } for a new agent). */
  talksTo?: AgentTalksTo;
  runtime?: string;
  loops?: Record<string, LoopConfig>;
  pipeline?: Pipeline;
  /** Allowed email recipient domains (overrides global setting). */
  emailAllowedDomains?: string[];
  /** Notification channels it may post to with send_notification (also needs send_notification in allowedTools). */
  notifyChannels?: AgentNotifyChannels;
  /** send_notification messages per minute (default 5). */
  notifyRateLimit?: number;
  // Tool categories activated via allowedTools (e.g. ["browser_*", "email_*", "image_*", "video_*", "audio_*", "excel_*", "pdf_*", "docx_*", "search_*"])
}

export interface UpdateAgentRequest {
  voiceReplies?: "off" | "voice" | "always";
  /** null clears it. */
  voice?: AgentVoice | null;
  /** Realtime voice calls from the chat; null turns them off. */
  voiceCall?: AgentVoiceCall | null;
  /** null or "" clears it (Settings → Media). */
  imageModel?: string | null;
  /** The agent level of the outputs cascade; null: inherit again. */
  outputStorage?: import("./outputs-types.js").OutputStorageChoice | null;
  role?: string;
  model?: string;
  /** Its engine profile (a profile id, or { profile, params } with small overrides); null clears it (the instance default). */
  engineProfile?: import("./engine-types.js").EngineSelection | null;
  allowedTools?: string[];
  allowedPaths?: string[];
  systemPrompt?: string;
  skills?: string[];
  suggestions?: AgentSuggestion[];
  maxTurns?: number;
  maxConcurrency?: number;
  identity?: AgentIdentity;
  reportsTo?: string;
  /** Communication lines; null removes them (the agent talks to anyone). */
  talksTo?: AgentTalksTo | null;
  reasoning?: string;
  runtime?: string;
  loops?: Record<string, LoopConfig>;
  pipeline?: Pipeline;
  browserProfile?: string;
  /** Name of an egress proxy (settings.egressProxies) its browser goes out through. */
  browserEgress?: string;
  /** Headed browser (a visible window on its computer's display); false: headless. */
  browserHeaded?: boolean;
  /** Computers (settings.computers ids) it may use; "host" always. */
  computers?: string[];
  /** Its default machine for chats and tasks (a computer id, or "host"); "" clears it. */
  defaultComputer?: string;
  emailAllowedDomains?: string[];
  /** Notification channels it may post to with send_notification; null or [] removes them (no tool). */
  notifyChannels?: AgentNotifyChannels | null;
  /** send_notification messages per minute (default 5); null resets it. */
  notifyRateLimit?: number | null;
  /** Move agent to a different team. */
  team?: string;
  /**
   * Versioning: false keeps the change in the draft; true publishes it as a new version. Absent:
   * the instance setting decides (settings.agents.versioning.autoDeployApiUpdates, default: publish and deploy).
   */
  publish?: boolean;
  /** Publish and deploy the new version to production in the same call. */
  deploy?: boolean;
  bump?: AgentVersionBump;
  /** An explicit version number for the published version (above the latest). */
  version?: string;
  /** Release note of the published version. */
  note?: string;
}

// ── Agent versions ──

export type AgentVersionBump = "major" | "minor" | "patch";

export interface AgentFieldChange {
  field: string;
  kind: "added" | "removed" | "changed";
  before?: unknown;
  after?: unknown;
  /** Long text fields (system prompt): a unified line diff. */
  textDiff?: string;
}

/** A published, immutable snapshot of an agent's configuration. */
export interface AgentVersion {
  agent: string;
  version: string;
  /** The versioned configuration (GET …/versions/{version}; absent in lists). */
  config?: Partial<AgentConfig>;
  author: string;
  createdAt: string;
  note?: string;
  bump: AgentVersionBump | "custom" | "initial";
  previous?: string;
  changes: AgentFieldChange[];
  changedFields?: string[];
  /** Skill versions pinned at publish time (skill → version number). */
  skillVersions?: Record<string, number>;
  /** Lists: the version's latest deploy gate (✓ passed, ✗ blocked / failed, in verifica, override). */
  gate?: import("./agent-suite-types.js").AgentVersionGateStatus;
}

export interface AgentVersionState {
  agent: string;
  production?: string;
  pointers: Record<string, string>;
  latest?: string;
  versions: number;
  draft: {
    exists: boolean;
    hasChanges: boolean;
    /** The version the draft is based on (production's when it started). */
    baseVersion?: string;
    /** Production moved away from the draft's base: rebase or discard before publishing. */
    stale: boolean;
    warning?: string;
    updatedAt?: string;
    updatedBy?: string;
    changes: AgentFieldChange[];
    suggestedBump?: AgentVersionBump;
    nextVersion?: string;
  };
  /** Deploy gates: the suites that gate deploys, the deploy being verified now. */
  gate?: { requiredSuites: Array<{ id: string; name: string; onPublish: boolean; allowRealTools: boolean }>; pending?: import("./agent-suite-types.js").AgentDeployGate };
}

/** The versioning summary returned with an agent (GET/PATCH /agents/{name}). */
export interface AgentVersioningSummary {
  production?: string;
  latest?: string;
  pointers: Record<string, string>;
  versions: number;
  draft: { exists: boolean; hasChanges: boolean; changedFields: string[]; baseVersion?: string; stale?: boolean; warning?: string; updatedAt?: string; updatedBy?: string; suggestedBump?: AgentVersionBump; nextVersion?: string };
  /** PATCH only: what the update did. */
  mode?: "draft" | "publish" | "deploy";
  draftChanged?: boolean;
  published?: { version: string; bump: string; changedFields: string[] };
  deployed?: AgentDeployEntry;
  /** A deploy through the required suites: deployed, pending ("in verifica") or blocked (published, not deployed). */
  deployStatus?: "deployed" | "pending" | "blocked";
  deployMessage?: string;
  gate?: { id: string; status: string; version: string; progress: { done: number; total: number }; failed: string[]; suites: Array<{ suiteId: string; suiteName: string; status: string; runId?: string; reasons: string[] }> };
  /** Set when the deploy was not made: "Published as 1.3.0 but not deployed: …". */
  warning?: string;
  /** mode publish: the publish checks started. */
  check?: { id: string; status: string; version: string };
}

export interface AgentVersionList {
  state: AgentVersionState;
  /** Newest first, without their config. */
  versions: AgentVersion[];
}

export interface AgentVersionDiff {
  agent: string;
  from?: string;
  to: string;
  changes: AgentFieldChange[];
  /** git-style unified diff of the configuration (YAML, keys sorted, text as blocks). */
  unified: string;
  suggestedBump?: AgentVersionBump;
}

export interface AgentDeployEntry {
  id: string;
  agent: string;
  pointer: string;
  from?: string;
  to: string;
  /** blocked: the required suites stopped the deploy (production did not move). */
  action: "deploy" | "rollback" | "initial" | "blocked";
  actor: string;
  note?: string;
  at: string;
  diff?: AgentVersionDiff;
  /** The deploy gate that verified it (or blocked it, or was overridden). */
  gate?: import("./agent-suite-types.js").AgentDeployGateRef;
}

/**
 * A deploy request's outcome: deployed (the history entry, with its gate), or pending (the required
 * suites are running: production moves when they pass). A blocked deploy throws a PolpoApiError
 * with code GATE_BLOCKED (details: { status, gate, entry }).
 */
export type AgentDeployOutcome =
  | (AgentDeployEntry & { status: "deployed"; gate?: import("./agent-suite-types.js").AgentDeployGate | import("./agent-suite-types.js").AgentDeployGateRef; message?: string })
  | { status: "pending"; gate: import("./agent-suite-types.js").AgentDeployGate; message?: string };

export interface AgentPublishResult {
  version: AgentVersion;
  deploy?: AgentDeployEntry;
  /** deploy: true through the required suites. */
  deployStatus?: "deployed" | "pending" | "blocked";
  message?: string;
  gate?: import("./agent-suite-types.js").AgentDeployGate;
  /** Without deploy: the publish checks started (suites with gate.onPublish). */
  check?: import("./agent-suite-types.js").AgentDeployGate;
}

// ── Agent tests ──

export type AgentTestCheckId = "engine" | "tools" | "connectors" | "vault" | "skills" | "computer" | "channels" | "versioning" | "smoke";
/** pass ✓, warn ⚠, fail ✗; skip: nothing to check. */
export type AgentTestStatus = "pass" | "warn" | "fail" | "skip";
/** A one-click fix (POST /agents/{name}/tests/fix). */
export type AgentTestFixAction = { type: "grant-connector-access"; connector: string };

export interface AgentTestItem {
  label: string;
  status: AgentTestStatus;
  detail?: string;
  /** A link to the setting (href, a dashboard path) or a one-click action. */
  fix?: { label: string; href?: string; action?: AgentTestFixAction };
}

export interface AgentTestCheckResult {
  id: AgentTestCheckId;
  title: string;
  status: AgentTestStatus;
  summary: string;
  items: AgentTestItem[];
  durationMs: number;
  /** engine: model, latencyMs, engine; computer: status, canStart; smoke: ref, tools, latencyMs. */
  data?: Record<string, unknown>;
}

export interface AgentTestRun {
  id: string;
  agent: string;
  /** production, draft or a published version. */
  target: string;
  version?: string;
  startedAt: string;
  finishedAt: string;
  status: AgentTestStatus;
  checks: AgentTestCheckResult[];
  actor?: string;
}

export interface AgentTestRunRequest {
  /** Default: every check but smoke. */
  checks?: AgentTestCheckId[];
  /** production (default), draft, or a version like 1.2.0. */
  target?: string;
  /** Start a stopped remote computer to test it (it may cost). */
  startComputer?: boolean;
  smokePrompt?: string;
}

export interface UpdateSettingsRequest {
  /** Sandbox settings (see GET /sandbox); null removes them. */
  sandbox?: Record<string, unknown> | null;
  /** Context compaction settings; null removes them. */
  compaction?: Record<string, unknown> | null;
  orchestratorModel?: string | ModelConfig;
  /** The orchestrator's display name (default "Polpo"); in an update, null or "" restores the default. */
  orchestratorName?: string | null;
  imageModel?: string | null;
  /** The vision model for image analysis ("provider:model"); null removes it (the first connected vision model is used). */
  visionModel?: string | null;
  /** The decision model for decide(); null removes it. */
  decisionModel?: import("./decision-types.js").DecisionModelSetting | null;
  /** Decisions settings; null removes them. */
  decisions?: import("./decision-types.js").DecisionSettings | null;
  /** Media settings; null removes them. */
  media?: import("./media-types.js").MediaSettings | null;
  reasoning?: ReasoningLevel;
  branding?: BrandingConfig;
  /** The dashboard's default look; null removes it. */
  appearance?: AppearanceConfig | null;
  /** Where task outputs live; null removes it (back to this server's disk). */
  outputs?: import("./outputs-types.js").OutputsSettings | null;
  /** Notifications: the language of the default texts ("it" or "en"); null restores English. */
  notifications?: { language?: "it" | "en" | null };
}

// === SSE ===

export interface SSEEvent {
  id: string;
  event: string;
  data: unknown;
  timestamp: string;
}

// === Health ===

export interface HealthResponse {
  status: string;
  version: string;
  uptime: number;
}

// === Task Filters ===

export interface TaskFilters {
  /** Single status or comma-separated list (e.g. "pending,in_progress") */
  status?: TaskStatus | string;
  /** A group (mission name; the whole value matches even when it holds commas), or several comma-separated. */
  group?: string;
  /** The tasks of this mission (its id). Preferred over `group` for a mission's tasks. */
  missionId?: string;
  assignTo?: string;
}

/**
 * Page of tasks returned by {@link PolpoClient.getTasksPage}.
 * - `tasks` is `TaskSlim[]` when `slim: true` was passed, otherwise `Task[]`.
 * - `nextCursor` is the `updated_at` of the last item — pass it back as
 *   `cursor` to fetch the next page. `null` when there are no more pages.
 * - `hasMore` is true when the server has at least one more row beyond
 *   the requested limit.
 */
export interface TasksPageResponse<T = Task | TaskSlim> {
  tasks: T[];
  nextCursor: string | null;
  hasMore: boolean;
  /** Every task matching the filters (not just this page). With `counts: true`. */
  total?: number;
  /** Aggregates of every task matching the filters, computed server side. With `counts: true`. */
  counts?: TaskFacets;
}

/** How many tasks share one (status, group, assignTo, notReached) combination. */
export interface TaskFacetBucket {
  status: TaskStatus | string;
  /** null: the task has no group (no mission). */
  group: string | null;
  assignTo: string;
  /** A decision node left it out (always with status `done`). */
  notReached: boolean;
  count: number;
}

/**
 * Aggregates of every task matching a task list's filters (`counts: true` on
 * {@link PolpoClient.getTasksPage}). Show these, never counts of the loaded pages.
 *
 * `byStatus`, `notReached`, `byGroup`, `byAssignTo` and `buckets` leave the status filters
 * (`status`, `notReached`) out, so a status tab bar shows how many tasks each tab would list;
 * `total` applies every filter. Any grouping (by status, mission, agent, team, or two crossed)
 * is a sum over `buckets`.
 */
export interface TaskFacets {
  /** Tasks matching every filter, status included. */
  total: number;
  /** Tasks per status. `done` includes the not-reached ones. */
  byStatus: Record<string, number>;
  /** Done tasks a decision node left out. Tasks that ran: `byStatus.done - notReached`. */
  notReached: number;
  /** Tasks per group; "" is the tasks with no group. */
  byGroup: Record<string, number>;
  /** Tasks per agent. */
  byAssignTo: Record<string, number>;
  /** Every (status, group, assignTo, notReached) combination with its count. */
  buckets: TaskFacetBucket[];
}

/**
 * A cursor page of a list endpoint (`limit`/`cursor` query params): the rows under the
 * resource's key (`missions`, `sessions`, `approvals`, …), `nextCursor` (opaque: pass it back as
 * `cursor`; `null` on the last page) and `hasMore`.
 */
export type CursorPage<K extends string, T> = { [key in K]: T[] } & { nextCursor: string | null; hasMore: boolean };

/** `limit` (1–200) and `cursor` (the previous page's `nextCursor`; omit for the first page). */
export interface CursorPageRequest {
  limit?: number;
  cursor?: string | null;
}

/**
 * Entries of an append-only log read incrementally (task activity, log sessions): `cursor` is
 * opaque, pass it as `after` to get only what was logged since. `total` (every entry) comes with
 * a first load; `reset` means the cursor no longer applied and `entries` start over: replace, don't append.
 */
export interface LogTailPage<T> {
  entries: T[];
  cursor: string | null;
  hasMore: boolean;
  total?: number;
  reset?: boolean;
}

/** `tail` (the last N, initial load), `after` (a previous `cursor`: only newer), `limit` (page cap). */
export interface LogTailRequest {
  tail?: number;
  after?: string | null;
  limit?: number;
}

/** Slim agent of `/agents?summary=true` and `/agents/teams?summary=true`. */
export interface AgentSlim {
  name: string;
  role?: string;
  model?: string;
  team?: string;
  reportsTo?: string;
  talksTo?: unknown;
  volatile?: boolean;
  createdAt?: string;
  identity?: { displayName?: string; title?: string; avatar?: string; company?: string; email?: string };
  capabilities: { tools: number; skills: number; mcpServers: number };
}

/** GET /memory/agents: the shared memory and every agent's, previewed. */
export interface MemoryPreview {
  exists: boolean;
  length: number;
  preview: string;
}
export interface MemoryOverview {
  shared: MemoryPreview;
  agents: Array<MemoryPreview & { agent: string }>;
}

/** GET /counts. `tasksByStatus` with `{ byStatus: true }`. */
export interface Counts {
  tasks: number | null;
  missions: number | null;
  agents: number | null;
  tasksByStatus?: Record<string, number> | null;
}

export interface TasksPageRequest {
  /** Page size (default 50, max 500). */
  limit?: number;
  cursor?: string | null;
  q?: string;
  /** A status, or several (any of them). */
  status?: TaskStatus | string | ReadonlyArray<TaskStatus | string>;
  /** true: only the tasks a decision node left out; false: none of them. */
  notReached?: boolean;
  /** A group (mission name), or several (any of them). */
  group?: string | readonly string[];
  /** The tasks of this mission (its id). Preferred over `group` for a mission's tasks. */
  missionId?: string;
  /** An agent, or several (any of them). */
  assignTo?: string | readonly string[];
  /** Updated at or after: an ISO date/time or a duration back from now (`24h`, `7d`). */
  updatedSince?: string;
  /** Created at or after: an ISO date/time or a duration back from now (`24h`, `7d`). */
  createdSince?: string;
  /** Updated strictly before (a closed window's end): an ISO date/time or a duration back from now. */
  updatedBefore?: string;
  /** Created strictly before (a closed window's end): an ISO date/time or a duration back from now. */
  createdBefore?: string;
  slim?: boolean;
  /** Also return `total` and `counts` (aggregates of every matching task). Ask with the first page. */
  counts?: boolean;
}

// === Execution results ===

export interface ExecuteMissionResult {
  tasks: Task[];
  group: string;
}

export interface ResumeMissionResult {
  retried: number;
  pending: number;
}

// === Log types ===

export interface LogSession {
  sessionId: string;
  startedAt: string;
  entries: number;
}

export interface LogEntry {
  ts: string;
  event: string;
  data: unknown;
}

// === Run Activity types ===

/** A single entry from the per-run JSONL activity log. */
export interface RunActivityEntry {
  /** ISO timestamp (present on all entries except the header) */
  ts?: string;
  /** Event type: "spawning", "spawned", "activity", "sigterm", "done", "error" */
  event?: string;
  /** Transcript type: "stdout", "tool_use", "tool_result", "assistant", "error", "result" */
  type?: string;
  /** Agent output text (for stdout/assistant entries) */
  text?: string;
  /** Payload data (activity snapshot, lifecycle info, etc.) */
  data?: unknown;

  // ── tool_use fields ──
  /** Tool name (present on tool_use and tool_result entries) */
  tool?: string;
  /** Tool call ID (present on tool_use and tool_result entries) */
  toolId?: string;
  /** Tool input arguments (present on tool_use entries) */
  input?: Record<string, unknown>;

  // ── tool_result fields ──
  /** Tool output content (present on tool_result entries) */
  content?: string;
  /** Whether the tool call errored (present on tool_result entries) */
  isError?: boolean;

  /** Lifecycle / harness log line (type "log"; errors of type "error"). */
  message?: string;
  /** An agent harness's Polpo tool (it runs on the Polpo server, not in the runtime). */
  host?: boolean;
  /** Usage entries (type "usage"): the harness that reported them and the turn's tokens and cost. */
  harness?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  costUsd?: number;

  /** Present on the header line only */
  _run?: boolean;
  runId?: string;
  taskId?: string;
  agentName?: string;
  startedAt?: string;
  pid?: number;
}

// === Skill types ===

/** A discovered skill from the project skill pool. */
export interface SkillInfo {
  name: string;
  description: string;
  allowedTools?: string[];
  /** Where this skill was discovered from. */
  source: "project" | "global" | "polpo" | "claude" | "home";
  /** Absolute path to the skill directory. */
  path: string;
  /** Freeform tags for search and filtering (from skills-index.json). */
  tags?: string[];
  /** Macro-category for grouping (from skills-index.json). */
  category?: string;
}

/** Skill with full content loaded (returned by GET /skills/:name/content). */
export interface LoadedSkill extends SkillInfo {
  /** Full SKILL.md content (markdown body without frontmatter). */
  content: string;
  /** production (what agents run, the default) or draft (the skill's folder). */
  view?: "production" | "draft";
  /** The lifecycle state: production, latest, the draft. */
  versioning?: SkillVersionState;
}

/** Skill with agent assignment info (returned by GET /skills). */
export interface SkillWithAssignment extends SkillInfo {
  /** Agent names that have this skill assigned. */
  assignedTo: string[];
}

/** A single entry in the skills index file (.polpo/skills-index.json). */
export interface SkillIndexEntry {
  /** Freeform tags for search and filtering. */
  tags?: string[];
  /** Macro-category for grouping. */
  category?: string;
}

/** The full skills index: maps skill names to their index metadata. */
export type SkillIndex = Record<string, SkillIndexEntry>;

/** Which skill pool: the agents' skills or Polpo's (the orchestrator's) own. */
export type SkillPool = "agent" | "orchestrator";

/** A file of a skill folder (relative POSIX path) with its size in bytes. */
export interface SkillFileEntry {
  path: string;
  size: number;
}

/** The files of an installed skill (GET /skills/:name/files). */
export interface SkillFileList {
  name: string;
  source: SkillInfo["source"];
  files: SkillFileEntry[];
  /** More files exist than listed (the list stops at 2000). */
  truncated: boolean;
  totalBytes: number;
}

/**
 * How a skill version (or its draft) came to be. "external": found on disk (the skill before
 * versioning, or files changed outside Polpo); "publish": the draft published.
 */
export type SkillVersionSource = "create" | "upload" | "git" | "local" | "edit" | "restore" | "external" | "publish";

export type SkillVersionBump = "major" | "minor" | "patch";

/** One version of a skill: a copy of the whole folder at that time. */
export interface SkillVersion {
  /** Its storage number (1, 2, 3…). */
  version: number;
  /** Its semver ("1.3.0"). */
  semver?: string;
  createdAt: string;
  /** "person:<email>", an agent's name, "polpo", "mcp:<client>", "cli", "system:…" or "unknown". */
  author: string;
  source: SkillVersionSource;
  files: number;
  totalBytes: number;
  /** SKILL.md's frontmatter at that time. */
  name?: string;
  description?: string;
  /** The version a restore brought back. */
  restoredFrom?: number;
  hash: string;
  /** The release note. */
  note?: string;
  bump?: SkillVersionBump | "custom" | "initial" | "migration";
  /** The version it was edited from. */
  previous?: string;
  /** It holds files changed outside Polpo. */
  external?: boolean;
}

/** One step of a skill's lifecycle: a publish, rollback, discard or rebase, by whom and when. */
export interface SkillVersionEvent {
  id: string;
  action: "initial" | "migration" | "publish" | "rollback" | "discard" | "rebase";
  from?: string;
  fromVersion?: number;
  to?: string;
  toVersion?: number;
  actor: string;
  at: string;
  note?: string;
  /** Published in the same call as the change ("Applied directly"). */
  direct?: boolean;
}

/** A skill's lifecycle state (GET /skills/:name/versioning): production, latest and the draft. */
export interface SkillVersionState {
  skill: string;
  pool: SkillPool;
  scope: "project" | "global";
  /** The version agents run. */
  production?: { version: number; semver: string; createdAt: string; author: string; note?: string };
  /** The highest version. */
  latest?: string;
  versions: number;
  deleted?: boolean;
  draft: {
    /** The skill's folder differs from production. */
    exists: boolean;
    hasChanges: boolean;
    /** Files were changed outside Polpo (edited on disk). */
    external: boolean;
    baseVersion?: string;
    base?: number;
    /** Production moved away from the draft's base: rebase or discard before publishing. */
    stale: boolean;
    warning?: string;
    updatedAt?: string;
    updatedBy?: string;
    source?: SkillVersionSource;
    restoredFrom?: number;
    changes: Array<{ path: string; status: "added" | "removed" | "changed" }>;
    suggestedBump?: SkillVersionBump;
    nextVersion?: string;
  };
}

/** A skill's history (GET /skills/:name/versions), newest first. */
export interface SkillVersionList {
  name: string;
  pool: SkillPool;
  scope: "project" | "global";
  versions: SkillVersion[];
  /** Production's version number (absent for a deleted skill). */
  current?: number;
  /** Production's semver. */
  production?: string;
  latest?: string;
  /** The lifecycle state (the draft). */
  state?: SkillVersionState;
  /** Publishes, rollbacks, discards, newest first. */
  events?: SkillVersionEvent[];
  /** The skill was deleted: its history is kept until the grace period ends. */
  deletedAt?: string;
  deletedBy?: string;
  retention: { maxVersions: number; maxBytes: number; deletedDays: number };
}

/** The files of one version (GET /skills/:name/versions/:n/files). */
export interface SkillVersionFiles {
  name: string;
  version: SkillVersion;
  files: SkillFileEntry[];
  totalBytes: number;
  truncated: boolean;
}

/** One file that differs between two versions. */
export interface SkillFileDiff {
  path: string;
  status: "added" | "removed" | "changed";
  sizeA?: number;
  sizeB?: number;
  binary?: boolean;
  /** Unified diff from a to b (text files). */
  diff?: string;
  additions?: number;
  deletions?: number;
  /** No diff: the file is too large, or the diff was cut. */
  truncated?: boolean;
}

/** The diff of two sides of a skill (GET /skills/:name/diff, /versions/:a/diff/:b). */
export interface SkillVersionDiff {
  skill: string;
  /** "1.2.0", "draft", "v3". */
  from: string;
  to: string;
  /** The versions compared (absent for the draft). */
  a?: SkillVersion;
  b?: SkillVersion;
  files: SkillFileDiff[];
  unchanged: number;
  summary: { added: number; removed: number; changed: number };
}

/** A restore (POST /skills/:name/versions/:n/restore): published as a new version, or left in the draft. */
export interface SkillRestoreResult {
  name: string;
  restoredFrom: number;
  mode: "draft" | "publish";
  draft: boolean;
  /** The version published (publish mode, or a deleted skill brought back). */
  version?: SkillVersion;
  published?: string;
  state?: SkillVersionState;
}

/** A publish (POST /skills/:name/publish). */
export interface SkillPublishResult {
  name: string;
  version: SkillVersion;
  state?: SkillVersionState;
}

/** A rollback (POST /skills/:name/rollback). */
export interface SkillRollbackResult {
  name: string;
  from?: string;
  to: SkillVersion;
  /** The skill's folder followed production (it had no draft changes); false: the draft was kept and is stale. */
  folderReset: boolean;
  event: SkillVersionEvent;
  state?: SkillVersionState;
}

/** A skill found in an uploaded .skill / .zip archive. */
export interface SkillBundleSkill {
  /** Frontmatter name (or the folder name when missing). */
  name: string;
  /** Its folder in the archive ("" when SKILL.md is at the root). */
  folder: string;
  description: string;
  license?: string;
  compatibility?: string;
  allowedTools?: string[];
  metadata?: Record<string, unknown>;
  files: SkillFileEntry[];
  totalBytes: number;
  /** Block the install (a rename fixes name errors). */
  errors: string[];
  /** Deviations from the Agent Skills spec that do not block it. */
  warnings: string[];
  /** Whether the name is taken in each pool and scope. */
  exists: Record<SkillPool, { project: boolean; global: boolean }>;
}

/** The preview of an uploaded archive (POST /skills/upload?dryRun=1). */
export interface SkillBundlePreview {
  /** Install it with installSkillBundle within 30 minutes. */
  uploadId: string;
  archiveName?: string;
  skills: SkillBundleSkill[];
  /** Junk dropped (__MACOSX, .DS_Store…). */
  ignored: string[];
  warnings: string[];
  limits: { maxArchiveBytes: number; maxTotalBytes: number; maxFiles: number; maxFileBytes: number; maxPathLength: number };
}

/** How to install a skill bundle. */
export interface SkillBundleInstallOptions {
  pool?: SkillPool;
  /** The global pool (~/.polpo) instead of this project's. */
  global?: boolean;
  /** When a skill with the same name exists (default "fail"). */
  onConflict?: "fail" | "replace" | "skip";
  /** Only these skills of the archive. */
  skills?: string[];
  /** Archive name → name to install as. */
  renames?: Record<string, string>;
  /** Agents to assign the installed skills to (agent pool). */
  assignTo?: string[];
}

export interface SkillBundleInstallResult {
  installed: Array<{ name: string; from: string; path: string; replaced: boolean; files: number }>;
  skipped: Array<{ name: string; reason: string }>;
  errors: Array<{ name: string; error: string }>;
  assigned: Array<{ skill: string; agent: string }>;
  assignErrors?: string[];
}

// === Chat Session types ===

export interface ChatSession {
  id: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  /** Agent name when this session targets a specific agent (agent-direct mode). Absent for orchestrator sessions. */
  agent?: string;
  /** True when the user starred this session — surfaced in the sidebar "Starred" section. */
  starred?: boolean;
  /** Channel conversation the session belongs to (e.g. a Telegram group). */
  scope?: string;
  /** The channel a channel conversation comes from (telegram, whatsapp, whatsapp-business, slack...); none for web chats. */
  channel?: string;
  /** Set on a branch: the session it was forked from. */
  parentSessionId?: string;
  /** Set on a branch: the parent's message the branch starts after. */
  forkMessageId?: string;
}

/** A prompt waiting in a session's server-side queue. */
export interface ChatQueueItem {
  id: string;
  sessionId: string;
  content: string;
  createdAt: string;
  /** Set on a message that goes out next whatever auto-send says (a steer that missed its turn…). */
  steerId?: string;
}

export interface ChatQueueState {
  items: ChatQueueItem[];
  autoSend: boolean;
  /** Auto-send is held: the last turn errored, was stopped or waits for the user. */
  hold?: string;
}

/** Result of "send now" on a queued prompt. */
export type ChatQueueSendResult =
  | { mode: "steer"; turnId: string; steerId: string }
  | { mode: "turn"; turnId: string }
  | { mode: "scheduled" };

/** Result of steering a running turn. */
export interface SteerResult {
  id: string;
  turnId: string;
  /** pending: joins the turn at its next safe point; scheduled: the turn was over, it becomes the next message. */
  status: "pending" | "scheduled";
}

export interface ForkSessionResult {
  session: ChatSession;
  /** The turn answering the branch's last message, when it could start. */
  turnId: string | null;
  turnError?: string;
}

export interface ChatMessage {
  attachments?: Array<{ id: string; sessionId: string; messageId?: string; filename: string; mimeType: string; size: number; path: string; createdAt: string }>;
  id: string;
  role: "user" | "assistant";
  content: string;
  ts: string;
  /** Tool calls executed during this assistant message (only for role=assistant) */
  toolCalls?: ToolCallEvent[];
  /** Ordered assistant render timeline preserving text/reasoning/tool interleaving. */
  segments?: ChatMessageSegment[];
}

// === Chat Completions types (OpenAI-compatible) ===

/** A text content part. */
export interface TextContentPart {
  type: "text";
  text: string;
}

/** An image content part (data URL or HTTPS URL). */
export interface ImageUrlContentPart {
  type: "image_url";
  image_url: {
    url: string;
    detail?: "auto" | "low" | "high";
  };
}

export type ContentPart = TextContentPart | ImageUrlContentPart | { type: "file"; file: { filename: string; file_data: string } };

export interface ChatCompletionMessage {
  role: "system" | "user" | "assistant";
  /** Plain string or multimodal content parts (text + images). */
  content: string | ContentPart[];
}

export interface ChatCompletionRequest {
  messages: ChatCompletionMessage[];
  stream?: boolean;
  /** Polpo extension: target a specific project by ID. If omitted, uses the first registered project. */
  project?: string;
  /** Ignored — Polpo uses its configured orchestrator model. */
  model?: string;
  /** Session ID for conversation persistence. If omitted, server auto-selects or creates one. */
  sessionId?: string;
  /** Target a specific agent by name for direct conversation. Uses the agent's own model, system prompt, and coding tools. Omit to talk to the orchestrator (default). */
  agent?: string;
  /** A spoken turn of a voice call (agent mode, its voiceCall enabled): short plain-speech reply, the call's engine. */
  voice?: boolean;
}

export interface ChatCompletionChoice {
  index: number;
  message: { role: "assistant"; content: string };
  finish_reason: "stop" | "length" | "ask_user" | "mission_preview" | "vault_preview" | "vault_request" | "open_file" | "navigate_to" | "open_tab" | "set_design" | "widget_render" | "whatsapp_preview" | "email_preview";
  /** Present when finish_reason is "ask_user" — structured questions for the user. */
  ask_user?: AskUserPayload;
  /** Present when finish_reason is "mission_preview" — proposed mission for user review. */
  mission_preview?: MissionPreviewPayload;
  /** Present when finish_reason is "vault_preview" — proposed vault entry for user review. */
  vault_preview?: VaultPreviewPayload;
  /** Present when finish_reason is "vault_request" — a secure form the person fills: the values go to the vault, never to the model. */
  vault_request?: VaultRequestPayload;
  /** Present when finish_reason is "open_file" — file path to open in preview dialog. */
  open_file?: OpenFilePayload;
  /** Present when finish_reason is "navigate_to" — navigate the UI to a specific page. */
  navigate_to?: NavigateToPayload;
  /** Present when finish_reason is "open_tab" — open a URL in a new browser tab. */
  open_tab?: OpenTabPayload;
  /** Present when finish_reason is "set_design" — apply local appearance overrides. */
  set_design?: SetDesignPayload;
  /** Present when finish_reason is "widget_render" — render an inline HTML widget. */
  widget_render?: WidgetRenderPayload;
  /** Present when finish_reason is "whatsapp_preview" — proposed WhatsApp message awaiting user confirmation. */
  whatsapp_preview?: WhatsAppPreviewPayload;
  /** Present when finish_reason is "email_preview" — proposed email awaiting user confirmation. */
  email_preview?: EmailPreviewPayload;
}

export interface ChatCompletionResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: ChatCompletionChoice[];
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export interface ChatCompletionChunkDelta {
  role?: string;
  content?: string;
}

// === Tool Call streaming ===

export type ToolCallState = "preparing" | "calling" | "completed" | "error" | "interrupted";

export interface ToolCallProgress {
  message: string;
  taskId?: string;
  status?: string;
  elapsedMs?: number;
}

export type ChatMessageSegment =
  | { type: "text"; content: string }
  | { type: "thinking"; content: string }
  | { type: "tool"; toolId: string };

/** An image a tool returned in a chat (a connector's camera snapshot…), saved in the media log. */
export interface ToolCallImage {
  /** The media log entry (img_…): /media?image=<mediaId> on the dashboard. */
  mediaId: string;
  index: number;
  /** Its API path (GET, authenticated): client.mediaImageUrl(mediaId, index) builds a full URL. */
  url: string;
  mimeType: string;
}

export interface ToolCallEvent {
  /** Tool call ID from the LLM */
  id: string;
  /** Tool name (e.g. "create_task", "get_status") */
  name: string;
  /** Raw partial JSON arguments while the model is still generating the tool call. */
  argumentsText?: string;
  /** Tool input arguments (present when state is "calling") */
  arguments?: Record<string, unknown>;
  /** Tool execution result (present when state is "completed" or "error") */
  result?: string;
  /** Best-effort progress while a long-running tool remains in "calling" state. */
  progress?: ToolCallProgress;
  /** Current state of the tool call */
  state: ToolCallState;
  /** Images the tool returned (with the result), shown to the person. */
  images?: ToolCallImage[];
}

export interface ChatCompletionChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: ChatCompletionChunkDelta;
    finish_reason: string | null;
    /** Present when finish_reason is "ask_user" — structured questions for the user. */
    ask_user?: AskUserPayload;
    /** Present when finish_reason is "mission_preview" — proposed mission for user review. */
    mission_preview?: MissionPreviewPayload;
    /** Present when finish_reason is "vault_preview" — proposed vault entry for user review. */
    vault_preview?: VaultPreviewPayload;
    /** Present when finish_reason is "vault_request" — a secure form the person fills: the values go to the vault, never to the model. */
    vault_request?: VaultRequestPayload;
    /** Present when finish_reason is "open_file" — file path to open in preview dialog. */
    open_file?: OpenFilePayload;
    /** Present when finish_reason is "navigate_to" — navigate the UI to a specific page. */
    navigate_to?: NavigateToPayload;
    /** Present when finish_reason is "open_tab" — open a URL in a new browser tab. */
    open_tab?: OpenTabPayload;
    /** Present when finish_reason is "set_design" — apply local appearance overrides. */
    set_design?: SetDesignPayload;
    /** Present when finish_reason is "widget_render" — render an inline HTML widget. */
    widget_render?: WidgetRenderPayload;
    /** Present when finish_reason is "whatsapp_preview" — proposed WhatsApp message. */
    whatsapp_preview?: WhatsAppPreviewPayload;
    /** Present when finish_reason is "email_preview" — proposed email. */
    email_preview?: EmailPreviewPayload;
    /** Present when the server is executing a tool call. */
    tool_call?: ToolCallEvent;
    /** Present when the model is emitting thinking/reasoning tokens. */
    thinking?: string;
  }>;
}

// === Ask User (structured clarification questions) ===

export interface AskUserOption {
  label: string;
  description?: string;
}

export interface AskUserQuestion {
  /** Unique question key for matching answers */
  id: string;
  /** The full question text */
  question: string;
  /** Short label for compact display (max 30 chars) */
  header?: string;
  /** Pre-populated selectable options */
  options: AskUserOption[];
  /** Allow selecting multiple options (default: false) */
  multiple?: boolean;
  /** Show custom text input (default: true) */
  custom?: boolean;
}

export interface AskUserPayload {
  questions: AskUserQuestion[];
}

export interface AskUserAnswer {
  questionId: string;
  /** Labels of selected options */
  selected: string[];
  /** Custom text typed by user */
  customText?: string;
}

// === Mission Preview (interactive review before creation) ===

export interface MissionPreviewPayload {
  /** Proposed mission name */
  name: string;
  /** Parsed mission document (tasks, qualityGates, etc.) */
  data: unknown;
  /** Original user prompt that generated this mission */
  prompt?: string;
  /** Proposed spending limit in USD for the whole mission (create it with this budget) */
  budgetUsd?: number;
}

// === Vault Entry Metadata (safe listing — no secret values) ===

/** Vault entry types. "address": billing / shipping / invoicing data; "card": a payment card (masked everywhere after save). */
export type VaultEntryType = "smtp" | "imap" | "oauth" | "api_key" | "login" | "custom" | "address" | "card";

export type CardBrand = "visa" | "mastercard" | "amex" | "discover" | "diners" | "jcb" | "unionpay" | "maestro" | "unknown";

/** A payment card as every API shows it after save: never the number, never the CVV. */
export interface MaskedCardView {
  label?: string;
  brand: CardBrand;
  last4: string;
  /** "MM/YY". */
  expiry?: string;
  cardholder?: string;
  expired?: boolean;
  /** The address entry (service) used as billing address. */
  billingAddress?: string;
  /** "always": every payment asks a person; "threshold": amounts below autoApproveBelow go ahead alone. */
  approval: "always" | "threshold";
  autoApproveBelow?: { amount: number; currency: string };
}

/** An address entry's fields (low sensitivity: shown in full). Italian invoicing: vatNumber = P.IVA, taxCode = codice fiscale, pec, sdiCode. */
export interface VaultAddress {
  label?: string;
  fullName?: string;
  company?: string;
  line1?: string;
  line2?: string;
  postalCode?: string;
  city?: string;
  province?: string;
  /** ISO 3166 two-letter code. */
  country?: string;
  phone?: string;
  email?: string;
  vatNumber?: string;
  taxCode?: string;
  pec?: string;
  sdiCode?: string;
}

export type CardSpendOutcome = "pending" | "approved" | "filled" | "fill_failed" | "rejected" | "expired";

/** One payment attempt with a vault card (browser_autofill): never the number or CVV. */
export interface CardSpendRecord {
  id: string;
  at: string;
  updatedAt?: string;
  /** The agent that paid. */
  agent: string;
  /** The card's owner and vault entry. */
  owner: string;
  service: string;
  card: Pick<MaskedCardView, "brand" | "last4" | "label" | "expiry">;
  taskId?: string;
  missionId?: string;
  runId?: string;
  sessionId?: string;
  /** The page's origin (merchant) and title. */
  origin?: string;
  title?: string;
  amount?: number;
  currency?: string;
  reason?: string;
  approvalId?: string;
  approvedBy?: "auto" | "person";
  resolvedBy?: string;
  decisionReason?: string;
  outcome: CardSpendOutcome;
  /** Field keys typed (never values). */
  filled?: string[];
  error?: string;
}

export interface CardSpendQuery {
  agent?: string;
  owner?: string;
  service?: string;
  taskId?: string;
  outcome?: CardSpendOutcome;
  limit?: number;
}

export interface VaultEntryMeta {
  /** Service name (vault key, e.g. "gmail", "stripe") */
  service: string;
  /** Credential type */
  type: VaultEntryType;
  /** Human-readable label */
  label?: string;
  /** Logical mailbox account this entry belongs to. Same value across the
   *  SMTP and IMAP entries that form one mailbox. When null, falls back
   *  to `service` for grouping purposes. */
  account?: string;
  /** Other agent names allowed to use this credential. Empty/undefined →
   *  owner-private. Owner is implicit (the agent on the PK) and not listed. */
  allowedAgents?: string[];
  /** When the entry is inherited from another agent via `allowedAgents`,
   *  this carries the owner's name. Populated only by listVaultEntries when
   *  the row was shared; the UI uses it to render a read-only "shared from
   *  X" badge. NEVER stored — computed at read-time. */
  sharedFrom?: string;
  /** True when the entry is inherited (sharedFrom !== undefined). The UI
   *  uses this to gate edit/delete actions. */
  readOnly?: boolean;
  /** Credential field names (e.g. ["host", "port", "user", "pass"]) — values are NOT exposed */
  keys: string[];
  /** Who created the entry: an agent (vault_create_login) or a person. Absent on older entries. */
  createdBy?: VaultEntryProvenance;
  /** When it was created (ISO). */
  createdAt?: string;
  /** When its generated password was last rotated (ISO). */
  rotatedAt?: string;
  rotatedBy?: VaultEntryProvenance;
  /** Keys whose values Polpo generated (never shown to a model). */
  generated?: string[];
  /** type "card": its masked view (brand, last4, expiry, cardholder, approval rule). */
  card?: MaskedCardView;
  /** type "address": its fields. */
  address?: VaultAddress;
}

/** Who made or changed a vault entry (non-secret). */
export interface VaultEntryProvenance {
  kind: "agent" | "person";
  agent?: string;
  taskId?: string;
  sessionId?: string;
  runId?: string;
  /** kind "person": who, when known. */
  by?: string;
}

/** Options for a login whose password Polpo generates (POST /vault/entries/{agent}/{service}/generate). */
export interface GenerateVaultLoginRequest {
  username?: string;
  email?: string;
  url?: string;
  label?: string;
  /** 16–64, default 24. */
  length?: number;
  /** Default true. */
  symbols?: boolean;
  /** Replace the password of an existing login (keeps username, email, url). */
  rotate?: boolean;
}

/** The result: names and provenance only — never the password. */
export interface GenerateVaultLoginResult {
  agent: string;
  service: string;
  action: "created" | "rotated";
  keys: string[];
  label?: string;
  /** How the agent uses it, e.g. browser_fill { from_vault: "site.password" }. */
  fill: string;
  createdBy?: VaultEntryProvenance;
  createdAt?: string;
  rotatedAt?: string;
}

// === Auth Profile Metadata (safe — no tokens exposed) ===

export type AuthProfileStatus = "active" | "cooldown" | "billing_disabled" | "expired";
export type AuthProfileType = "oauth" | "api_key";

/** Metadata for a single auth profile — tokens are NEVER exposed. */
export interface AuthProfileMeta {
  id: string;
  type: AuthProfileType;
  email?: string;
  expires?: number;
  expired: boolean;
  hasRefresh: boolean;
  lastUsed?: string;
  createdAt: string;
  status: AuthProfileStatus;
  cooldownUntil?: number;
  disabledUntil?: number;
  lastErrorReason?: string;
  disabledReason?: string;
  errorCount?: number;
}

/** Per-provider auth health info. */
export interface ProviderAuthInfo {
  hasEnvKey: boolean;
  envVar?: string;
  profiles: AuthProfileMeta[];
  oauthAvailable: boolean;
  oauthProviderName?: string;
  oauthFlow?: string;
  /** Custom provider / gateway (polpo.json `providers`, non built-in id). */
  custom?: boolean;
  /** Custom providers: usable (key in vault / env, or keyless). */
  configured?: boolean;
  label?: string;
  keySource?: "vault" | "env" | "none";
  hasVaultKey?: boolean;
  keyHint?: string;
}

/** Full auth status response — all providers. */
export interface AuthStatusResponse {
  providers: Record<string, ProviderAuthInfo>;
}

// === Member preferences (per signed-in member, follow the person across devices) ===

/** Where the person was in the chat: the open chat, tabs and panels. */
export interface ChatNavigationPreferences {
  /** Thread open in the chat; null = a new, unsaved chat. */
  lastSessionId?: string | null;
  /** Group open in the chat (wins over lastSessionId), or null. */
  lastRoomId?: string | null;
  /** Agent picked for the new chat when lastSessionId is null. */
  lastAgent?: string | null;
  /** Thread ids open as tabs, left to right. */
  openTabs?: string[];
  /** Right-hand chat panel shown on other pages. */
  sidePanelOpen?: boolean;
  /** Thread list (session sidebar) shown next to the chat. */
  threadsOpen?: boolean;
  /** When the preferences were last written (set by the server). */
  updatedAt?: string;
}

/** How the chat history is shown: grouping, sorting, filters, manual order and custom groups. */
export interface ChatListPreferences {
  group?: "date" | "agent" | "channel" | "status" | "custom" | "none";
  sort?: "recent" | "name" | "manual";
  /** Channels shown ("web" for chats in Polpo); empty: all. */
  channels?: string[];
  /** Agents shown ("__orchestrator__" for Polpo); empty: all. */
  agents?: string[];
  status?: "all" | "running";
  kind?: "all" | "direct" | "groups";
  /** Chat ids in the person's own order (sort "manual"). */
  order?: string[];
  /** The person's own groups, in order. */
  groups?: Array<{ id: string; name: string }>;
  /** Chat id → custom group id. */
  groupOf?: Record<string, string>;
  updatedAt?: string;
}

export interface MemberPreferences {
  chatNavigation?: ChatNavigationPreferences;
  chatList?: ChatListPreferences;
}

export interface MemberPreferencesPatch {
  chatNavigation?: Omit<ChatNavigationPreferences, "updatedAt">;
  chatList?: Omit<ChatListPreferences, "updatedAt">;
}

export interface MemberPreferencesResponse {
  /** Signed-in member the preferences belong to; null when shared (no instance auth). */
  member: string | null;
  preferences: MemberPreferences;
}

// === Global search (GET /search) ===

/** What the global search finds. */
export type SearchType =
  | "chat" | "room" | "agent" | "task" | "mission" | "schedule" | "playbook" | "approval" | "artifact" | "file"
  | "data" | "connector" | "skill" | "memory" | "brain" | "computer" | "app" | "channel" | "member" | "event";

/** A matched range [start, end) in a shown string. */
export type SearchRange = [number, number];

export interface SearchResult {
  type: SearchType;
  id: string;
  title: string;
  /** Matched ranges in the title. */
  titleHighlights?: SearchRange[];
  subtitle?: string;
  /** The matching passage (secrets masked) and its matched ranges. */
  snippet?: { text: string; highlights: SearchRange[] };
  /** Dashboard route that opens the item. */
  url: string;
  updatedAt?: string;
  score: number;
  /** Type details: agent, status, messageId, author, role, columns, path… */
  meta?: Record<string, unknown>;
}

export interface SearchGroup {
  type: SearchType;
  label: string;
  /** Matches of this type (the group holds the best of them). */
  total: number;
  items: SearchResult[];
}

export interface SearchResponse {
  query: string;
  /** Milliseconds the search took on the server. */
  took: number;
  /** Types that did not answer in time (search again for them). */
  partial: SearchType[];
  groups: SearchGroup[];
  items: SearchResult[];
  nextCursor: string | null;
}

export interface SearchOptions {
  /** Only these types (default: all). */
  types?: SearchType[];
  /** Results per page (default 40, max 100). */
  limit?: number;
  /** Results per type when several types are searched (default 6). */
  perType?: number;
  cursor?: string | null;
  /** Abort a stale query (the person kept typing). */
  signal?: AbortSignal;
}

// === Ask the search (POST /search/ask) ===

/** A dashboard page the assistant may open. */
export interface SearchAskPage {
  id?: string;
  label: string;
  to: string;
  section?: string;
}

/** A palette command the assistant may run (view-only) or suggest (confirm: it changes data). */
export interface SearchAskCommand {
  id: string;
  label: string;
  hint?: string;
  argument?: boolean;
  confirm?: boolean;
}

/**
 * What to do after an answer. auto: true ones (navigation, view-only commands) the dashboard runs at
 * once; the others are buttons the person clicks (never run by the server).
 */
export type SearchAskIntent =
  | { kind: "navigate"; route: string; label: string; auto: boolean }
  | { kind: "open"; route: string; label: string; key: string; auto: boolean }
  | { kind: "command"; id: string; label: string; argument?: string; auto: boolean }
  | { kind: "handoff"; label: string; message: string; auto: false };

export interface SearchAskResult {
  answer: string;
  items: SearchResult[];
  intents: SearchAskIntent[];
  /** Answered without the model (an obvious "go to X"). */
  fastPath: boolean;
  rounds: number;
  usage?: {
    provider?: string; model?: string;
    inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; totalTokens: number; cost: number;
  };
}

export type SearchAskEvent =
  | { type: "status"; text: string }
  | { type: "delta"; text: string }
  | { type: "results"; items: SearchResult[] }
  | { type: "intent"; intent: SearchAskIntent }
  | { type: "done"; result: SearchAskResult }
  | { type: "error"; error: string; code?: string };

export interface SearchAskOptions {
  /** The page the person is on. */
  route?: string;
  /** The dashboard's pages (default: the server's list). */
  pages?: SearchAskPage[];
  /** The palette's commands the assistant may run or suggest. */
  commands?: SearchAskCommand[];
  /** Stream the answer: every event as it comes (text deltas, results, intents). */
  onEvent?: (event: SearchAskEvent) => void;
  signal?: AbortSignal;
}

// === Vault Preview (interactive credential review before saving) ===

/**
 * A secure credential form an agent asks for (tool request_vault_entry). It carries what to ask,
 * never a value: the person fills it, the client saves it with saveVaultEntry (POST /vault/entries)
 * and tells the agent only the entry's name and type (a card: brand and last 4 digits).
 */
export interface VaultRequestPayload {
  /** The agent whose vault receives the entry */
  agent: string;
  /** Suggested vault key (the person can change it) */
  service: string;
  /** What to ask for */
  type: VaultEntryType;
  label?: string;
  /** Why the agent needs it, shown on the form */
  reason?: string;
  /** type custom: the field names to ask for */
  fields?: string[];
}

export interface VaultPreviewPayload {
  /** Agent name */
  agent: string;
  /** Service name (vault key, e.g. "gmail", "stripe") */
  service: string;
  /** Credential type */
  type: VaultEntryType;
  /** Human-readable label */
  label?: string;
  /** Credential key-value pairs — user can edit before confirming */
  credentials: Record<string, string>;
}

// === Client-side tools (executed on the user's device, not the server) ===

export interface OpenFilePayload {
  /** File path relative to project root */
  path: string;
}

export interface NavigateToPayload {
  /** Target page: dashboard, tasks, task, missions, mission, agents, agent, skills, skill, files, app_preview, activity, chat, memory, settings */
  target: string;
  /** Entity ID for detail pages (task, mission) */
  id?: string;
  /** Entity name for detail pages (agent, skill) */
  name?: string;
  /** Directory path for files target */
  path?: string;
  /** File to highlight/select for files target */
  highlight?: string;
  /** Public preview URL for the app_preview target */
  url?: string;
}

/** Payload for open_tab — opens a URL in a new browser tab. */
export interface OpenTabPayload {
  /** The URL to open */
  url: string;
  /** Optional human-readable label */
  label?: string;
}

export interface DesignThemePayload {
  /** Primary color as 6-digit hex. */
  primary?: string;
  /** Secondary/accent color as 6-digit hex. */
  secondary?: string;
  /** Main text color as 6-digit hex. */
  text?: string;
  /** Roundedness in px, 0-24. */
  radius?: number;
  /** Any valid CSS font-family stack. */
  fontFamily?: string;
}

/** Payload for set_design — proposes local appearance overrides in the browser. */
export interface SetDesignPayload extends DesignThemePayload {
  /** Enable/disable appearance overrides. Defaults to true when an override value is present. */
  enabled?: boolean;
  /** Light-mode override values. */
  light?: DesignThemePayload;
  /** Dark-mode override values. */
  dark?: DesignThemePayload;
}

/** Payload for widget_render — display-only inline interactive HTML widget. */
export interface WidgetRenderPayload {
  /** Self-contained HTML to render inside a sandboxed iframe. */
  html: string;
  /** Optional title shown in the card header. Ignored if `chrome` is false. */
  title?: string | null;
  /** Brief alt text / a11y description. */
  description?: string | null;
  /** Show card chrome (border + header). Default true. */
  chrome?: boolean;
  /** Opt-in chunk-by-chunk live preview during stream. Default false. */
  stream?: boolean;
}

// === WhatsApp Preview (interactive approval gate before send) ===

/** Payload for whatsapp_preview — proposed outbound WhatsApp message. The
 *  user must explicitly confirm via the UI before the bridge actually
 *  sends. Confirm path: POST /api/v1/whatsapp/send (text) or
 *  POST /api/v1/whatsapp/send-file (media). */
export interface WhatsAppPreviewPayload {
  /** Discriminator: "text" → whatsapp_send, "file" → whatsapp_send_file. */
  kind: "text" | "file";
  /** Recipient phone, contact name, or JID — passed straight from the
   *  tool args. The REST endpoint will resolve it to a JID using the
   *  WhatsApp store contact map. */
  to: string;
  /** Text body (kind="text" only). */
  message?: string;
  /** Local file path (kind="file" only) — relative to the agent workdir
   *  unless absolute, sandboxed by allowedPaths at send time. */
  path?: string;
  /** Optional caption for image / video / document attachments. */
  caption?: string;
  /** Force the WhatsApp media kind. Default "auto" (sniffed from MIME). */
  mediaKind?: string;
  /** Override MIME type. */
  mimeType?: string;
  /** Override displayed filename for documents. */
  fileName?: string;
  /** Send as view-once (image/video only). */
  viewOnce?: boolean;
}

// === Email Preview (interactive approval gate before send) ===

/** Payload for email_preview — proposed outbound email. The user must
 *  explicitly confirm via the UI before SMTP fires. Confirm path:
 *  POST /api/v1/email/send. The REST handler re-validates
 *  emailAllowedDomains at send time. */
export interface EmailPreviewPayload {
  /** Recipient(s) — string or array of strings. */
  to: string | string[];
  /** Subject line. */
  subject: string;
  /** Body content (plain text or HTML). */
  body: string;
  /** Treat body as HTML (default: auto-detect from `<...>` markers). */
  html?: boolean;
  /** CC recipients. */
  cc?: string | string[];
  /** BCC recipients. */
  bcc?: string | string[];
  /** Sender override (otherwise resolved from vault / env). */
  from?: string;
  /** Reply-To override. */
  reply_to?: string;
  /** File attachments — paths sandboxed by allowedPaths at send time. */
  attachments?: Array<{ path: string; filename?: string }>;
}

// === Connectors (external apps over MCP; GET /connectors) ===

export type ConnectorStatus = "disconnected" | "connecting" | "connected" | "needs_auth" | "needs_reauth" | "error" | "disabled";
export type ConnectorToolPolicy = "allow" | "ask" | "off";

/**
 * A connector as the API shows it (secrets only say whether they are set). Several accounts of
 * the same catalog app have their own ids (gmail, gmail-2…), names and `account`.
 */
export interface Connector {
  /** Slug used in tool names (mcp__<id>__<tool>). */
  id: string;
  /** Display name; another account of an app says which ("Gmail – info@acme.com"). */
  name: string;
  /** The signed-in account (e.g. an email), when the sign-in revealed it. */
  account?: string;
  kind: "mcp";
  description?: string;
  /** "hosted": a custom MCP server Polpo hosts itself (see McpHostedServer). */
  transport: { type: "http" | "sse" | "stdio" | "hosted"; url?: string; command?: string; serverId?: string };
  auth: { type: "none" | "bearer" | "headers" | "oauth"; headerNames?: string[]; oauth?: { app?: string; scopes?: string[] } };
  /** Hosted servers: the version in production ("Hosted by Polpo · v1.2.0"). */
  hostedVersion?: string;
  /** Who may use it: agent names or "*", and Polpo itself. */
  access: { agents: string[] | "*"; polpo: boolean };
  /** Who it belongs to; missing = { kind: "org" }. An agent's own connector is only ever enabled for that agent. */
  scope?: ConnectorScope;
  /** scope "identity": the accounts the identities connected (no secrets: only which are set). */
  accounts?: ConnectorAccount[];
  /** scope "identity": how many accounts, and how many are connected. */
  accountSummary?: { total: number; connected: number };
  enabled: boolean;
  /** The catalog entry it came from (another account of the same app shares it). */
  catalogId?: string;
  toolPolicy?: Record<string, ConnectorToolPolicy>;
  createdAt: string;
  updatedAt?: string;
  /** A per-identity connector's comes from its accounts: "partial" when only some are connected. */
  status?: ConnectorStatus | "partial";
  lastError?: string;
  toolCount?: number;
  lastConnectedAt?: string;
  secrets?: { bearerToken: boolean; headers: string[]; clientSecret: boolean; values: string[]; oauth: { authorized: boolean; clientRegistered?: boolean; pending?: boolean } };
}

/**
 * Who a connector belongs to: the organization ("org": its access decides which agents use it), one
 * agent ("agent": only that agent can ever use it; access.agents is [agent] or [], never "*"), or
 * per identity ("identity": one connector for the app, each agent / person connects its own
 * accounts; `fallback` lets identities without one use the organization's shared account).
 */
export type ConnectorScope = { kind: "org" } | { kind: "agent"; agent: string } | { kind: "identity"; fallback?: boolean };

/**
 * Whose an account of a per-identity connector is: "agent:<name>", "person:<email>" (a member;
 * "person:_shared" without sign-in) or "org" (the fallback account).
 */
export type ConnectorIdentity = string;

/** One account of a per-identity connector (its credentials stay in the vault: only which are set). */
export interface ConnectorAccount {
  id: string;
  identity: ConnectorIdentity;
  /** "agent nina", "ada@acme.com", "the organization (fallback)". */
  identityLabel?: string;
  /** A person's account that is the signed-in caller's own. */
  isMe?: boolean;
  /** What its owner picks it by (`account: "sitoinchat"` on any of the connector's tools). */
  label: string;
  /** Its identity's default account. */
  default?: boolean;
  /** The signed-in account (e.g. an email), when known. */
  account?: string;
  /** The connector it was imported from. */
  importedFrom?: string;
  status?: ConnectorStatus;
  lastError?: string;
  toolCount?: number;
  lastConnectedAt?: string;
  createdAt: string;
  updatedAt?: string;
  secrets?: { bearerToken: boolean; headers: string[]; oauth: { authorized: boolean; pending?: boolean } };
}

/** POST /connectors/:id/accounts. Token-based apps take the account's token here (write-only). */
export interface ConnectorAccountCreateInput {
  /** "agent:<name>", "person:<email>", "org" (the fallback account) or "me" (the person calling). */
  identity: ConnectorIdentity | "me";
  label: string;
  default?: boolean;
  secrets?: { bearerToken?: string; headers?: Record<string, string> };
}

/** PATCH /connectors/:id/accounts/:account. */
export interface ConnectorAccountUpdateInput {
  label?: string;
  /** true makes it its identity's default. */
  default?: true;
  secrets?: { bearerToken?: string; headers?: Record<string, string> };
}

/** POST /connectors/:id/accounts/import: another connector of the same app becomes an account. */
export interface ConnectorAccountImportInput {
  from: string;
  /** Default: the source's owner (an agent's own connector). */
  identity?: ConnectorIdentity | "me";
  /** Default: the source's signed-in account, else its name. */
  label?: string;
  default?: boolean;
  /** false: turn the source off instead of deleting it (default true). */
  removeSource?: boolean;
}

/** POST /connectors/:id/convert: a new per-identity connector made from this one, which becomes its first account. */
export interface ConnectorConvertInput {
  /** Default: the catalog id, else the name, made unique. */
  id?: string;
  name?: string;
  /** Default: the source's owner (an agent's own connector). */
  identity?: ConnectorIdentity | "me";
  label?: string;
  fallback?: boolean;
  removeSource?: boolean;
}

export interface ConnectorAccountImportResult {
  account: ConnectorAccount;
  source: { id: string; removed: boolean; disabled: boolean };
  renamed: { from: string; to: string };
  connector: Connector;
}

/** POST /connectors (the fields an SDK caller sets; secrets are entered in the dashboard). */
export interface ConnectorCreateInput {
  catalogId?: string;
  url?: string;
  name?: string;
  id?: string;
  description?: string;
  transport?: { type: "http" | "sse" };
  auth?: { type: "none" | "bearer" | "headers" | "oauth" };
  access?: { agents?: string[] | "*"; polpo?: boolean };
  /** Default org. An agent's own: access defaults to that agent only, and Polpo off. */
  scope?: ConnectorScope;
  enabled?: boolean;
}

/** PATCH /connectors/:id: only the fields given change. scope org → agent drops the other agents (droppedAgents). */
export interface ConnectorUpdateInput {
  name?: string;
  description?: string;
  enabled?: boolean;
  access?: { agents?: string[] | "*"; polpo?: boolean };
  scope?: ConnectorScope;
  toolPolicy?: Record<string, ConnectorToolPolicy>;
}

export interface ConnectorTool {
  /** The server's tool name (as agent.connectorTools lists it), not mcp__… */
  name: string;
  title?: string;
  description?: string;
  policy: ConnectorToolPolicy;
}

// ── Computer provider webhooks (GET /computer-webhooks, /computer-webhooks/:provider/events) ──

export type ComputerWebhookProvider = "daytona" | "e2b";
export type ComputerWebhookOutcome = "accepted" | "ignored" | "rejected" | "error";

/** Deliveries a provider's webhooks counted before the event log existed (no detail is kept for them). */
export interface ComputerWebhookCountsBefore {
  received: number;
  ignored: number;
  rejected: number;
  errors: number;
  /** When the event log took over. */
  until: string;
}

/** A computer provider's webhook status (never a secret). */
export interface ComputerWebhookStatus {
  provider: ComputerWebhookProvider;
  label: string;
  /** "manual": the person adds the endpoint at the provider (Daytona); "api": Polpo registers it (E2B). */
  registration: "manual" | "api";
  secretSet: boolean;
  registered?: boolean;
  webhookId?: string;
  /** The URL the provider must call. */
  url?: string;
  /** This instance has computers on this provider. */
  inUse: boolean;
  lastEventAt?: string;
  lastEventType?: string;
  /** Deliveries that passed the signature check (the counts are the event log's: the last 200 deliveries kept). */
  received: number;
  rejected: number;
  ignored: number;
  /** Deliveries Polpo could not apply. */
  errors: number;
  /** Deliveries counted before the event log existed: totals only, with no entry in the log. */
  before?: ComputerWebhookCountsBefore;
  /** The last problem since the provider was configured. */
  lastError?: string;
  lastErrorAt?: string;
  state: "receiving" | "configured" | "not-configured";
  /** Configured, but no delivery ever arrived: what to expect. */
  waitingNote?: string;
}

/** One webhook delivery, as the provider's event log keeps it (without payload). */
export interface ComputerWebhookEventSummary {
  id: string;
  provider: string;
  receivedAt: string;
  outcome: ComputerWebhookOutcome;
  /** Why it was ignored or rejected, or what went wrong. */
  reason?: string;
  /** What Polpo answered the provider. */
  httpStatus: number;
  signature: "valid" | "invalid" | "missing" | "not-checked";
  eventType?: string;
  providerEventId?: string;
  deliveryId?: string;
  sandboxId?: string;
  snapshotName?: string;
  /** This instance's computer the event is about. */
  computerId?: string;
  /** The provider's states the event reports. */
  providerState?: { from?: string; to?: string };
  /** The computer's status in Polpo before and after Polpo applied the event. */
  statusChange?: { from?: string; to?: string; error?: string; appliedAt?: string };
  /** What Polpo did, in a line. */
  action?: string;
  events?: number;
  processingMs: number;
  bytes: number;
}

/** One webhook delivery with its redacted payload and safe headers. */
export interface ComputerWebhookEvent extends ComputerWebhookEventSummary {
  payload?: unknown;
  payloadTruncated?: boolean;
  headers?: Record<string, string>;
}

export interface ComputerWebhookEventPage {
  provider: string;
  events: ComputerWebhookEventSummary[];
  nextCursor?: string;
  total: number;
  counts: Record<ComputerWebhookOutcome, number>;
}

// ── Triggers (POST /hooks/{id}: forms and webhooks, with actions) ────

export type TriggerContentType = "json" | "form" | "multipart" | "text";
export type TriggerDeliveryStatus = "accepted" | "rejected" | "filtered" | "duplicate" | "rate_limited";
export type TriggerFilterOp = "equals" | "not_equals" | "contains" | "in" | "gte" | "lte" | "exists" | "not_exists";

export interface TriggerHmacConfig {
  header: string;
  algorithm: "sha256" | "sha1";
  encoding: "hex" | "base64";
  prefix?: string;
  timestampHeader?: string;
  toleranceSeconds?: number;
  /** {body} (default) or e.g. {timestamp}.{body} */
  signedPayload?: string;
  /** "standard-webhooks": webhook-id / webhook-timestamp / webhook-signature (v1,<base64>), whsec_ secret. */
  scheme?: "standard-webhooks";
}

export interface TriggerContract {
  contentTypes: TriggerContentType[];
  maxBodyBytes: number;
  maxFileBytes?: number;
  schema?: Record<string, unknown>;
}

export interface TriggerFilter {
  mode?: "all" | "any";
  conditions: Array<{ path: string; op: TriggerFilterOp; value?: unknown }>;
}

export interface Trigger {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  owner?: string;
  createdAt: string;
  updatedAt: string;
  auth: { secret: boolean; allowQueryToken?: boolean; hmac?: TriggerHmacConfig; ipAllowlist?: string[] };
  /** Generated secrets still valid: hints only, never the value. */
  secrets: Array<{ id: string; hint: string; createdAt: string; expiresAt?: string }>;
  hmacSecret?: { secretSet: boolean; previousUntil?: string };
  contract: TriggerContract;
  contractVersion: number;
  filter?: TriggerFilter;
  dedupe?: { key: string; ttlSeconds: number };
  rateLimitPerMinute: number;
  mapping?: Record<string, string>;
  retention: number;
  /** What runs on an accepted delivery, in order. */
  actions?: TriggerAction[];
  actionLimits?: TriggerActionLimits;
  /** POLPO_PUBLIC_URL + /hooks/{id} (the path when the public URL is unknown). */
  endpoint: string;
  path: string;
  stats: { counts: Record<TriggerDeliveryStatus, number>; total: number; lastDeliveryAt?: string; lastStatus?: TriggerDeliveryStatus };
}

/** create / update. null clears an optional part. */
export interface TriggerInput {
  id?: string;
  name?: string;
  description?: string | null;
  enabled?: boolean;
  owner?: string | null;
  auth?: { secret?: boolean; allowQueryToken?: boolean; hmac?: Partial<TriggerHmacConfig> | null; ipAllowlist?: string[] };
  contract?: Partial<Omit<TriggerContract, "schema">> & { schema?: Record<string, unknown> | null };
  contractNote?: string;
  filter?: TriggerFilter | null;
  dedupe?: { key: string; ttlSeconds?: number } | null;
  rateLimitPerMinute?: number;
  mapping?: Record<string, string> | null;
  retention?: number;
  /** Replaces the actions (in order; ids keep runs and {{steps.<id>}} stable); null or [] removes them. */
  actions?: TriggerActionInput[] | null;
  actionLimits?: TriggerActionLimits | null;
}

export type TriggerActionKind = "playbook" | "mission" | "task" | "agent" | "notify";
export type TriggerActionStatus = "queued" | "running" | "done" | "failed" | "skipped";
/** A delivery's actions as a whole (partial: some done, some failed). */
export type TriggerActionsStatus = TriggerActionStatus | "partial";

interface TriggerActionBase {
  /** Stable within the trigger; later actions read its outputs as {{steps.<id>.…}}. */
  id: string;
  kind: TriggerActionKind;
  enabled: boolean;
  name?: string;
  /** Retries after a failure (default 2; 0 for agent). */
  retries?: number;
  /** When this action fails, still run the later ones (default false: they are skipped). */
  continueOnError?: boolean;
}
/** Run a playbook; params are templates over body / headers / query / mapped / trigger / delivery / steps. */
export interface TriggerPlaybookAction extends TriggerActionBase { kind: "playbook"; playbook: string; params?: Record<string, string>; waitSeconds?: number }
/** Start a mission (id or name); variables run a copy with {{name}} replaced. */
export interface TriggerMissionAction extends TriggerActionBase { kind: "mission"; mission: string; variables?: Record<string, string>; waitSeconds?: number }
export interface TriggerTaskAction extends TriggerActionBase { kind: "task"; title: string; description: string; assignTo: string; waitSeconds?: number }
export interface TriggerDeliverTo { channel: string; chatId: string; threadId?: number; name?: string }
/** One turn of an agent (absent: Polpo). Instructions use only {{trigger.*}} / {{delivery.*}}: the payload follows as data. */
export interface TriggerAgentAction extends TriggerActionBase {
  kind: "agent"; agent?: string; instructions: string; data?: "mapped" | "body" | "both"; allowedTools?: string[]; maxSteps?: number; deliverTo?: TriggerDeliverTo;
}
export interface TriggerNotifyAction extends TriggerActionBase { kind: "notify"; channel: string; title?: string; body: string; severity?: "info" | "warning" | "critical" }
export type TriggerAction = TriggerPlaybookAction | TriggerMissionAction | TriggerTaskAction | TriggerAgentAction | TriggerNotifyAction;
/** An action as create / update take it (id and enabled optional). */
export type TriggerActionInput = TriggerAction extends infer A ? A extends TriggerAction ? Omit<A, "id" | "enabled"> & { id?: string; enabled?: boolean } : never : never;

export interface TriggerActionLimits {
  /** Deliveries whose actions run at once (default 2). */
  concurrency?: number;
  /** Actions started a minute (default 30) and a day (default 1000). */
  perMinute?: number;
  perDay?: number;
  /** What the agent actions may spend a day (USD). */
  agentDailyCostUsd?: number;
}

/** What an action created. */
export interface TriggerActionRefs {
  playbook?: string; missionId?: string; missionName?: string; copyOf?: string; taskId?: string; sessionId?: string; agent?: string; notificationId?: string; channel?: string;
}

export interface TriggerActionRun {
  actionId: string;
  kind: TriggerActionKind;
  name?: string;
  status: TriggerActionStatus;
  attempts: number;
  queuedAt: string;
  startedAt?: string;
  endedAt?: string;
  error?: string;
  /** Why it was skipped. */
  reason?: string;
  refs?: TriggerActionRefs;
  costUsd?: number;
  /** On a delivery (not in lists): what later actions read as {{steps.<id>.…}}. */
  outputs?: Record<string, unknown>;
}

/** Where a task, mission or chat session came from: a trigger's delivery. */
export interface WorkOrigin {
  kind: "trigger";
  triggerId: string;
  deliveryId: string;
  triggerName?: string;
  actionId?: string;
  depth?: number;
}

/** The actions rendered against a delivery (nothing runs). */
export interface TriggerActionPreview {
  deliveryId?: string;
  note?: string;
  actions: Array<{ actionId: string; kind: TriggerActionKind; rendered: Record<string, unknown>; error?: string }>;
}

export interface TriggerDeliverySummary {
  id: string;
  triggerId: string;
  receivedAt: string;
  status: TriggerDeliveryStatus;
  httpStatus: number;
  reasons: string[];
  errors?: string[];
  test?: boolean;
  ip?: string;
  auth?: { secret?: "header" | "bearer" | "query"; secretId?: string; hmac?: "current" | "previous" };
  contentType?: string;
  kind?: TriggerContentType;
  bytes: number;
  bodyTruncated?: boolean;
  mappingErrors?: string[];
  contractVersion: number;
  dedupeHash?: string;
  duplicateOf?: string;
  count?: number;
  /** Each action's run (without outputs in lists). */
  actions?: TriggerActionRun[];
  actionsStatus?: TriggerActionsStatus;
  /** The member the actions ran for (the trigger's owner). */
  actionsRequestedBy?: string;
  /** It arrived while another trigger's actions ran. */
  origin?: WorkOrigin;
}

export interface TriggerDelivery extends TriggerDeliverySummary {
  headers: Record<string, string>;
  query: Record<string, string | string[]>;
  body?: unknown;
  files?: Array<{ field: string; filename: string; contentType: string; size: number; sha256: string }>;
  mapped?: Record<string, unknown>;
  /** Earlier runs (re-runs), newest first. */
  previousActions?: Array<{ endedAt?: string; status?: TriggerActionsStatus; runs: TriggerActionRun[] }>;
}

export interface TriggerDeliveryPage {
  deliveries: TriggerDeliverySummary[];
  nextCursor?: string;
  total: number;
  counts: Record<TriggerDeliveryStatus, number>;
}

export interface TriggerSample {
  body: unknown;
  contentType?: TriggerContentType;
  headers?: Record<string, string>;
  query?: Record<string, string | string[]>;
  /** A test delivery: also run the trigger's actions (default: a test runs nothing). */
  runActions?: boolean;
}

export interface TriggerDraft {
  contract?: TriggerInput["contract"];
  filter?: TriggerFilter | null;
  dedupe?: TriggerInput["dedupe"];
  mapping?: Record<string, string> | null;
}

export interface TriggerDryRun {
  status: TriggerDeliveryStatus;
  reasons: string[];
  errors: string[];
  filterMatched: boolean;
  dedupeKey?: string;
  duplicateOf?: string;
  mapped?: Record<string, unknown>;
  mappingErrors?: string[];
  contractVersion: number;
  replayOf?: string;
}

export interface TriggerContractRevision {
  version: number;
  contract: TriggerContract;
  createdAt: string;
  by?: string;
  note?: string;
}

// ── WhatsApp Business (Meta Cloud API) ─────────────────────────────────

export type WaBizOutcome = "accepted" | "ignored" | "rejected" | "error";
export type WaBizSecretKind = "accessToken" | "appSecret" | "verifyToken";

/** A WhatsApp Business channel's status (never a secret's value). */
export interface WaBusinessStatus {
  channel: string;
  phoneNumberId?: string;
  wabaId?: string;
  graphApiVersion: string;
  audience: "customers" | "operators";
  agent?: string;
  /** The agent endpoint that answers instead of an agent. */
  endpoint?: string;
  inbound: boolean;
  secrets: Record<WaBizSecretKind, boolean>;
  state: "receiving" | "configured" | "not-configured";
  missing: string[];
  callbackUrl?: string;
  funnelCommand: string;
  note: string;
  lastEventAt?: string;
  lastError?: string;
  counts: Record<WaBizOutcome, number>;
  inbox: number;
  pendingApprovals: number;
  sentToday: number;
  limits: { businessInitiatedPerDay: number; perAgentPerDay: Record<string, number> };
  phone?: WaBusinessPhoneInfo;
  templates?: { count: number; approved: number; syncedAt: string };
  /** What this channel can do beyond text: media, catalog, payments, marketing messages, profile photo, shared app routes. */
  capabilities?: {
    media: { download: boolean; maxBytes: number };
    catalogId?: string;
    payments?: { market: "IN" | "BR" };
    marketingMessagesApi: boolean;
    profilePhoto: boolean;
    sharedRoutes: string[];
    /** Direct Send (utility messages without a template) is switched on. */
    directSend?: boolean;
  };
  lastAccountEvent?: { field: string; summary: string; at: string };
}

/** The phone number at Meta (after a test): quality rating, messaging tier, display name review. */
export interface WaBusinessPhoneInfo {
  id?: string;
  displayPhoneNumber?: string;
  verifiedName?: string;
  qualityRating?: string;
  messagingLimitTier?: string;
  nameStatus?: string;
  newNameStatus?: string;
  codeVerificationStatus?: string;
  throughput?: string;
  platformType?: string;
  accountMode?: string;
  officialBusinessAccount?: string;
  checkedAt: string;
}

export interface WaBusinessEventSummary {
  id: string;
  channel: string;
  receivedAt: string;
  outcome: WaBizOutcome;
  reason?: string;
  httpStatus: number;
  signature: "valid" | "invalid" | "missing" | "not-checked";
  eventType?: string;
  phoneNumberId?: string;
  messages?: number;
  statuses?: number;
  action?: string;
  processingMs: number;
  bytes: number;
}

export interface WaBusinessEvent extends WaBusinessEventSummary {
  /** Types, lengths and masked contacts: never message text. */
  items?: Array<{ kind: "message" | "status"; wamid?: string; type?: string; length?: number; status?: string; contact?: string; error?: string }>;
}

export interface WaBusinessEventPage {
  channel: string;
  events: WaBusinessEventSummary[];
  nextCursor?: string;
  total: number;
  counts: Record<WaBizOutcome, number>;
}

export interface WaBusinessContact {
  channel: string;
  /** The phone number (digits) or, for someone known only by their username, the business-scoped user id. */
  waId: string;
  /** Meta's business-scoped user id (BSUID). */
  userId?: string;
  /** The phone number, when the contact is kept under its BSUID and the number became known. */
  phone?: string;
  /** The person's WhatsApp username. */
  username?: string;
  /** A WhatsApp group the business created: the conversation is the group's. */
  group?: { subject?: string; description?: string; inviteLink?: string; joinApprovalMode?: "approval_required" | "auto_approve"; suspended?: boolean; deleted?: boolean };
  name?: string;
  lastInboundAt?: string;
  optIn: { at: string; source: string } | null;
  optOut: { at: string; keyword: string } | null;
  lastInboundWamid?: string;
  /** The contact stopped (or resumed) marketing messages from WhatsApp itself. */
  marketing?: { value: "stop" | "resume"; at: string };
  /** Blocked by the business: it can no longer write to the number. */
  blocked?: { at: string; by: string } | null;
  /** The answer to a call permission request. */
  callPermission?: { response: "accept" | "reject"; permanent?: boolean; expiresAt?: string; at: string };
  window?: { open: boolean; closesAt?: string };
  createdAt: string;
  updatedAt: string;
  thread?: WaBusinessThread;
  appReplyAt?: string;
  /** The conversation's latest message (the contacts list): preview, direction, status, when. */
  lastMessage?: WaBusinessLastMessage;
}

/** A conversation's latest message, as the inbox shows it. */
export interface WaBusinessLastMessage {
  id: string;
  direction: "in" | "out";
  /** text, template, interactive, image… */
  type: string;
  /** The text (at most 160 characters), a caption or a template's name. */
  preview?: string;
  /** image, audio, voice, video, document, sticker. */
  mediaKind?: string;
  status: string;
  /** Who sent it (an agent, "polpo", "operator"…). */
  sentBy?: string;
  at: string;
}

export type WaBizMediaKind = "image" | "audio" | "video" | "document" | "sticker";

/** A message's media: what Meta described, and the file kept with the message (download it with getWaBusinessMedia). */
export interface WaBizMedia {
  kind: WaBizMediaKind;
  mediaId?: string;
  link?: string;
  mimeType?: string;
  sha256?: string;
  size?: number;
  filename?: string;
  caption?: string;
  /** A voice note. */
  voice?: boolean;
  /** An animated sticker. */
  animated?: boolean;
  /** Kept locally (the media endpoint serves it). */
  stored?: string;
  /** Why it was not downloaded. */
  skipped?: string;
}

/** What a message quoted, and how it was forwarded. */
export interface WaBizContext {
  id?: string;
  forwarded?: boolean;
  frequentlyForwarded?: boolean;
  referredProduct?: { catalogId?: string; productRetailerId?: string };
}

/** A header of an interactive message (buttons, CTA URL, flow, order details). */
export type WaBizInteractiveHeader =
  | { type: "text"; text: string }
  | { type: "image" | "video" | "document"; link?: string; mediaId?: string; filename?: string };

/** A contact card shared in a message. */
export interface WaBizSharedContact {
  name: string;
  firstName?: string;
  lastName?: string;
  phones?: Array<{ phone: string; type?: string; waId?: string }>;
  emails?: Array<{ email: string; type?: string }>;
  company?: string;
  title?: string;
  urls?: Array<{ url: string; type?: string }>;
}

/** A line of an order (amounts in the currency's units). */
export interface WaBizOrderItem {
  retailerId?: string;
  name: string;
  amount: number;
  quantity: number;
  saleAmount?: number;
}

/**
 * Any free-form message (inside the 24-hour window). replyTo quotes a message (its wamid). Media go
 * by Meta media id, a public https link, or a file given next to the message (sendWaBusinessMessage).
 */
export type WaBizOutbound = { replyTo?: string } & (
  | { type: "text"; text: string; previewUrl?: boolean }
  | { type: "media"; kind: WaBizMediaKind; link?: string; mediaId?: string; caption?: string; filename?: string; voice?: boolean }
  | { type: "location"; latitude: number; longitude: number; name?: string; address?: string }
  | { type: "contacts"; contacts: WaBizSharedContact[] }
  | { type: "reaction"; messageId: string; emoji: string }
  | { type: "buttons"; body: string; header?: WaBizInteractiveHeader; footer?: string; buttons: Array<{ id: string; title: string }> }
  | { type: "list"; body: string; header?: string; footer?: string; button: string; sections: Array<{ title?: string; rows: Array<{ id: string; title: string; description?: string }> }> }
  | { type: "cta_url"; body: string; header?: WaBizInteractiveHeader; footer?: string; displayText: string; url: string }
  | {
    /** 2–10 cards scrolled sideways; every card a link button or the same number of quick replies. */
    type: "carousel"; body: string;
    cards: Array<{ header: { type: "image" | "video"; link?: string; mediaId?: string }; body?: string; url?: { displayText: string; url: string }; buttons?: Array<{ id: string; title: string }> }>;
  }
  | { type: "location_request"; body: string }
  /** Ask the person to share their phone number. */
  | { type: "request_contact_info"; body: string }
  | {
    type: "flow"; body: string; header?: WaBizInteractiveHeader; footer?: string; flowId?: string; flowName?: string; cta: string;
    flowToken?: string; mode?: "published" | "draft"; action?: "navigate" | "data_exchange"; screen?: string; data?: Record<string, unknown>;
  }
  | { type: "product"; catalogId?: string; productRetailerId: string; body?: string; footer?: string }
  | { type: "product_list"; catalogId?: string; header: string; body: string; footer?: string; sections: Array<{ title: string; productRetailerIds: string[] }> }
  | { type: "catalog"; body: string; footer?: string; thumbnailProductRetailerId?: string }
  | { type: "voice_call"; body: string; displayText?: string; ttlMinutes?: number; payload?: string }
  | { type: "call_permission_request"; body?: string }
  | { type: "address"; body: string; country: "IN"; values?: Record<string, string>; savedAddresses?: Array<Record<string, unknown>>; validationErrors?: Record<string, string> }
  | {
    type: "order_details"; body: string; header?: WaBizInteractiveHeader; footer?: string; referenceId: string;
    goods?: "digital-goods" | "physical-goods"; items: WaBizOrderItem[]; tax?: number; shipping?: number; discount?: number;
    catalogId?: string; expiresAt?: string; expirationText?: string; paymentSettings?: Array<Record<string, unknown>>;
  }
  | { type: "order_status"; body: string; referenceId: string; status: "pending" | "processing" | "partially-shipped" | "shipped" | "completed" | "canceled"; description?: string; payment?: { status: string; timestamp?: number } }
);

export type WaBizOutboundType = WaBizOutbound["type"];

/**
 * A template's parameters for every component: header (text, media, location), body (positional
 * in order, or named), buttons by index (quick reply payload, URL suffix, coupon code, flow token,
 * catalog action), carousel cards, the one-time code of an authentication template.
 */
export interface WaBizTemplateInput {
  header?:
    | { type: "text"; text: string }
    | { type: "image" | "video" | "document"; link?: string; mediaId?: string; filename?: string }
    | { type: "location"; latitude: number; longitude: number; name?: string; address?: string };
  body?: string[] | Record<string, string>;
  buttons?: Array<{ index: number; payload?: string; text?: string; couponCode?: string; flowToken?: string; flowActionData?: Record<string, unknown>; action?: Record<string, unknown> }>;
  /** Limited-time offer templates: when the offer ends (ISO time). */
  offerExpiresAt?: string;
  carousel?: Array<{
    header?: { type: "image" | "video"; link?: string; mediaId?: string };
    body?: string[] | Record<string, string>;
    buttons?: Array<{ index: number; payload?: string; text?: string }>;
  }>;
  /** Authentication templates: the one-time code. */
  otp?: string;
}

/** A file sent with a message or as the profile photo: base64 bytes (at most 20 MB). */
export interface WaBizFileInput {
  data: string;
  mimeType: string;
  filename: string;
}

export interface WaBusinessMessage {
  id: string;
  channel: string;
  waId: string;
  direction: "in" | "out";
  type: string;
  initiated?: "reply" | "business";
  sentBy?: string;
  template?: { name: string; language: string; category?: string };
  /** In a group: who wrote it. */
  participant?: { id: string; name?: string };
  text?: string;
  status: string;
  statuses: Array<{ status: string; at: string; error?: string }>;
  pricing?: { category?: string; type?: string; billable?: boolean; model?: string };
  error?: { code?: number; title?: string; detail?: string };
  pending?: { template: string; language: string; params: string[]; requestedBy: string; requestedAt: string; reason?: string; components?: WaBizTemplateInput };
  bodyLength?: number;
  /** Image, audio, voice note, video, document or sticker. */
  media?: WaBizMedia;
  /**
   * The structured content of the other types: a location, shared contacts, an interactive message
   * sent (the WaBizOutbound without replyTo) or a reply to one ({ reply: "button" | "list" | "flow" |
   * "address" | "call_permission" | "template_button", … }), an order, a payment, a template's
   * components ({ components: WaBizTemplateInput }).
   */
  content?: Record<string, unknown>;
  context?: WaBizContext;
  reactions?: Array<{ emoji: string; by: "contact" | "business"; at: string }>;
  edited?: { at: string };
  revoked?: { at: string };
  /** Ads that click to WhatsApp: where the conversation came from. */
  referral?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  /** Imported from the WhatsApp Business app's history. */
  imported?: boolean;
}

export interface WaBusinessConversation {
  contact: WaBusinessContact & { masked?: string };
  window: { open: boolean; closesAt?: string };
  optedOut: boolean;
  messages: WaBusinessMessage[];
}

export interface WaBusinessTemplate {
  id?: string;
  name: string;
  language: string;
  status: string;
  category: string;
  parameterFormat?: "POSITIONAL" | "NAMED";
  components: WaBusinessTemplateComponent[];
  /** Meta's quality score (GREEN, YELLOW, RED, UNKNOWN). */
  quality?: string;
  rejectedReason?: string;
}

export interface WaBusinessTemplateButton {
  type?: string;
  text?: string;
  url?: string;
  phone_number?: string;
  otp_type?: string;
  flow_id?: string;
  example?: unknown;
}

export interface WaBusinessTemplateComponent {
  type: string;
  format?: string;
  text?: string;
  buttons?: WaBusinessTemplateButton[];
  /** CAROUSEL: each card's components. */
  cards?: Array<{ components: WaBusinessTemplateComponent[] }>;
  example?: unknown;
  limited_time_offer?: { text?: string; has_expiration?: boolean };
  add_security_recommendation?: boolean;
  code_expiration_minutes?: number;
}

/** A template to create (Meta's shape; it goes to Meta's review). */
export interface WaBusinessTemplateDefinition {
  name: string;
  language: string;
  category: "UTILITY" | "MARKETING" | "AUTHENTICATION";
  components: Array<Record<string, unknown>>;
  parameterFormat?: "POSITIONAL" | "NAMED";
  allowCategoryChange?: boolean;
}

export type WaBusinessSendResult =
  | { status: "sent"; ids: string[] }
  | { status: "pending_approval"; id: string; note: string };

/** The business profile shown in WhatsApp (about ≤ 139, description ≤ 512, address ≤ 256, email ≤ 128, up to 2 websites, vertical). */
export interface WaBusinessProfile {
  about?: string;
  address?: string;
  description?: string;
  email?: string;
  profilePictureUrl?: string;
  websites?: string[];
  vertical?: string;
}

/** A WhatsApp group the business created (Groups API). */
export interface WaBusinessGroup {
  id: string;
  subject?: string;
  description?: string;
  createdAt?: string;
  suspended?: boolean;
  deleted?: boolean;
  participantCount?: number;
  participants?: Array<{ waId?: string; userId?: string; username?: string }>;
  joinApprovalMode?: string;
  inviteLink?: string;
  /** get only, groups with approval. */
  joinRequests?: WaBusinessGroupJoinRequest[];
}

/** Cart and catalog in the chat. */
export interface WaBusinessCommerce { cartEnabled: boolean; catalogVisible: boolean }

/** The WhatsApp Business app on the same number (coexistence) and its sync. */
export interface WaBusinessCoexistence {
  onBizApp: boolean;
  platformType?: string;
  pauseAgentMinutes: number;
  sync: {
    contacts?: { requestedAt?: string; requestId?: string; added: number; removed: number; lastAt?: string };
    history?: { requestedAt?: string; requestId?: string; phase?: number; progress?: number; messages: number; declined?: boolean; lastAt?: string };
  };
}

export type WaThreadRole = "ai_agent" | "ctwa" | "customer_service" | "escalation" | "marketing" | "utility";
export interface WaBusinessThread { owner: "us" | "other" | "idle"; role?: string; at: string; summary?: string }

/** The number's calling settings (Meta) and what Polpo does with incoming calls. */
export interface WaBusinessCallSettings {
  status?: "ENABLED" | "DISABLED";
  callIconVisibility?: "DEFAULT" | "DISABLE_ALL";
  callbackPermissionStatus?: "ENABLED" | "DISABLED";
  callHours?: {
    status?: "ENABLED" | "DISABLED";
    timezoneId?: string;
    weeklyOperatingHours?: Array<{ dayOfWeek: string; openTime: string; closeTime: string }>;
    holidaySchedule?: Array<{ date: string; startTime: string; endTime: string }>;
  };
  sip?: { status?: "ENABLED" | "DISABLED"; servers?: Array<{ hostname: string; port?: number; requestUriUserParams?: Record<string, string> }> };
  /** Read only (set in the channel's business.calling): ring, reject or forward. */
  onIncoming?: "ring" | "reject" | "forward";
  forwardUrl?: string;
}

export interface WaBusinessCallPermission {
  status: "no_permission" | "temporary" | "permanent" | string;
  expiresAt?: string;
  actions: Array<{ action: string; canPerform: boolean; limits: Array<{ period: string; max: number; used: number; resetsAt?: string }> }>;
}

export interface WaBusinessGroupJoinRequest { id: string; waId?: string; userId?: string; username?: string; createdAt?: string }

export type WaFlowCategory = "SIGN_UP" | "SIGN_IN" | "APPOINTMENT_BOOKING" | "LEAD_GENERATION" | "CONTACT_US" | "CUSTOMER_SUPPORT" | "SURVEY" | "OTHER";

export interface WaFlowValidationError {
  error: string;
  message: string;
  line?: number;
  column?: number;
  pointers?: string[];
}

/** A WhatsApp Flow: a multi-screen form people fill in inside WhatsApp. */
export interface WaBusinessFlow {
  id: string;
  name: string;
  status: "DRAFT" | "PUBLISHED" | "DEPRECATED" | "BLOCKED" | "THROTTLED" | string;
  categories: string[];
  validationErrors: WaFlowValidationError[];
  jsonVersion?: string;
  dataApiVersion?: string;
  /** Where Meta sends the flow's data requests. */
  endpointUri?: string;
  preview?: { url: string; expiresAt?: string };
  health?: string;
  /** get only: the Flow JSON. */
  flowJson?: string;
}

/** The flows' data endpoint encryption. */
export interface WaBusinessFlowEncryption {
  privateKeyStored: boolean;
  publicKeyAtMeta: boolean;
  signatureStatus?: string;
  endpointBase?: string;
}

/** The number's WhatsApp username: approved (live) or reserved. */
export interface WaBusinessUsername {
  username?: string;
  status?: "approved" | "reserved" | string;
}

/** What people see when they open the chat: ice breakers, / commands, the welcome message. */
export interface WaBusinessAutomation {
  /** On: the agent greets whoever opens the chat for the first time (Meta does not give it back: known only after setting it). */
  welcomeMessage?: boolean;
  /** Up to 4, ≤ 80 characters, no emojis. */
  prompts: string[];
  /** Up to 30: name ≤ 32 without the slash, description ≤ 256. */
  commands: Array<{ name: string; description: string }>;
}

/** A QR code / short link opening the chat with a message typed. */
export interface WaBusinessQrCode {
  code: string;
  prefilledMessage: string;
  /** https://wa.me/message/<code> */
  deepLinkUrl: string;
  /** Only in the create response. */
  qrImageUrl?: string;
}

export interface WaBusinessBlockResult {
  done: string[];
  failed: Array<{ user: string; error: string }>;
}

export type WaBusinessAnalyticsKind = "messages" | "pricing" | "templates";

/** Analytics query: start / end in Unix seconds. */
export interface WaBusinessAnalyticsQuery {
  kind: WaBusinessAnalyticsKind;
  start: number;
  end: number;
  /** messages: HALF_HOUR, DAY, MONTH; pricing: DAILY, HALF_HOUR, MONTHLY; templates: DAILY. */
  granularity?: string;
  /** templates: up to 10 template ids. */
  templateIds?: string[];
  /** pricing: COUNTRY, PHONE, PRICING_CATEGORY, PRICING_TYPE, TIER. */
  dimensions?: string[];
}

export type WaBusinessPhoneAction =
  | { action: "register"; pin: string }
  | { action: "deregister" }
  | { action: "set_pin"; pin: string }
  | { action: "request_code"; method?: "SMS" | "VOICE"; language?: string }
  | { action: "verify_code"; code: string }
  | { action: "subscribe_app" };

/** This number's callback at Meta: the one here, and what Meta has (app, number override, account). */
export interface WaBusinessWebhookOverride {
  callbackUrl?: string;
  current: { application?: string; phoneNumber?: string; whatsappBusinessAccount?: string };
}

/** An account-level update from Meta (quality, tier, name review, templates, capabilities, alerts). */
export interface WaBusinessAccountEvent {
  id: string;
  channel: string;
  field: string;
  at: string;
  summary: string;
  value: Record<string, unknown>;
}

/** The "channel:wabiz-event" payload: a flow completed, an order, a payment, a reply, a reaction, an account update… */
export interface WaBusinessLiveEvent {
  channel: string;
  kind: string;
  contact?: string;
  messageId?: string;
  data: Record<string, unknown>;
}


// ── Hosted MCP servers ─────────────────────────────────────────────────

/** A vault reference: an entry (owner + service) and one credential field. Never a value. */
export interface McpSecretRef { owner: string; service: string; key: string }

export type McpServerAuth =
  | { type: "none" }
  | { type: "bearer"; secret: string }
  | { type: "header"; header: string; secret: string; prefix?: string }
  | { type: "query"; param: string; secret: string }
  | { type: "basic"; usernameSecret: string; passwordSecret: string }
  | { type: "oauth2_client_credentials"; tokenUrl: string; clientIdSecret: string; clientSecretSecret: string; scopes?: string[] }
  | McpServerOAuthAccountAuth;

/** A person's account connected with the OAuth authorization-code grant (Etsy, eBay): see startMcpServerOAuth. */
export interface McpServerOAuthAccountAuth {
  type: "oauth2_authorization_code";
  authorizeUrl: string;
  tokenUrl: string;
  clientIdSecret: string;
  clientSecretSecret?: string;
  /** Written by the connect flow (never typed). */
  refreshTokenSecret: string;
  scopes?: string[];
  clientAuth?: "basic" | "body";
  pkce?: boolean;
  scopesOnRefresh?: boolean;
  /** The redirect_uri sent to the provider when it is not the callback URL (eBay: `{{settings.ru_name}}`). */
  redirectUri?: string;
  authorizeParams?: Record<string, string>;
  /** Tools that run with an application token (no account needed). */
  appToken?: { scopes?: string[]; tools: string[] };
}

/** Where a hosted server's connected account stands. */
export interface McpServerAccountStatus {
  connected: boolean;
  /** The app's client id (and secret) are saved. */
  clientReady: boolean;
  refreshTokenSecret: string;
  scopes: string[];
  /** Permissions this version's tools need that the connected account did not give: connect it again. */
  missingScopes?: string[];
  appTokenTools?: string[];
  /** The URL to register in the provider's app (Etsy: callback URL; eBay: the RuName's accepted URL). */
  callbackUrl?: string;
  connectedAt?: string;
  connectedBy?: string;
  scope?: string;
}

export interface McpServerTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  requiresApproval?: boolean;
  publicCallable?: boolean;
  kind: "http" | "code";
  http?: {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; url: string; headers?: Record<string, string>; query?: Record<string, string>; body?: unknown;
    bodyType?: "json" | "form" | "multipart";
    /** multipart: the file parts by form field (base64 or a public https URL, as templates on the input). */
    files?: Record<string, { base64?: string; url?: string; filename?: string; accept?: string[]; maxBytes?: number }>;
    response?: {
      pick?: string; flatten?: { children: string; name?: string; as?: string }; fields?: string[]; maxChars?: number;
      filters?: Array<{ path: string; input?: string; value?: string | number | boolean; match?: "equals" | "contains" | "in" | "gte" | "lte" }>;
      page?: { offsetInput?: string; limitInput?: string; defaultLimit?: number; maxLimit?: number };
      aggregates?: Record<string, { path: string; op: "count" | "unique" | "min" | "max" | "sum" | "value" }>;
    };
    pagination?: { style: "offset" | "cursor" | "page"; param?: string; sizeParam?: string; nextPath?: string; totalPath?: string };
    errors?: Array<{ status?: number | "4xx" | "5xx"; match?: string; message: string }>; retries?: number;
  };
  code?: { source: string };
  uiResource?: string;
  /** The server's scoped defaults this tool gets (spec.scopes). */
  scopes?: string[];
}

/** A non-secret setting a hosted server declares (`{{settings.key}}` in its tools). */
export interface McpServerSettingField {
  key: string; label: string; type: "string" | "number" | "enum" | "boolean";
  help?: string; required?: boolean; default?: string | number | boolean; options?: string[]; pattern?: string; min?: number; max?: number;
  /** Filled by itself from this read-only tool's result field once the account is connected (when empty). */
  fromAccount?: { tool: string; field: string };
}

export interface McpServerSpec {
  name: string;
  description?: string;
  icon?: string;
  baseUrl?: string;
  allowedDomains: string[];
  secrets: Record<string, McpSecretRef>;
  auth: McpServerAuth;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  scopes?: Record<string, { description?: string; headers?: Record<string, string>; query?: Record<string, string> }>;
  settingsSchema?: McpServerSettingField[];
  limits?: Partial<Record<"timeoutMs" | "maxResponseBytes" | "maxResultChars" | "retries" | "memoryMb" | "concurrency" | "idleMs" | "depsMaxMb", number>>;
  dependencies?: Record<string, string>;
  tools: McpServerTool[];
  resources?: Array<{ uri: string; name: string; description?: string; mimeType: string; text: string }>;
}

export interface McpServerSummary {
  id: string;
  name: string;
  description?: string;
  icon?: string;
  visibility: "private" | "public";
  disabled?: boolean;
  onTestFailure?: "warn" | "block";
  rateLimits?: { perIpPerMinute: number; globalPerMinute: number };
  connectorId?: string;
  template?: string;
  /** The template revision production was published from. */
  templateRevision?: number;
  /** Values of the spec's settingsSchema. */
  settings?: Record<string, string | number | boolean>;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  toolCount: number;
  production?: string;
  latest?: string;
  versionCount: number;
  draftChanged: boolean;
  pendingApprovals: number;
  /** Public servers: POLPO_PUBLIC_URL/mcp/servers/<id>. */
  publicUrl?: string;
  /** The public URL answers only calls with one of the access keys (on by itself with the first key). */
  requireKey?: boolean;
  /** "approval": keyed clients may also call the write tools, each call waiting for a person's approval. */
  publicWrites?: "approval" | "off";
  /** The public URL's access keys (never the keys themselves). */
  accessKeys?: McpServerAccessKey[];
}

/** One client's access key to a hosted server's public URL: only its prefix is ever shown again. */
export interface McpServerAccessKey {
  id: string;
  /** The client it is for ("Claude Desktop", "ChatGPT negozio"). */
  name: string;
  /** The key's first characters (pmk_ab12…), to recognise it. */
  prefix: string;
  createdAt: string;
  createdBy?: string;
  lastUsedAt?: string;
}

export interface McpServerTestCase { id: string; name?: string; tool: string; input: Record<string, unknown>; expect?: "ok" | "error"; contains?: string }

export interface McpHostedServer extends McpServerSummary {
  draft: { spec: McpServerSpec; baseVersion?: string; updatedAt: string; updatedBy: string; problems: string[]; stale?: boolean } | null;
  productionSpec?: McpServerSpec;
  /** Which declared secrets are set in the vault (never their values). */
  secrets: Record<string, boolean>;
  tests: McpServerTestCase[];
  rateLimits: { perIpPerMinute: number; globalPerMinute: number };
  /** The settings the deployed (else draft) spec declares and what tools see (defaults applied). */
  settingsSchema: McpServerSettingField[];
  effectiveSettings: Record<string, string | number | boolean>;
  /** Made from a ready-made template: its revisions and the vendor's instructions per secret. */
  templateInfo?: {
    id: string; name: string; latestRevision: number; installedRevision?: number; docs: string;
    secrets: Record<string, McpServerTemplateSecret>; maturity: { testedWithLiveApi: boolean; note?: string };
  };
  /** A server that works on a person's account (auth oauth2_authorization_code). */
  account?: McpServerAccountStatus;
}

/** A credential a template needs, with the vendor's instructions (never a value). */
export interface McpServerTemplateSecret { label: string; howTo: string; url?: string; scopes?: string[]; recommendation?: string }

export type McpServerTemplateStatus = "available" | "draft" | "installed" | "update_available";

/** A ready-made hosted connector and where it stands on this instance. */
export interface McpServerTemplateInfo {
  id: string; name: string; vendor: string; category: string; description: string; icon?: string; docs: string; setup: string;
  revision: number; changelog: Array<{ revision: number; note: string }>; maturity: { testedWithLiveApi: boolean; note?: string };
  /** `account`: filled by connecting the account (never typed). */
  secrets: Array<McpServerTemplateSecret & { name: string; vault: McpSecretRef; account?: boolean }>;
  /** It works on a person's account: after the keys, the person connects it (startMcpServerOAuth). */
  connectsAccount?: boolean;
  /** The URL to register in the provider's app. */
  callbackUrl?: string;
  settings: McpServerSettingField[];
  toolCount: number; testCount: number;
  tools: Array<{ name: string; title?: string; description: string; readOnly: boolean; requiresApproval: boolean; destructive: boolean }>;
  readOnlyTools: string[]; approvalTools: string[];
  status: McpServerTemplateStatus;
  installs: Array<{ serverId: string; production?: string; revision?: number; status: McpServerTemplateStatus; connectorId?: string }>;
}

export interface McpServerInstallRequest {
  id?: string;
  settings?: Record<string, string | number | boolean | null>;
  /** Secret values, saved straight to the vault (never returned). */
  secrets?: Record<string, string>;
  /** Who the connector grants ("*": all agents). Default none. */
  agents?: string[] | "*";
  publish?: boolean;
  force?: boolean;
}

export interface McpServerInstallResult {
  id: string; template: string; revision: number;
  status: "installed" | "needs_secrets" | "tests_failed" | "draft" | "upgrade_draft" | "up_to_date";
  missingSecrets?: string[];
  tests?: { passed: number; failed: number; skipped: number; results: McpToolTestResult[] };
  version?: string; deployed?: McpServerDeploy; diff?: McpServerDiff; connectorId?: string;
  access?: { agents: string[] | "*"; polpo: boolean };
  settings: Record<string, string | number | boolean>;
}

export interface McpServerVersionInfo {
  version: string; createdAt: string; author: string; note?: string; bump?: "major" | "minor" | "patch";
  changes: Array<{ field: string; kind: "added" | "removed" | "changed" }>; toolCount: number; production: boolean;
  build?: { depsBytes?: number; builtAt: string }; tests?: { passed: number; failed: number; skipped: number };
}

export interface McpServerDeploy {
  id: string; from?: string; to: string; action: "deploy" | "rollback" | "initial"; actor: string; note?: string; at: string;
  /** The deploy gate (the server's saved tests marked required): passed (with the suite run), or an admin's override with a reason. */
  gate?: { decision: "pass" | "override"; runId?: string; reason?: string; by?: string };
}

/** A publish whose deploy the required suite blocked: the version is published, not deployed. */
export interface McpServerDeployBlocked { reason: string; runId?: string; failures: string[] }

export interface McpServerDiff {
  server: string; from?: string; to: string; changes: Array<{ field: string; kind: "added" | "removed" | "changed" }>; unified: string; suggestedBump?: "major" | "minor" | "patch";
}

export interface McpToolTestResult {
  tool: string; ok: boolean; text: string; structured?: unknown; error?: string; status?: number; ms: number; attempts?: number;
  request?: { method: string; url: string; headers: Record<string, string>; body?: string };
  response?: string; skipped?: string; testId?: string; passed?: boolean;
  pendingApproval?: { id: string; approvalId?: string };
}

export interface McpServerCallLog {
  at: string; tool: string; source: "private" | "public" | "test" | "approval"; version?: string; ok: boolean; ms: number; status?: number; error?: string; ip?: string; approvalId?: string;
}

export interface McpPendingCall {
  id: string; serverId: string; tool: string; input: Record<string, unknown>; version?: string; requestedAt: string; requestedBy?: string;
  status: "pending" | "approved" | "rejected" | "done" | "failed"; approvalId?: string; resolvedAt?: string; resolvedBy?: string;
  result?: { ok: boolean; text: string; error?: string };
}

export interface McpServerGenerateRequest { mode: "api" | "description"; url?: string; text?: string; goal?: string; name?: string; vaultOwner?: string; create?: boolean; id?: string }
export interface McpServerGenerateResult {
  id?: string; spec: McpServerSpec; problems: string[]; notes: string[]; source: { kind: "openapi" | "docs" | "description"; endpoints?: number; title?: string };
}

// ── Artifacts ────────────────────────────────────────────────────────

export type ArtifactType = "doc" | "html" | "svg" | "mermaid" | "view";

/** How much the versions of an artifact take, against the limits (settings.artifacts.versions). */
export interface ArtifactVersionUsage {
  count: number;
  bytes: number;
  currentBytes: number;
  maxCount: number;
  maxBytes: number;
}

export interface ArtifactVersionInfo {
  version: number;
  /** Empty when the version is large: read it with getArtifactVersion or artifactContentUrl. */
  content: string;
  blob?: { sha256: string; size: number };
  size?: number;
  author?: string;
  note?: string;
  at: string;
}

export interface ArtifactSummary {
  id: string;
  title: string;
  type: ArtifactType;
  kind?: string;
  description?: string;
  version: number;
  author?: string;
  note?: string;
  createdBy: string;
  sessionId?: string;
  taskId?: string;
  missionId?: string;
  sources?: string[];
  refreshSeconds?: number;
  pinned?: boolean;
  tags?: string[];
  /** Bytes of the current content. */
  size: number;
  blob?: { sha256: string; size: number };
  createdAt: string;
  updatedAt: string;
}

export interface Artifact extends ArtifactSummary {
  /** The content; empty with contentOmitted when it is over the viewer limit (read it as a file or by part). */
  content: string;
  contentOmitted?: boolean;
  /** The beginning of a large content. */
  excerpt?: string;
  versions: ArtifactVersionInfo[];
  usage?: ArtifactVersionUsage;
  /** After a partial change: what it did ("1 update", "set_cells"…). */
  change?: string;
}

/** A change to an artifact's content (one kind per call): Claude-artifact style update / rewrite, plus append, prepend, JSON Patch and per-kind ops. */
export interface ArtifactChange {
  command?: "update" | "rewrite" | "append" | "prepend";
  old_str?: string;
  new_str?: string;
  replace_all?: boolean;
  updates?: Array<{ old_str: string; new_str: string; replace_all?: boolean }>;
  content?: string;
  text?: string;
  append?: string;
  prepend?: string;
  patch?: Array<{ op: "add" | "remove" | "replace" | "move" | "copy" | "test"; path: string; from?: string; value?: unknown }>;
  ops?: Array<{ op: string; [key: string]: unknown }>;
}

export interface ArtifactUpdateInput extends ArtifactChange {
  expectedVersion?: number;
  title?: string;
  description?: string;
  kind?: string;
  pinned?: boolean;
  sources?: string[];
  refreshSeconds?: number | null;
  tags?: string[];
  note?: string;
}

export interface ArtifactCreateInput {
  title: string;
  type: Exclude<ArtifactType, "view">;
  content: string;
  kind?: string;
  description?: string;
  sources?: string[];
  refreshSeconds?: number;
  pinned?: boolean;
  tags?: string[];
}

/** A byte range (offset/limit), the outline, or one part (tab, slide(s), sheet + range, board, page, scene). */
export interface ArtifactReadOptions {
  version?: number;
  offset?: number;
  limit?: number;
  outline?: boolean;
  tab?: string | number;
  slide?: string | number;
  slides?: string;
  sheet?: string | number;
  range?: string;
  board?: string | number;
  page?: string | number;
  scene?: string | number;
}

export interface ArtifactRead {
  id: string;
  version: number;
  text: string;
  size: number;
  start?: number;
  end?: number;
  more?: boolean;
  outline?: string;
}

export interface ArtifactUploadOptions {
  title?: string;
  type?: Exclude<ArtifactType, "view">;
  kind?: string;
  description?: string;
  /** The file's name (helps detect the type). */
  filename?: string;
  note?: string;
}

/** An upload in progress (POST /artifacts/uploads). */
export interface ArtifactUploadPart {
  uploadId: string;
  size: number;
  complete: boolean;
  filename?: string;
}

export interface ArtifactStorageUsage {
  bytes: number;
  maxBytes: number;
  /** Over 80% of maxBytes. */
  warning: boolean;
  limits: { maxBytes: number; inlineBytes: number; maxEditBytes: number; maxTotalBytes: number; versions: { maxCount: number; maxTotalBytes: number } };
  /** Contents over this are not sent whole with the artifact. */
  viewerBytes: number;
}

// ── External agents (GET/POST /external/…) ──

/** A task of an external agent, as the outside worker sees it. */
export interface ExternalTask {
  id: string;
  title: string;
  description: string;
  agent: string;
  status: TaskStatus;
  /** claimable: pending and ready; waiting: held (waitingFor says by what); claimed: in progress with an open claim. */
  state: "claimable" | "waiting" | "claimed" | "paused" | "finished";
  waitingFor?: string;
  missionId?: string;
  group?: string;
  dependsOn: string[];
  expectedOutcomes?: ExpectedOutcome[];
  expectations?: TaskExpectation[];
  retries: number;
  maxRetries: number;
  phase?: TaskPhase;
  deadline?: string;
  priority?: number;
  claim?: ExternalClaim;
  /** One task: what its dependencies produced. */
  dependencyResults?: string;
  createdAt: string;
  updatedAt: string;
}

/** An external agent with its tasks by state. */
export interface ExternalAgentSummary {
  name: string;
  displayName?: string;
  role?: string;
  model?: string;
  claimable: number;
  waiting: number;
  claimed: number;
}

/** An outcome an outside worker registers with a completion (as register_outcome). */
export interface ExternalOutcomeInput {
  type: "text" | "json" | "url" | "file" | "media";
  label: string;
  text?: string;
  data?: unknown;
  url?: string;
  /** A file on the Polpo server (the worker runs there). */
  path?: string;
  filename?: string;
  /** The file's bytes, base64 (at most 25 MB decoded). */
  contentBase64?: string;
  mimeType?: string;
  tags?: string[];
}

/** The usage an outside worker reports. */
export interface ExternalUsageInput {
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  model?: string;
  durationMs?: number;
  /** What it actually cost, USD (0 on a subscription plan). */
  costUsd?: number;
  /** What it would cost pay-as-you-go, USD (default: estimated at the model's list price). */
  equivalentCostUsd?: number;
  note?: string;
}

export interface ExternalCompleteRequest {
  claimId?: string;
  worker?: string;
  status: "done" | "failed";
  result?: string;
  outcomes?: ExternalOutcomeInput[];
  usage?: ExternalUsageInput;
}

// ─── Voices (GET /voices, POST /voices/preview) ───

export type SpeechProvider = "openai" | "elevenlabs" | "edge";

export interface SpeechVoice {
  provider: SpeechProvider;
  /** What goes in the agent's voice.name. */
  id: string;
  name: string;
  gender?: "male" | "female" | "neutral";
  language?: string;
  description?: string;
  /** A sample the service hosts (ElevenLabs). */
  previewUrl?: string;
}

export interface SpeechVoices {
  /** Which services can speak here (a key in the agent's vault or the server, or edge-tts). */
  providers: Record<SpeechProvider, boolean>;
  voices: SpeechVoice[];
  errors?: string[];
}

export interface SpeechVoicePreview { provider: string; mimeType: string; /** base64 */ audio: string }

// ─── Telegram (GET /telegram/chats, POST /telegram/send) ───

export type TelegramMediaKind = "photo" | "video" | "audio" | "document" | "animation" | "sticker" | "voice";
export interface TelegramFileRef { file?: string; url?: string }
/** Change what is already in a Telegram chat: a bot's message, pins, a forum group's topics. */
export type TelegramManageAction =
  | { action: "edit"; messageId: number; text: string }
  | { action: "delete"; messageId: number }
  | { action: "pin"; messageId: number; silent?: boolean }
  | { action: "unpin"; messageId?: number }
  | { action: "topic_create"; name: string; iconColor?: number; icon?: string }
  | { action: "topic_rename"; topic: number; name: string }
  | { action: "topic_icon"; topic: number; icon: string }
  | { action: "topic_close"; topic: number }
  | { action: "topic_reopen"; topic: number }
  | { action: "topic_delete"; topic: number };

export type TelegramOutbound =
  | ({ type: "media"; kind: TelegramMediaKind; caption?: string; spoiler?: boolean } & TelegramFileRef)
  | { type: "album"; items: Array<{ kind: "photo" | "video"; caption?: string } & TelegramFileRef> }
  | { type: "location"; latitude: number; longitude: number; livePeriod?: number }
  | { type: "venue"; latitude: number; longitude: number; title: string; address: string }
  | { type: "contact"; phone: string; firstName: string; lastName?: string }
  | { type: "poll"; question: string; options: string[]; multiple?: boolean; anonymous?: boolean; quiz?: { correct: number; explanation?: string } }
  | { type: "buttons"; text: string; buttons: Array<Array<{ text: string; url?: string; app?: string }>> }
  | { type: "dice"; emoji?: "🎲" | "🎯" | "🏀" | "⚽" | "🎳" | "🎰" }
  | { type: "keyboard"; text: string; buttons?: Array<Array<{ text: string; request?: "location" | "contact"; app?: string }>>; placeholder?: string; once?: boolean; remove?: boolean }
  | { type: "invoice"; title: string; description: string; stars: number; payload?: string; photoUrl?: string };

export interface TelegramChats {
  bots: Array<{ key: string; agent?: string }>;
  chats: Array<{ id: string; kind: string; name: string; [k: string]: unknown }>;
}

export interface TelegramSendRequest {
  /** A group, topic or person: name or id. */
  to: string;
  topic?: number;
  /** Send as this agent's bot. */
  agent?: string;
  /** Plain text (Markdown) and workspace files… */
  text?: string;
  files?: string[];
  /** …or one rich message. */
  message?: TelegramOutbound;
}

export interface TelegramSendResult { sent: boolean; bot: string; ids?: number[]; to: { chatId: string; name?: string; threadId?: number } }

/** The "channel:telegram-event" payload, and an entry of GET /telegram/events. */
export interface TelegramEvent {
  channel: string;
  kind: "location" | "live_location" | "venue" | "contact" | "poll" | "dice" | "sticker" | "edited" | "reaction" | "poll_answer" | "payment" | "refund" | "app_data";
  chatId: string;
  threadId?: number;
  messageId?: number;
  from?: { id: string; name?: string };
  /** The line the agent reads. */
  text: string;
  data: Record<string, unknown>;
  at: string;
}

// ── Thread state (docs/autonomy.md §8) ─────────────────────

export type ThreadKind = "session" | "task";
export interface ThreadRef { kind: ThreadKind; id: string }
export interface ThreadTopicSpan { from: string; to?: string; fromMessageId?: string; toMessageId?: string }
export interface ThreadTopic {
  id: string; title: string; status: "active" | "paused" | "closed";
  goal?: string; summary?: string; entities?: string[]; spans: ThreadTopicSpan[];
}
export interface ThreadState {
  goal?: { text: string; criteria?: string; status: "open" | "done" | "dropped"; planItemId?: string };
  topics: ThreadTopic[];
  currentTopicId?: string;
  intents: Array<{ intentId: string; title?: string; topicId?: string; status: string; step?: number; of?: number }>;
  pending: Array<{ approvalId: string; title: string; topicId?: string }>;
  facts: Array<{ key: string; value: string; topicId?: string }>;
  notes: Array<{ ts: string; text: string; topicId?: string; source: string }>;
  seq: number;
  updatedAt?: string;
}
export interface ThreadEvent { id: string; thread: ThreadRef; seq: number; ts: string; source: string; type: string; payload: Record<string, unknown> }
/** The fields thread_update takes; also what a person sends to change a thread. */
export interface ThreadUpdate {
  goal?: string | null; goal_criteria?: string; goal_status?: "open" | "done" | "dropped";
  topic?: string; topic_goal?: string; topic_summary?: string; entities?: string[];
  close_topic?: boolean | string; facts?: Record<string, string>; unset_facts?: string[]; note?: string;
}
export interface ThreadView { thread: ThreadRef; state: ThreadState; header: string }
