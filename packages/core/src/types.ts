// === Reasoning / Thinking ===

/** Reasoning level for LLM calls (maps to pi-ai ThinkingLevel). */
export type ReasoningLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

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
  /** Stopped by a person (or a blocking takeover) until resumed: not scheduled, not finished. */
  | "paused"
  /**
   * Stopped on purpose and not to be run (a person killed it, its mission was aborted, a task it
   * depends on was cancelled): finished, but not a failure. Retry puts it back to pending.
   */
  | "cancelled";

/**
 * Why a task was cancelled (status "cancelled"): kept after a retry as the record of the last
 * cancellation; `status === "cancelled"` is what says it is cancelled now.
 */
export interface TaskCancellation {
  /** When it was cancelled (ISO). */
  at: string;
  /** Who cancelled it: a member's email, "Polpo" (the chat), "mcp"… absent when unknown. */
  by?: string;
  /** Why, as given or as Polpo says it ("Mission aborted", "Dependency … was cancelled"). */
  reason?: string;
  /** What cancelled it: a person's kill, its mission's abort, or a cancelled dependency. */
  cause: "kill" | "mission_abort" | "dependency";
  /** The status it was cancelled from. */
  from: TaskStatus;
  /** cause "dependency": the cancelled task it depended on. */
  dependencyId?: string;
  /**
   * A kill with `cascade: false`: the tasks that depend on it were not cancelled with it. They stay
   * pending and wait until it is retried and done, or their dependsOn is pointed at another task.
   */
  keepDependents?: boolean;
}

/** A task's dependent left out of (or caught by) a kill: id and title. */
export interface TaskRef {
  id: string;
  title: string;
}

/** What a kill did: the task itself, and its dependents (cancelled with it, or left waiting). */
export interface TaskKillResult {
  killed: true;
  /** Whether the dependents were cancelled with it (the default) or left pending (`cascade: false`). */
  cascade: boolean;
  /** Tasks cancelled with it, down the dependency chain (cause "dependency"). */
  cascaded: TaskRef[];
  /** `cascade: false`: the waiting tasks that depend on it, left pending. */
  waiting: TaskRef[];
}

/**
 * Why and by whom a task is (or was last) paused. Kept after resume (with resumedAt/resumedBy) as
 * the record of the last pause; `status === "paused"` is what says it is paused now.
 */
export interface TaskPause {
  /** When it was paused (ISO). */
  at: string;
  /** Who paused it: a member's email, "polpo" (the chat), "mcp", or an agent for a blocking takeover. */
  by?: string;
  /** Why, as given (shown on the task). */
  reason?: string;
  /** The status it was paused from (pending, assigned or in_progress). */
  from: TaskStatus;
  /** The run the pause stopped: resuming continues it (same session and transcript). */
  runId?: string;
  /** Set when a blocking (hard) computer takeover request paused it: completing the takeover resumes it. */
  takeover?: { requestId: string; computerId: string };
  /**
   * Set when Polpo paused it because its computer is broken (its machine cannot start any more:
   * e.g. a Daytona v2 snapshot that failed its integrity check). No retry was spent on it;
   * recovering the computer (Recreate from image) resumes it.
   */
  computer?: { id: string; reason: string };
  /**
   * Set when Polpo paused it because its run's cascade names a disabled engine profile (the safety
   * switch, docs/engine-profiles.md): it did not start, no retry was spent; enabling the profile
   * again resumes it.
   */
  engineProfile?: { id: string };
  /**
   * Set when a subscription usage rule paused it (settings.subscriptionUsage): the account, the
   * window and its used percent when it was paused, the rule's threshold, the window's reset.
   */
  usage?: { account: string; window: string; usedPercent: number; threshold: number; resetsAt?: string };
  /**
   * Resume it by itself at `at` (ISO), the natural deadline (e.g. a usage window's reset): one timer,
   * no polling. With `check`, the condition is verified first (the account's usage read again: under
   * the threshold → resumed; else moved to the next reset). Without: resumed at `at`. Skipped when
   * the task is no longer paused by this pause (resumed by hand, another pause).
   */
  autoResume?: { at: string; check?: { kind: "usage"; account: string; window: string; threshold: number }; setBy?: string; attempts?: number };
  /** When it was resumed, and by whom (absent while paused). */
  resumedAt?: string;
  resumedBy?: string;
}

export interface EvalDimension {
  name: string;              // e.g. "correctness", "completeness"
  description: string;       // what this dimension measures
  weight: number;            // 0-1, weights should sum to ~1
  rubric?: Record<number, string>; // 1-5 score descriptions per level
}

export interface DimensionScore {
  dimension: string;         // dimension name
  score: number;             // 1-5
  reasoning: string;         // chain-of-thought for this score
  weight: number;            // weight used for global score
  evidence?: { file: string; line: number; note: string }[];
}

export interface TaskExpectation {
  type: "test" | "file_exists" | "script" | "llm_review";
  command?: string;
  paths?: string[];
  criteria?: string;
  /** For llm_review: evaluation dimensions with weights and rubrics */
  dimensions?: EvalDimension[];
  /** For llm_review: minimum weighted score (1-5) to pass. Default 3.0 */
  threshold?: number;
  /** Whether this expectation is a firm requirement or an estimate that can be auto-corrected.
   *  Default: "estimated" for file_exists, "firm" for test/script/llm_review. */
  confidence?: "firm" | "estimated";
}

export interface TaskMetric {
  name: string;
  command: string;
  threshold: number;
}

export interface RetryPolicy {
  /** After this many failures, escalate to fallbackAgent */
  escalateAfter?: number;
  /** Agent to use for escalation retries */
  fallbackAgent?: string;
  /** Model override for escalation (e.g. switch from haiku to sonnet) */
  escalateModel?: string;
}

export type TaskPhase = "execution" | "review" | "fix" | "clarification";

// === Outcomes ===

/** What type of artifact a task can produce. */
export type OutcomeType = "file" | "text" | "url" | "json" | "media";

/**
 * A concrete artifact produced by a task at runtime.
 * Populated automatically by tool interception and/or explicitly by agent output.
 */
export interface TaskOutcome {
  /** Unique outcome ID (nanoid). */
  id: string;
  /** Outcome category. */
  type: OutcomeType;
  /** Human-readable label (e.g. "Sales Report", "Transcription", "Generated Audio"). */
  label: string;

  // --- Type-specific payload ---

  /** file/media: relative or absolute path to the produced file. */
  path?: string;
  /** file/media: MIME type (auto-detected from extension or explicit). */
  mimeType?: string;
  /** file/media: file size in bytes. */
  size?: number;
  /** text: the content itself (transcription, summary, analysis, etc.). */
  text?: string;
  /** url: link to external resource (deploy URL, PR, page, etc.). */
  url?: string;
  /** json: structured data payload (query results, metrics, report, etc.). */
  data?: unknown;

  // --- Metadata ---

  /** Tool name that generated this outcome (auto-collected). */
  producedBy?: string;
  /** ISO timestamp when the outcome was created. */
  producedAt: string;
  /** User-defined tags for filtering and categorization. */
  tags?: string[];
  /**
   * file/media: where the file lives once it left this server's disk (settings.outputs bucket
   * mode). `path` stays the original path: the files API answers it from the bucket.
   */
  storage?: import("./outputs-storage.js").OutcomeStorageLocation;
}

/**
 * Declared in task/mission definitions — tells the agent what it should produce.
 * Used for validation: the orchestrator checks that expected outcomes are fulfilled.
 */
export interface ExpectedOutcome {
  /** Expected outcome type. */
  type: OutcomeType;
  /** Human-readable label — also used to match against produced TaskOutcome.label. */
  label: string;
  /** Hints for the agent about what to produce. */
  description?: string;
  /** Expected file path (optional — agent can choose). */
  path?: string;
  /** Expected MIME type (e.g. "audio/mpeg", "application/pdf"). */
  mimeType?: string;
  /** Whether this outcome is required for the task to pass. Default: true. */
  required?: boolean;
  /** Tags to auto-apply to the produced outcome. */
  tags?: string[];
}

export interface Task {
  id: string;
  title: string;
  description: string;
  assignTo: string;
  /**
   * A published version of the assignee to run (e.g. "1.2.0"), instead of the one deployed to
   * production. Absent: production. `assignTo: "writer@1.2.0"` on creation sets it.
   */
  agentVersion?: string;
  group?: string;
  /** ID of the mission this task belongs to (set when created via executeMission). */
  missionId?: string;
  dependsOn: string[];
  status: TaskStatus;
  expectations: TaskExpectation[];
  metrics: TaskMetric[];
  retries: number;
  maxRetries: number;
  maxDuration?: number;       // ms, 0 = no timeout
  retryPolicy?: RetryPolicy;
  result?: TaskResult;
  phase?: TaskPhase;             // current phase (execution/review/fix/clarification)
  fixAttempts?: number;          // fix attempts in current review cycle
  questionRounds?: number;       // Q&A rounds with orchestrator (max default: 2)
  resolutionAttempts?: number;   // deadlock resolution attempts (max default: 2)
  originalDescription?: string;  // preserved before first retry/fix
  sessionId?: string;            // SDK session ID from the last agent run (for transcript access)
  /** Absolute deadline (ISO timestamp). Task is SLA-violated if not done by this time. */
  deadline?: string;
  /** Priority weight for quality scoring (higher = more important). Default: 1.0 */
  priority?: number;
  /** Declared expected outcomes — what this task should produce. */
  expectedOutcomes?: ExpectedOutcome[];
  /** Actual outcomes produced at runtime (auto-collected + explicit). */
  outcomes?: TaskOutcome[];
  /** Number of approval revision rounds this task has gone through. */
  revisionCount?: number;
  /** Scoped notification rules — override or extend global/mission rules for this task. */
  notifications?: ScopedNotificationRules;
  /**
   * Whether this task produces irreversible side effects (email sends, API calls,
   * WhatsApp messages, etc.). When true, automatic retry/fix is blocked and the
   * task transitions to `awaiting_approval` so a human can approve re-execution.
   * Set by the orchestrator LLM when creating/planning tasks.
   */
  sideEffects?: boolean;
  /**
   * Where and with what each run of this task executed (engine, model, computer, egress, harness
   * session, cost), newest last, at most MAX_TASK_RUNS. See run-context.ts.
   */
  runs?: import("./run-context.js").TaskRunContext[];
  /**
   * The member (email) who started this task, when known (the dashboard or the API with a member's
   * session). A CLI engine signed in with a person's plan runs only work its owner started.
   */
  requestedBy?: string;
  /**
   * Optional narrowing of the tools this task's runs may use (connectors, their tools, built-in
   * tools). Absent: everything the agent has. It never grants. See task-tool-scope.ts.
   */
  toolScope?: import("./task-tool-scope.js").TaskToolScope;
  /**
   * The task level of the sandbox cascade (it may only tighten), above all `computer`: which of
   * its agent's computers the task runs on ("ephemeral" for a fresh sandbox). Absent: the agent's
   * default computer. A mission task without one uses its entry in the mission document.
   */
  sandbox?: import("./sandbox.js").SandboxSettings;
  /**
   * Optional reasoning effort and/or model for this task's runs, on top of its agent's engine
   * settings (production's, or the pinned `agentVersion`'s). Absent: the agent's (inherit). Only
   * the fields given are overridden; retries and continuations keep it. See task-engine-override.ts.
   */
  engineOverride?: import("./task-engine-override.js").TaskEngineOverride;
  /** What started it, when it was not a person: a trigger's delivery (open the delivery from the task). */
  origin?: WorkOrigin;
  /**
   * Set: the run works for one user of an app (an agent endpoint, endpoints/), not for the owner. It
   * runs isolated (task-user-context.ts): only that user's memory, no vault, no agent or shared
   * memory, only the listed tools, on a fresh remote machine with no egress, image or volumes of the
   * agent's. Set by the server only.
   */
  userContext?: import("./task-user-context.js").TaskUserContext;
  /**
   * Where this task's output files go once it finishes (the outputs cascade: instance
   * settings.outputs → agent → mission → task, the most specific wins): "bucket" (the instance's
   * bucket), "local" (this server's disk), absent = inherit. See outputs-storage.ts.
   */
  outputStorage?: import("./outputs-storage.js").OutputStorageChoice;
  /** The current pause (status "paused") or the last one (with resumedAt). See TaskPause. */
  pause?: TaskPause;
  /**
   * Set while it waits out a provider's rate limit: pending, not started before `retryAt`; these
   * waits do not count as retries. Cleared by a run that was not rate limited. See rate-limit.ts.
   */
  rateLimit?: import("./rate-limit.js").TaskRateLimit;
  /** The current cancellation (status "cancelled") or the last one. See TaskCancellation. */
  cancellation?: TaskCancellation;
  createdAt: string;
  updatedAt: string;
}

/**
 * Where a piece of work (a task, a mission, a chat session) came from when an automation started
 * it: today a trigger's delivery (POST /hooks/{id}) through one of the trigger's actions. Optional
 * everywhere: work started by a person has none.
 */
/** What started a task or mission when not a person: a trigger's delivery or an agent endpoint's run. */
export type WorkOrigin = TriggerWorkOrigin | EndpointWorkOrigin;

/** Work an agent endpoint's run started (POST /a/{id}/runs, task mode): see docs/agent-endpoints.md. */
export interface EndpointWorkOrigin {
  kind: "endpoint";
  endpointId: string;
  runId: string;
  /** The endpoint's name when the run started (for lists; the id is what links). */
  endpointName?: string;
  /** The endpoint key (customer) the call came with: its id, never the secret. */
  keyId?: string;
  /** The caller's user (the app's own id for its user), when given. */
  user?: string;
  depth?: number;
}

export interface TriggerWorkOrigin {
  kind: "trigger";
  triggerId: string;
  deliveryId: string;
  /** The trigger's name when the action ran (for lists; the id is what links). */
  triggerName?: string;
  /** The action on the trigger that created it. */
  actionId?: string;
  /** Loop guard: how many triggers deep the chain is (1: a delivery from outside). */
  depth?: number;
}

export interface TaskResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  duration: number;
  /**
   * false: the run failed for a reason a re-run of the same agent cannot fix (the model is not
   * enabled for the account, the credentials are refused): no automatic retry; the task fails
   * (escalation still applies). Omitted: retryable.
   */
  retryable?: boolean;
  /**
   * true: the provider rate limited the run (HTTP 429, "Too Many Requests"): the task waits and
   * runs again without counting a retry (see rate-limit.ts). `rateLimitProvider` names who.
   */
  rateLimited?: boolean;
  rateLimitProvider?: string;
  assessment?: AssessmentResult;
  /** All previous assessments (oldest first). Current assessment is always in `assessment`. */
  assessmentHistory?: AssessmentResult[];
  /**
   * Set when a mission decision node took another branch: the task was closed (done) without
   * running. Read it with `taskSkip()` (task-skip.ts), which also understands older skipped tasks.
   */
  skipped?: import("./task-skip.js").TaskSkip;
}

// === Agent Identity & Vault ===

/** Agent identity — who this agent is and how it behaves */
/** A structured responsibility area */
export interface AgentResponsibility {
  /** Responsibility area (e.g. "Customer Relations", "Content Creation") */
  area: string;
  /** What the agent does in this area */
  description: string;
  /** Priority level — affects how the agent prioritizes competing tasks */
  priority?: "critical" | "high" | "medium" | "low";
}

export interface AgentIdentity {
  displayName?: string;      // "Alice Chen"
  title?: string;            // "Social Media Manager"
  company?: string;          // "Acme Corp"
  email?: string;            // Primary email address (also default SMTP from)
  bio?: string;              // Brief persona description
  timezone?: string;         // "Europe/Rome"
  /** Its language as a BCP 47 tag ("it-IT", "en-US"): the language of its browser on a remote
   *  computer (Chrome --lang / Accept-Language). Default "it-IT" (agent-chrome.ts). */
  locale?: string;

  /** Avatar image path relative to project root (e.g. ".polpo/avatars/alice.png").
   *  Served via GET /api/v1/files/read?path=<avatar> */
  avatar?: string;

  /** Its colour on screen (avatars, badges): one of the look's agent colour tokens, "agent1" … "agent10"
   *  (Configuration → Appearance → Agents). Default: picked from its name. Never a raw colour. */
  color?: string;

  /** Responsibilities — simple strings or structured objects with area/description/priority.
   *  Structured format is preferred for clarity. */
  responsibilities?: (string | AgentResponsibility)[];

  /** Communication tone — HOW the agent communicates.
   *  Examples: "Professional but warm", "Concise and data-driven", "Casual and friendly" */
  tone?: string;

  /** Personality traits — WHO the agent IS as a persona.
   *  Examples: "Detail-oriented and empathetic", "Creative problem-solver" */
  personality?: string;

  /** Social & web accounts — free-form key-value.
   *  Keys are platform names, values are handles/URLs.
   *  Examples: { x: "@alice", linkedin: "linkedin.com/in/alice", github: "alice", website: "https://alice.dev" } */
  socials?: Record<string, string>;
}

/** Vault credential entry */
export interface VaultEntry {
  /** Service type for semantic meaning. "address": a postal/invoicing address (fields may be shown
   *  to the model). "card": a payment card whose number and CVV never leave the server (vault-cards.ts). */
  type: "smtp" | "imap" | "oauth" | "api_key" | "login" | "custom" | "address" | "card";
  /** Human-readable label */
  label?: string;
  /** Logical account this entry belongs to — used to group SMTP+IMAP of
   *  the same mailbox. When omitted, the entry stands alone and its
   *  `account` defaults to the `service` key. Multiple entries with the
   *  same `account` form one mailbox (e.g. smtp send + imap read).
   *  Only meaningful for type "smtp" / "imap"; ignored for others. */
  account?: string;
  /** Other agent names allowed to READ/use this entry. The owner (agent
   *  on the PK) always has access and is implicit (not in this list).
   *  Empty/undefined → owner-private (default). When set, the entry
   *  appears in `getAllForAgent(otherAgent)` results with `sharedFrom`
   *  metadata. Conflict policy: if `otherAgent` has its own entry with
   *  the same service key, the per-agent entry wins over the shared one. */
  allowedAgents?: string[];
  /** Credential fields — values can be literals or ${ENV_VAR} references */
  credentials: Record<string, string>;
  /** Non-secret provenance: who created the entry and when, rotations, which values Polpo generated. */
  metadata?: VaultEntryMetadata;
}

/** Who made or changed a vault entry. The agent comes from the run or chat, never from a tool call. */
export interface VaultEntryProvenance {
  kind: "agent" | "person";
  /** kind "agent": the agent that did it. */
  agent?: string;
  taskId?: string;
  sessionId?: string;
  runId?: string;
  /** kind "person": who, when known (user id or email). */
  by?: string;
}

/** Non-secret metadata of a vault entry (listings show it). */
export interface VaultEntryMetadata {
  createdBy?: VaultEntryProvenance;
  /** ISO time the entry was created. */
  createdAt?: string;
  /** ISO time of the last generated-password rotation. */
  rotatedAt?: string;
  rotatedBy?: VaultEntryProvenance;
  /** Credential keys whose values Polpo generated: never shown to a model (vault_get masks them). */
  generated?: string[];
}

// === Loops ===

/** Deterministic condition evaluated against the loop context bag. */
export interface Condition {
  expression: string;
}

/** Structured output contract produced by a loop or human step. */
export interface LoopOutputConfig {
  schema?: unknown;
}

/** A named LLM loop with a constrained tool/model/runtime contract. */
export interface LoopConfig {
  /** Optional display name. The loops record key is the canonical ID. */
  name?: string;
  systemPrompt?: string;
  /** Tool subset active in this loop. */
  tools?: string[];
  model?: string;
  reasoning?: ReasoningLevel | string;
  maxTurns?: number;
  /** Deterministic stop condition over the context bag. */
  stopWhen?: Condition;
  output?: LoopOutputConfig;
}

export interface SwitchCase {
  when: string;
  steps: PipelineStep[];
}

export interface LoopStep {
  loop: string;
  when?: string;
}

export interface ParallelStep {
  parallel: PipelineStep[];
  join?: "all" | "any" | number;
  when?: string;
}

export interface SwitchStep {
  switch: {
    cases: SwitchCase[];
    default?: { steps: PipelineStep[] };
  };
  when?: string;
}

export interface HumanStep {
  human: string;
  output?: LoopOutputConfig;
  notify?: string[];
  when?: string;
}

export type PipelineStep = LoopStep | ParallelStep | SwitchStep | HumanStep;

export interface Pipeline {
  mode?: "sequential" | "parallel";
  context?: "shared";
  steps: PipelineStep[];
}

// === Agent ===

/**
 * When chat replies are also sent as a voice message (Telegram): never ("off", the default), when the
 * person wrote with a voice message ("voice"), or always ("always"). The text is kept as the caption.
 */
export type VoiceReplyMode = "off" | "voice" | "always";

/** An agent's speaking voice: a gender (each provider's male / female voice) or a provider's own voice name. */
export interface AgentVoice {
  gender?: "male" | "female";
  /** A voice of the provider in use: OpenAI (onyx, nova, alloy…), ElevenLabs (a voice id), Edge (it-IT-DiegoNeural…). */
  name?: string;
  /** The text-to-speech service to use first when its key is set (default: the one `name` belongs to, else OpenAI, ElevenLabs, Edge). */
  provider?: "openai" | "elevenlabs" | "edge";
  /**
   * The service's speech model, for the first service (`provider`, else the one `name` belongs to):
   * ElevenLabs eleven_v4, eleven_v3, eleven_multilingual_v2 (default)…; OpenAI tts-1 (default),
   * tts-1-hd, gpt-4o-mini-tts. Edge has none.
   */
  model?: string;
}

/**
 * Talking with the agent in a realtime voice call from the chat (docs/chat-voice.md): the browser
 * hears (ElevenLabs Scribe realtime) and speaks (ElevenLabs streaming TTS) with single-use tokens
 * the server mints from the agent's ElevenLabs key; the turns are ordinary chat turns of the same
 * conversation, marked spoken.
 */
export interface AgentVoiceCall {
  /** The call button in the chat composer: off by default. */
  enabled: boolean;
  /** ElevenLabs voice id (default: the agent's voice name when it is an ElevenLabs one, else ElevenLabs' default voice). */
  voiceId?: string;
  /** ISO 639-1 language of the call (default "it"). */
  language?: string;
  /** ElevenLabs speech model (default eleven_flash_v2_5, the fastest). */
  ttsModel?: string;
  /** Seconds of silence that end what you say (0.3–3, default 0.6). */
  silenceSecs?: number;
  /** The engine of spoken turns, over the agent's (e.g. a faster model): a profile id or a selection. */
  engine?: import("./engine-profiles.js").EngineSelection;
}

/** What is wrong with an agent's voice (undefined: fine). */
export function agentVoiceProblem(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) return "voice: { gender?: male | female, name? }";
  const o = v as Record<string, unknown>;
  if (o.gender !== undefined && o.gender !== "male" && o.gender !== "female") return "voice.gender: male or female";
  if (o.name !== undefined && (typeof o.name !== "string" || !/^[A-Za-z0-9_-]{2,64}$/.test(o.name))) return "voice.name: a provider's voice name (letters, digits, - and _)";
  if (o.provider !== undefined && o.provider !== "openai" && o.provider !== "elevenlabs" && o.provider !== "edge") return "voice.provider: openai, elevenlabs or edge";
  if (o.model !== undefined && (typeof o.model !== "string" || !/^[A-Za-z0-9._-]{2,64}$/.test(o.model))) return "voice.model: the service's model id (eleven_v4, tts-1…)";
  return undefined;
}

/**
 * Learning from conversations (opt-in per agent): every `everyMessages` new messages in the agent's
 * chats, or after `idleMinutes` of quiet, the agent reviews them (with its own model) and updates its
 * memory and its own skills. Changes apply directly and can be reverted.
 */
export interface AgentLearningSettings {
  enabled?: boolean;
  /** New messages (all the agent's chats) between two reviews. Default 30. */
  everyMessages?: number;
  /** Review what is pending after this long without new messages. Default 30; 0 = never. */
  idleMinutes?: number;
  /** May create and update its own skills (not only memory). Default true. */
  skills?: boolean;
}

/**
 * How freely an agent with a drive acts on its own initiative.
 * - "propose": it proposes what it would do (messages, plans) and waits for a yes.
 * - "balanced": it acts on what is clearly in its purpose and low-stakes, and asks first otherwise.
 * - "act": it acts on its own judgment.
 */
export type AgentAutonomy = "propose" | "balanced" | "act";

/**
 * An agent's drive: a purpose and goals it pursues on its own initiative, among people. It reflects on what happens in
 * its chats and groups, keeps a self-portrait (its personality, relationships, open threads) that it
 * carries forward, and decides when to speak, write to someone or plan something for later, by how
 * much it serves its purpose, how serious and how urgent it is, following human customs.
 */
export interface AgentDrive {
  enabled?: boolean;
  /** What it lives for, e.g. "be Alessio's health coach". */
  purpose?: string;
  /** Concrete goals in service of the purpose. */
  goals?: string[];
  /** Default "balanced". */
  autonomy?: AgentAutonomy;
  /** Minutes between two reflections when something new happened (also once a day regardless). Default 120. */
  reflectEveryMinutes?: number;
  /** When its day starts ("HH:MM" in its timezone): its daily planning, and the weekly, monthly and quarterly reviews. Default "07:30". */
  dayStartsAt?: string;
}

export interface AgentConfig {
  name: string;
  /** What the agent does alone, asks first or never does: its level (per context) and rules (docs/autonomy.md). */
  autonomy?: import("./autonomy.js").AutonomyPolicy;
  /** ISO timestamp of when this agent was created / added to the team. Auto-set by addAgent(). */
  createdAt?: string;
  role?: string;
  /** Model to use. Format: "provider:model" (e.g. "anthropic:claude-sonnet-4-5-20250929") or bare model ID (auto-inferred). */
  model?: string;
  /** Allowed tools for the agent (e.g. ["read", "write", "edit", "bash", "glob", "grep", "browser_*", "email_*", "image_*", "video_*", "audio_*", "excel_*", "pdf_*", "docx_*", "whatsapp_*", "phone_*"]).
   *  Core tools (always available): read, write, edit, bash, glob, grep, ls, http_fetch, http_download, register_outcome, vault_get, vault_list.
   *  Agents on a Claude Code / Codex / OpenCode harness also get run_with_vault (commands with vault secrets as env vars),
   *  granted by "run_with_vault" or "bash" here, or with no list. */
  allowedTools?: string[];
  /** Filesystem sandbox — directories the agent is allowed to access.
   *  Paths can be absolute or relative to workDir. When set, all file tool operations
   *  and bash cwd are validated against these paths. When omitted, defaults to [workDir]. */
  allowedPaths?: string[];
  /** Agent's identity — persona, responsibilities, communication style */
  identity?: AgentIdentity;
  // NOTE: Vault credentials are stored in .polpo/vault.enc (encrypted).
  // Use EncryptedVaultStore to manage credentials — NOT inline on the agent config.
  /** Agent this one reports to — org chart hierarchy for escalation.
   *  When a task fails or needs a decision, escalates up the chain. */
  reportsTo?: string;
  /**
   * Communication lines: which agents this one may talk to with ask_agent / message_agent (and set
   * off in rooms). Missing = "anyone" (agents created before the lines existed); new agents get
   * `{ mode: "org" }`. Polpo always talks to everyone, and escalate always reaches reportsTo.
   * See agent-lines.ts.
   */
  talksTo?: import("./agent-lines.js").AgentTalksTo;
  /** System prompt appended to the agent's base prompt */
  systemPrompt?: string;
  /** Installed skill names (e.g. "find-skills", "frontend-design") */
  skills?: string[];
  /** Suggested starter prompts shown when opening a new chat with this agent. */
  suggestions?: AgentSuggestion[];
  /** Max conversation turns before stopping. Default 150 */
  maxTurns?: number;
  /** Max concurrent tasks for this agent. Default: unlimited (undefined). */
  maxConcurrency?: number;
  /** Reasoning / deep thinking level for this agent's LLM calls.
   *  "off" disables thinking (default). Higher levels = more reasoning tokens = better quality but slower + more expensive.
   *  Falls back to the global `settings.reasoning` when not set. */
  reasoning?: ReasoningLevel;
  /** Context compaction for this agent's runs and chats (overrides `settings.compaction`). */
  compaction?: import("./context-compactor.js").CompactionSettings;
  /**
   * Progressive tool discovery (overrides `settings.tools.progressive`): "auto" (default) defers
   * connector tools and optional groups behind tools_search/tools_load when the run has more than
   * `settings.tools.progressiveThreshold` tools; "always" always does; "never" gives every tool up front.
   */
  progressiveTools?: import("./progressive-tools.js").ProgressiveToolsMode;
  /**
   * Which tools of each granted connector this agent gets, keyed by connector id: "*" or a missing
   * key = all (current and future), a list = only those raw MCP tool names. Narrows connector access;
   * the connector's toolPolicy ("off") and allowedTools still apply.
   */
  connectorTools?: import("./connectors.js").AgentConnectorTools;
  /** Voice replies in chats (Telegram); default "off". The agent can change it (set_voice_replies). */
  voiceReplies?: VoiceReplyMode;
  /** Its voice when it speaks (voice replies): male / female or a provider's voice name. */
  voice?: AgentVoice;
  /** Realtime voice calls from the chat (off by default). */
  voiceCall?: AgentVoiceCall;
  /**
   * Its image model, "gateway:provider/model" (e.g. "codex-cli:gpt-image": the ChatGPT subscription):
   * image_generate / image_edit use it when they are not given one. Default: Settings → Media.
   */
  imageModel?: string;
  /** Learning from its conversations (memory, own skills); off by default. The agent can change it (set_learning). */
  learning?: AgentLearningSettings;
  /** A purpose it pursues on its own initiative (reflection, intentions, self-portrait); off by default. */
  drive?: AgentDrive;
  /** Where this agent's tools run (sandbox), set by a person: overrides the instance default. */
  sandbox?: import("./sandbox.js").SandboxSettings;
  /** Computers (settings.computers ids) this agent may use; "host" (this server) always. */
  computers?: string[];
  /** The machine its chats and tasks run on by default: a computer id, or "host" (unset: this server, with the sandbox cascade). */
  defaultComputer?: string;
  /**
   * The runtime that drives this agent: "polpo" (default, Polpo's own engine) or an official agent
   * harness (Claude Code, Codex, OpenCode) running inside its computer (see harnesses.ts).
   */
  engine?: import("./harnesses.js").AgentEngine;
  /**
   * Where each of this agent's tasks' output files go once it finishes (the outputs cascade: instance
   * settings.outputs → agent → mission → task, the most specific wins): "bucket" (the instance's
   * bucket), "local" (this server's disk), absent = inherit. See outputs-storage.ts.
   */
  outputStorage?: import("./outputs-storage.js").OutputStorageChoice;
  /**
   * Engine profile this agent runs on (settings.engineProfiles, engine-profiles.ts): a profile id, or
   * { profile?, harness?, gateway?, model?, params?, computers? }. Set: the agent's engine is the
   * profile's (engine above is ignored at run time); its identity, skills, vault, grants, computers
   * and browser stay its own. Missions, tasks and single runs may pick another profile (the cascade).
   */
  engineProfile?: string | import("./engine-profiles.js").EngineSelection;
  /**
   * Disabled: it takes no new work (tasks assigned to it are not started; it is not offered for new
   * tasks). Kept with its history. Set by the clone-to-profile migration on the former clones.
   */
  disabled?: boolean;
  /** Runtime profile used by deterministic loop execution. */
  runtime?: string;
  /** Named deterministic loops available to this agent. */
  loops?: Record<string, LoopConfig>;
  /** Optional deterministic pipeline that composes the agent's loops. */
  pipeline?: Pipeline;
  /** Volatile agent — created for a specific mission, auto-removed when mission completes */
  volatile?: boolean;
  /** Mission group this volatile agent belongs to */
  missionGroup?: string;

  // ── Tool activation ──
  // Core tools (always available): read, write, edit, bash, glob, grep, ls, http_fetch, http_download, register_outcome, vault_get, vault_list.
  // Extended tool categories are activated via allowedTools (e.g. ["browser_*", "email_*"]).
  // No enable flags needed — if a tool name appears in allowedTools, it's loaded.
  // Available extension categories: browser_*, email_*, image_*, video_*, audio_*, excel_*, pdf_*, docx_*, search_*, whatsapp_*, wabiz_* (WhatsApp Business, explicit only), phone_*, data_*.
  // Git and dependency operations should be done via bash.

  /** Browser profile name for persistent context (cookies, auth, localStorage).
   *  Defaults to agent name. Used with agent-browser's --profile flag.
   *  Profiles stored in .polpo/browser-profiles/<name>/. */
  browserProfile?: string;
  /** Where its browser goes out to the internet: the name of a proxy in settings.egressProxies
   *  (e.g. "home", a residential line over Tailscale). Unset: directly from the server. */
  browserEgress?: string;
  /**
   * Run its browser headed (a visible window) instead of headless. On a remote computer the
   * window opens on the computer's virtual display (:99), which a person can watch live and take
   * control of (login, 2FA, CAPTCHA) from the computer's page; on this server, on Polpo's virtual
   * display. Profile, session and egress proxy are unchanged. false: headless. Unset: headed on a
   * remote computer (Daytona, E2B), headless on this server. Always real Google Chrome.
   */
  browserHeaded?: boolean;
  /** Allowed recipient email domains for email_send (e.g. ["acme.com", "partner.io"]).
   *  When set, emails can only be sent to addresses in these domains.
   *  When omitted, all domains are allowed (backwards compatible). */
  emailAllowedDomains?: string[];
  /**
   * Notification channels it may post to with send_notification (also needs send_notification in
   * allowedTools): "*" = every configured channel's default target, or per channel the targets it
   * may pick ("*" = any; none = the default only). See agent-notify.ts.
   */
  notifyChannels?: import("./agent-notify.js").AgentNotifyChannels;
  /** send_notification messages per minute (default 5, at most 60). */
  notifyRateLimit?: number;

  // ── Ink registry metadata (optional) ──

  /** Semantic version (e.g. "1.0.0"). Used by Ink registry for package identification. */
  version?: string;
  /** Author name or "Name <email>" string. */
  author?: string;
  /** Searchable tags for registry discovery (e.g. ["frontend", "react", "testing"]). */
  tags?: string[];
}

/**
 * Mutable agent fields accepted by the orchestration layer.
 * `team` is a relationship managed by AgentStore.moveAgent(), not part of
 * the persisted AgentConfig payload.
 */
export type AgentUpdate = Partial<Omit<AgentConfig, "name">> & {
  team?: string;
};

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
  lastTool?: string;        // last tool the agent used (e.g. "Write", "Edit", "Bash")
  lastFile?: string;        // last file touched
  filesCreated: string[];   // files created during this task
  filesEdited: string[];    // files edited during this task
  toolCalls: number;        // total tool calls made
  totalTokens: number;      // cumulative token usage across all turns
  lastUpdate: string;       // ISO timestamp of last activity
  summary?: string;         // agent's last text output / message
  sessionId?: string;       // SDK session ID for transcript access
  /** Context compactions in this run so far. */
  compactions?: number;
  /** The latest compaction, with the durable facts it found (saved to the agent's memory). */
  lastCompaction?: import("./context-compactor.js").CompactionInfo & { at: string; durableFacts?: string[] };
  /** What the engine reports about where and with what it runs (merged into Task.runs). */
  runContext?: import("./run-context.js").RunContextRuntime;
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
  /** Reviewer index (1-based) */
  index: number;
  /** Per-dimension scores from this reviewer */
  scores: { dimension: string; score: number; reasoning: string; evidence?: { file: string; line: number; note: string }[] }[];
  /** Reviewer's summary */
  summary: string;
  /** Weighted average score for this reviewer */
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
  /** Per-dimension scores from llm_review (consensus/median) */
  scores?: DimensionScore[];
  /** Weighted average score (1-5) from llm_review */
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
  llmReview?: string;            // LLM reviewer's detailed feedback
  scores?: DimensionScore[];     // aggregated dimension scores
  globalScore?: number;          // aggregated weighted score (1-5)
  timestamp: string;
  /** What triggered this assessment. Defaults to "initial" for backwards compatibility. */
  trigger?: AssessmentTrigger;
}

/**
 * Replace the current assessment on a TaskResult, archiving the old one in assessmentHistory.
 * Also tags the new assessment with the given trigger.
 */
export function setAssessment(result: TaskResult, assessment: AssessmentResult, trigger: AssessmentTrigger): void {
  if (result.assessment) {
    if (!result.assessmentHistory) result.assessmentHistory = [];
    result.assessmentHistory.push(result.assessment);
  }
  assessment.trigger = trigger;
  result.assessment = assessment;
}

// === Review Context (passed to LLM reviewers for richer assessment) ===

export interface ReviewContext {
  taskTitle: string;
  taskDescription: string;

  // --- Agent output ---
  /** Last assistant message from the agent conversation. */
  agentOutput?: string;
  /** Agent stderr (errors, warnings). */
  agentStderr?: string;
  /** Agent exit code. */
  exitCode?: number;
  /** Agent execution duration in ms. */
  duration?: number;

  // --- File activity ---
  filesCreated?: string[];
  filesEdited?: string[];

  // --- Execution metadata ---
  /** Total tool calls made by the agent. */
  toolCalls?: number;
  /** Summary of tools used (name → count). */
  toolsSummary?: string;

  // --- Execution transcript ---
  /**
   * Structured execution timeline built from the JSONL activity log.
   * Shows what the agent did step-by-step: tool calls, text messages, outcomes.
   * This is the primary evidence for reviewing non-file-based tasks.
   */
  executionSummary?: string;

  // --- Registered outcomes ---
  /** Explicit outcomes registered by the agent (files, text, URLs, JSON data). */
  outcomes?: TaskOutcome[];
}

// === Ask User (structured clarification questions) ===

export interface AskUserOption {
  label: string;
  description?: string;
}

export interface AskUserQuestion {
  /** Unique question key for matching answers (e.g. "auth-method") */
  id: string;
  /** The question text */
  question: string;
  /** Short label for compact display (max 30 chars) */
  header?: string;
  /** Pre-populated selectable options */
  options: AskUserOption[];
  /** Allow selecting multiple options (default: false) */
  multiple?: boolean;
  /** Whether to add a "Type your own answer" custom input (default: true) */
  custom?: boolean;
}

export interface AskUserAnswer {
  questionId: string;
  /** Labels of selected options */
  selected: string[];
  /** Custom text typed by user (if custom input was used) */
  customText?: string;
}

export interface AskUserRequest {
  questions: AskUserQuestion[];
}

// === Mission ===

export type MissionPauseReason = "budget";
export type MissionStatus = "draft" | "scheduled" | "recurring" | "active" | "paused" | "completed" | "failed" | "cancelled";

export interface Mission {
  id: string;
  name: string;         // "mission-1", "mission-2", or custom name
  data: string;         // JSON mission content (tasks, team, etc.)
  prompt?: string;      // original user prompt that generated this mission
  status: MissionStatus;
  /** Absolute deadline for the entire mission (ISO timestamp). */
  deadline?: string;
  /** Cron expression or ISO timestamp for scheduled execution. */
  schedule?: string;
  /** End date for recurring schedules (ISO timestamp). After this date the schedule stops firing and the mission transitions to completed. */
  endDate?: string;
  /** Minimum average score for the mission to be considered successful. */
  qualityThreshold?: number;
  /** Scoped notification rules — override or extend global rules for tasks in this mission. */
  notifications?: ScopedNotificationRules;
  /** How many times this mission has been executed. Incremented on each run (useful for recurring missions). */
  executionCount?: number;
  /**
   * Spending limit in USD for the whole mission (all its tasks' runs: retries, continuations and
   * recurring runs included). When what it spent reaches it, no new task starts (running ones
   * finish) and the mission pauses (pauseReason "budget"); raising or clearing it lets it go on.
   * See mission-cost.ts.
   */
  budgetUsd?: number;
  /** Why the mission is paused, when the orchestrator paused it on its own: "budget". */
  pauseReason?: MissionPauseReason;
  /**
   * The member (email) who created it, when known: its schedule's runs are this member's work
   * (their tasks carry requestedBy = owner). A run a member starts by hand carries that member.
   */
  owner?: string;
  /** What started it, when it was not a person: a trigger's delivery (its tasks carry it too). */
  origin?: WorkOrigin;
  /**
   * Where each of this mission's tasks' output files go once it finishes (the outputs cascade: instance
   * settings.outputs → agent → mission → task, the most specific wins): "bucket" (the instance's
   * bucket), "local" (this server's disk), absent = inherit. See outputs-storage.ts.
   */
  outputStorage?: import("./outputs-storage.js").OutputStorageChoice;
  createdAt: string;
  updatedAt: string;
}

/** Completion report for a mission — aggregated results across all tasks. */
export interface MissionReport {
  missionId: string;
  group: string;
  allPassed: boolean;
  totalDuration: number;           // ms, sum of all task durations
  tasks: {
    title: string;
    /** cancelled: stopped on purpose (killed, aborted, dependency cancelled), not a failure. */
    status: "done" | "failed" | "cancelled";
    duration: number;              // ms
    score?: number;                // global assessment score (1-5)
    filesCreated: string[];
    filesEdited: string[];
    outcomes?: TaskOutcome[];      // outcomes produced by this task
    /** A decision node took another branch: done without running (Task.result.skipped). */
    notReached?: boolean;
  }[];
  filesCreated: string[];          // aggregated across all tasks
  filesEdited: string[];           // aggregated across all tasks
  outcomes?: TaskOutcome[];        // aggregated outcomes across all tasks
  avgScore?: number;               // average assessment score
  /** Tasks a decision node left out (done without running), when any. */
  notReached?: number;
}

// === Runner Config ===

export interface RunnerConfig {
  runId: string;
  taskId: string;
  agent: AgentConfig;
  task: Task;
  polpoDir: string;
  cwd: string;
  /** Per-task output directory (.polpo/output/<taskId>/). Agents should write deliverables here. */
  outputDir: string;
  storage?: "file" | "sqlite" | "postgres";
  /** PostgreSQL connection URL (for storage: "postgres"). */
  databaseUrl?: string;
  /** UDS path for push-notifying the orchestrator on completion. */
  notifySocket?: string;
  /** Email domain allowlist (from settings or agent config). */
  emailAllowedDomains?: string[];
  /** The agent's browser egress proxy (settings.egressProxies[agent.browserEgress]). */
  browserEgress?: { name: string; url: string; tailnet?: import("./tailnet.js").TailnetEgressRef };
  /** Global reasoning level from settings — used as fallback for agents that don't specify one. */
  reasoning?: ReasoningLevel;
  /** Instance compaction settings (the agent's own `compaction` is applied on top by the engine). */
  compaction?: import("./context-compactor.js").CompactionSettings;
  /** The sandbox this run uses, already resolved from the cascade by the orchestrator. */
  sandbox?: import("./sandbox.js").EffectiveSandbox;
  /** Volumes this run selected (host mount paths for local sandboxes, buckets and keys for remote ones). */
  volumes?: import("./sandbox.js").ResolvedSandboxVolume[];
  /** WhatsApp message DB path (for whatsapp_* agent tools). */
  whatsappDbPath?: string;
  /** WhatsApp Baileys profile path (for whatsapp_send — creates a temporary connection). */
  whatsappProfilePath?: string;
  /**
   * Who the agent can talk to from this run (its communication lines when the run started): the
   * run's ask_agent / message_agent / escalate tools name them, and go through notifySocket.
   */
  agentLines?: { reachable: string[]; manager?: string; mode: import("./agent-lines.js").AgentLinesMode };
}

// === Polpo File Config (.polpo/polpo.json — persistent project configuration) ===

export interface PolpoFileConfig {
  project: string;
  /** Multiple teams — each with its own agents.
   *  @since 0.2 — replaces the old singular `team` field. */
  teams: Team[];
  settings: PolpoSettings;
  providers?: Record<string, ProviderConfig>;

  // ── Ink registry metadata (optional) ──

  /** Semantic version (e.g. "1.0.0"). Used by Ink registry for company package identification. */
  version?: string;
  /** Author name or "Name <email>" string. */
  author?: string;
  /** Searchable tags for registry discovery (e.g. ["saas", "startup", "fullstack"]). */
  tags?: string[];
}

/** Shape that parseConfig() accepts from disk — supports both old `team` and new `teams`. */
export interface PolpoFileConfigRaw {
  project?: string;
  /** @deprecated Use `teams` instead. Kept for backward-compatible migration. */
  team?: Team;
  teams?: Team[];
  settings?: Partial<PolpoSettings>;
  providers?: Record<string, ProviderConfig>;
}

// === Provider Config ===

/** Wire protocols a custom provider / gateway can speak. */
export type ProviderApi = "openai-completions" | "openai-responses" | "anthropic-messages" | "azure-openai-responses";

/**
 * How the provider key is sent to a custom endpoint.
 * - none: keyless (local Ollama / vLLM / LM Studio)
 * - bearer: `Authorization: Bearer <key>`
 * - x-api-key: `x-api-key: <key>`
 * - header: `<headerName>: <prefix><key>`
 */
export interface ProviderAuthConfig {
  type: "none" | "bearer" | "x-api-key" | "header";
  /** Header name for type "header" (e.g. "api-key", "cf-aig-authorization"). */
  headerName?: string;
  /** Optional value prefix for type "header" (e.g. "Bearer "). */
  prefix?: string;
  /** Environment variable used as fallback when no key is stored in the vault. */
  envVar?: string;
}

/**
 * Provider entry in polpo.json `providers`.
 *
 * For built-in pi-ai providers (anthropic, openai, ...) only `baseUrl`/`api`/`models`
 * act as overrides. Any other id is a custom provider / gateway. Secrets never live
 * here: keys and secret headers are stored encrypted in the vault (owner "$providers").
 */
export interface ProviderConfig {
  /** Display name. */
  label?: string;
  /** Wizard preset this provider was created from (openrouter, litellm, ollama, ...). */
  preset?: string;
  /** Built-in provider this endpoint proxies (catalog metadata is reused for its models). */
  proxyFor?: string;
  /** Override base URL for the provider (e.g. custom proxy, Ollama, vLLM). */
  baseUrl?: string;
  /** API compatibility mode for custom endpoints. */
  api?: ProviderApi;
  /** How the key is sent. Default: bearer (x-api-key for anthropic-messages); legacy entries without auth are keyless. */
  auth?: ProviderAuthConfig;
  /** Static, NON-secret headers sent with every request. */
  headers?: Record<string, string>;
  /** Provider-wide compatibility flags (whitelisted per API). */
  compat?: Record<string, unknown>;
  /** Allow private/internal network targets (localhost, RFC1918, Tailscale CGNAT, ULA). */
  allowPrivateNetwork?: boolean;
  /** Request timeout in ms. */
  timeoutMs?: number;
  /** SDK-level retries. */
  maxRetries?: number;
  /** Custom model definitions for this provider (used with custom endpoints). */
  models?: CustomModelDef[];
}

/** Custom model definition for non-catalog providers (Ollama, vLLM, LM Studio, gateways, etc.) */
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
  /** Context window size in tokens. Default: 128000 */
  contextWindow?: number;
  /** Max output tokens. Default: 8192 */
  maxTokens?: number;
  /** Per-model compatibility flags (override provider-level compat). */
  compat?: Record<string, unknown>;
}

// === Model Config (primary + fallbacks) ===

export interface ModelConfig {
  /** Primary model spec (e.g. "anthropic:claude-opus-4-6"). */
  primary?: string;
  /** Ordered fallback models — tried when primary fails. */
  fallbacks?: string[];
}

/** Model allowlist entry with optional alias. */
export interface ModelAllowlistEntry {
  /** Display alias for this model (e.g. "Sonnet", "GPT"). */
  alias?: string;
  /** Per-model parameter overrides. */
  params?: Record<string, unknown>;
}

// === Config (.polpo/polpo.json) ===

export interface PolpoConfig {
  version: string;
  project: string;
  teams: Team[];
  tasks: Omit<Task, "status" | "retries" | "result" | "createdAt" | "updatedAt">[];
  settings: PolpoSettings;
  /** Per-provider API key and base URL overrides. */
  providers?: Record<string, ProviderConfig>;
}

export interface BrandingConfig {
  /** Primary product name shown in navigation chrome. */
  productName?: string;
  /** Short secondary label shown below the product name. */
  tagline?: string;
  /** HTTPS image URL or the managed `/api/v1/config/branding/logo` asset. */
  logoUrl?: string;
  /** The logo in dark mode (falls back to logoUrl): HTTPS image URL or the managed `/api/v1/config/branding/logo-dark` asset. */
  logoDarkUrl?: string;
  /** How the logo is shown: "box" (default) in a tile, "none" bare (no background, same height). */
  logoFrame?: BrandingLogoFrame;
}

export const BRANDING_LOGO_FRAMES = ["box", "none"] as const;
export type BrandingLogoFrame = (typeof BRANDING_LOGO_FRAMES)[number];

export interface PolpoSettings {
  /** The instance's autonomy ceiling and rules (docs/autonomy.md). */
  autonomy?: import("./autonomy.js").AutonomyPolicy;
  maxRetries: number;
  workDir: string;
  logLevel: "quiet" | "normal" | "verbose";
  /** Instance-wide UI branding. Unlike themes, this is shared by every user. */
  branding?: BrandingConfig;
  /** The dashboard's default look for everyone (theme, palette, custom colours); a person may still customize their browser. */
  appearance?: import("./appearance.js").AppearanceSettings;
  taskTimeout?: number;            // default timeout per task (ms). Default: 30min
  staleThreshold?: number;         // ms idle before agent considered stale. Default: 5min
  defaultRetryPolicy?: RetryPolicy;
  /** Whether missions can define volatile agents in their team: section. Default: true */
  enableVolatileTeams?: boolean;
  /** When to clean up volatile agents: "on_complete" (default) removes them when the mission
   *  finishes, "manual" keeps them until the user explicitly removes them or the mission is deleted */
  volatileCleanup?: "on_complete" | "manual";
  /** Max fix attempts per review cycle before falling back to full retry. Default: 2 */
  maxFixAttempts?: number;
  /** Max auto-answer rounds per task when agent asks questions. Default: 2 */
  maxQuestionRounds?: number;
  /** Max deadlock resolution attempts per task. Default: 2 */
  maxResolutionAttempts?: number;
  /** Auto-correct correctable expectations (e.g. file_exists paths) on assessment failure. Default: true */
  autoCorrectExpectations?: boolean;
  /** Skills to load into the orchestrator's system prompt.
   *  Skill names are resolved against the pool (project + global). */
  orchestratorSkills?: string[];
  /** Model for orchestrator LLM calls (question detection, deadlock, missions).
   *  Can be a simple string ("anthropic:claude-opus-4-6") or a ModelConfig with fallbacks. */
  orchestratorModel?: string | ModelConfig;
  /** The orchestrator's display name in chats, channels, MCP and its system prompt (1–40 chars).
   *  Default "Polpo". Independent of branding.productName. */
  orchestratorName?: string;
  /** Polpo's voice replies in chats (Telegram); default "off". Polpo can change it (set_voice_replies). */
  voiceReplies?: VoiceReplyMode;
  /** Image generation model for the media primitive (generateImage / editImage, the image_generate tool,
   *  image nodes): "gateway:provider/model", e.g. "vercel-ai-gateway:openai/gpt-image-2" (see media.ts). */
  imageModel?: string;
  /** Vision model for image analysis (the image_analyze tool) when the agent's own model does not see
   *  images (harness / CLI agents, text-only models): a Polpo "provider:model" whose input includes
   *  images, e.g. "amazon-bedrock:global.anthropic.claude-sonnet-5-5". Unset: the first connected
   *  vision-capable provider's model. */
  visionModel?: string;
  /** Media: the image fallback model, the gateway key (vault entry), limits and the media log's retention. */
  media?: import("./media.js").MediaSettings;
  /** Backup: off-host backups of the instance (restic for files, WAL-G or pg_dump for Postgres) to an S3-compatible bucket (see backup.ts). */
  backup?: import("./backup.js").BackupSettings;
  /** Costs: the monthly budget and its alert thresholds, compute rates per provider and computer (estimates), subscription estimates (see costs.ts). */
  costs?: import("./costs.js").CostSettings;
  /** Decision model for decide() (typed decisions with probabilities): "vercel-ai-gateway:typesafe-ai/jev",
   *  or { gateway, model, fallback?, credentialRef?, credentialField?, zeroDataRetention? } (see decisions.ts). */
  decisionModel?: import("./decisions.js").DecisionModelSetting;
  /** Decisions: what happens without a decision model, and the decision log's retention. */
  decisions?: import("./decisions.js").DecisionSettings;
  /** Model allowlist — when set, only these models can be used.
   *  Keys are model specs (e.g. "anthropic:claude-opus-4-6"), values are aliases/params. */
  modelAllowlist?: Record<string, ModelAllowlistEntry>;
  /** Global reasoning / deep thinking level for orchestrator LLM calls (chat, plan generation, assessment).
   *  "off" disables thinking (default). Can be overridden per-agent via AgentConfig.reasoning.
   *  Higher levels produce better results but are slower and more expensive. */
  reasoning?: ReasoningLevel;
  /** Storage backend for tasks, missions, and runs. Default: "file" (filesystem JSON).
   *  "postgres" requires @polpo-ai/drizzle and a databaseUrl. */
  storage?: "file" | "sqlite" | "postgres";
  /** PostgreSQL connection URL (required when storage is "postgres").
   *  Example: "postgres://user:pass@localhost:5432/polpo" */
  databaseUrl?: string;
  /** Days of orchestrator event logs to keep; older ones are removed at startup and daily.
   *  0 keeps them forever. Default: 30 */
  logRetentionDays?: number;
  /** How long conversations and task runs are compacted when they fill the model's window. */
  compaction?: import("./context-compactor.js").CompactionSettings;
  /**
   * After a chat turn in which the model did not update the thread state, a cheap model (the
   * compaction summary model) fills in a missed topic switch, the topic's summary and settled facts
   * (docs/autonomy.md §8). Default true.
   */
  threadReview?: boolean;
  /** Progressive tool discovery for agents and Polpo (tools_search / tools_load). */
  tools?: import("./progressive-tools.js").ToolsSettings;
  /** How much of their dependencies' results tasks receive in their prompt (characters per dependency, in total). */
  dependencyResults?: import("./dependency-results.js").DependencyResultsSettings;
  /** Where task outputs live: this server's disk (default) or a bucket of the storage registry. */
  outputs?: import("./outputs-storage.js").OutputsSettings;
  /** Agent configuration management. */
  agents?: {
    versioning?: {
      /**
       * An API or MCP update without publish/deploy flags also publishes the draft and deploys it
       * to production, so existing clients keep their immediate effect. Default true. The dashboard
       * always goes through draft → publish → deploy.
       */
      autoDeployApiUpdates?: boolean;
    };
  };
  /** Skill lifecycle: draft, publish to production, rollback. */
  skills?: {
    versioning?: {
      /**
       * An API, MCP or Polpo chat change to a skill without a publish flag is published to production
       * at once ("Applied directly"), so existing clients keep their immediate effect. Default true.
       * The dashboard always edits the draft and publishes explicitly.
       */
      autoPublishApiUpdates?: boolean;
    };
  };
  /** Where agents' tools run: default sandbox and what lower levels may choose. */
  sandbox?: import("./sandbox.js").SandboxSettings;
  /** Persistent machines agents work on (agent.defaultComputer); "host" (this server) is implicit. */
  computers?: import("./computers.js").ComputerConfig[];
  /** Max assessment retries when all reviewers fail before falling back to fix/retry. Default: 1 */
  maxAssessmentRetries?: number;
  /** Max concurrent agent processes. Default: unlimited (undefined). */
  maxConcurrency?: number;
  /** Approval gates — checkpoints that block task/mission execution until approved. */
  approvalGates?: ApprovalGate[];
  /** Notification system — routes events to external channels (Slack, email, Telegram). */
  notifications?: NotificationsConfig;
  /**
   * Built-in browser notifications: what waits for a person (approvals, decisions, questions,
   * takeover requests) is sent to every browser that enabled notifications, with no channel or rule.
   * `{ enabled: false }` turns them off; `events` replaces the default list.
   */
  browserNotifications?: { enabled?: boolean; events?: string[] };
  /**
   * Native iOS push through APNs (token-based auth). Every field falls back to its environment
   * variable (APNS_KEY_PATH, APNS_KEY_ID, APNS_TEAM_ID, APNS_BUNDLE_ID, APNS_EXPO_BUNDLE_ID);
   * the environment wins when both are set. See docs/mobile-push.md.
   */
  apns?: ApnsSettings;
  /** Default escalation policy — defines escalation chain when tasks fail repeatedly. */
  escalationPolicy?: EscalationPolicy;
  /** SLA monitoring configuration. */
  sla?: SLAConfig;
  /** Enable the scheduling engine. Default: true if any mission has a schedule. */
  enableScheduler?: boolean;
  /** Default quality threshold for missions (1-5). Missions below this score are marked failed. */
  defaultQualityThreshold?: number;
  /** Allowed recipient email domains — applies to all agents (can be overridden per-agent). */
  emailAllowedDomains?: string[];
  /** Named egress proxies for agents' browsers (agent.browserEgress): { home: "socks5://100.101.55.7:1080" }. */
  egressProxies?: Record<string, string>;
  /**
   * What remote computers with an egress do while their proxy does not answer, when they set no
   * egressFailurePolicy of their own: "block", "direct" or "pause" (tailnet.ts). Absent: "block"
   * for computers with egressMode "full", "direct" for browser-only egress.
   */
  egressFailurePolicy?: import("./tailnet.js").EgressFailurePolicy;
  /** Tailscale inside remote computers, so their browser can reach a tailnet-only egress proxy (see tailnet.ts). */
  tailscale?: import("./tailnet.js").TailscaleSettings;
  /** Official agent harnesses (Claude Code, Codex, OpenCode) agents may run on (agent.engine), with their credentials (vault references). */
  harnesses?: import("./harnesses.js").HarnessesSettings;
  /**
   * Model gateways (model-gateways.ts): named upstreams with a vault credential reference, pricing,
   * budget (alert / hold-new levels) and rate limits. Mutable; every change is logged (.polpo/engine-changes.json).
   */
  gateways?: import("./model-gateways.js").ModelGateway[];
  /** Engine profiles (engine-profiles.ts): harness + gateway + model + params + preferred computers. */
  engineProfiles?: import("./engine-profiles.js").EngineProfile[];
  /** The instance level of the engine cascade: the profile of agents with no engine and no model of their own. */
  defaultEngineProfile?: string;
  /**
   * Subscription usage rules per account (subscription-usage.ts): "cli:<account>" or "gateway:<id>"
   * → { rules: [{ threshold, window, action, profileId?, autoResume? }] }. Without rules an account
   * only notifies at 85% and 100%.
   */
  subscriptionUsage?: import("./subscription-usage.js").SubscriptionUsageSettings;
  /** Connectors (MCP servers): network policy and defaults. */
  connectors?: {
    /** Allow remote connectors on private / local network addresses (and http:// on localhost). Default false. */
    allowPrivateNetwork?: boolean;
    /** Default tool call timeout in ms (per-connector toolTimeoutMs wins). Default 60000. */
    toolTimeoutMs?: number;
  };
  /** Polpo's own MCP server (/mcp). */
  mcp?: {
    /** Toolsets offered to MCP clients ("all", "default" or names such as core, tasks, admin). Default: every toolset except admin. POLPO_MCP_TOOLSETS wins. */
    toolsets?: string[];
    /**
     * Named keys that open /mcp, each with its scopes: the value is in a vault entry (keyRef; a field
     * named key, apiKey or token). Scopes: polpo:read, polpo:work, polpo:files, polpo:messages,
     * polpo:connectors, polpo:computers, polpo:vault, polpo:admin; default read and work.
     */
    keys?: Array<{ name: string; keyRef: import("./vault-ref.js").VaultRef; scopes?: string[] }>;
  };
  /**
   * Artifact size limits: maxBytes (one content, default 100 MB), inlineBytes (larger contents are kept
   * as blob files, default 256 KB), maxEditBytes (largest content changed in place or read by part,
   * default 50 MB), maxTotalBytes (every artifact of the instance, default 20 GB) and versions
   * { maxCount (1000), maxTotalBytes (1 GB) } per artifact.
   */
  artifacts?: import("./artifacts.js").ArtifactSettings;
}

// === Polpo State (persisted in .polpo/state.json) ===

export interface PolpoState {
  project: string;
  teams: Team[];
  tasks: Task[];
  processes: AgentProcess[];
  startedAt?: string;
  completedAt?: string;
}

// === Multi-team helpers ===

/** Get all agents across all teams (flattened). */
export function getAllAgents(teams: Team[]): AgentConfig[] {
  return teams.flatMap(t => t.agents);
}

/** Find a specific agent by name across all teams. */
export function findAgent(teams: Team[], agentName: string): AgentConfig | undefined {
  for (const t of teams) {
    const agent = t.agents.find(a => a.name === agentName);
    if (agent) return agent;
  }
  return undefined;
}

/** Find the team an agent belongs to. */
export function findAgentTeam(teams: Team[], agentName: string): Team | undefined {
  return teams.find(t => t.agents.some(a => a.name === agentName));
}

// === Project Config (legacy JSON format) ===

/** @deprecated Legacy project config stored in config.json */
export interface ProjectConfig {
  project: string;
  judge?: string;
  agent?: string;
  model?: string;
}

// === Approval Gates ===

export type ApprovalGateHandler = "auto" | "human";

export interface ApprovalGateCondition {
  /** JS-like expression evaluated against the hook payload.
   *  For "auto" gates — if condition passes, task proceeds. If it fails, task is blocked.
   *  For "human" gates — condition determines WHEN to trigger the gate. */
  expression: string;
}

export interface ApprovalGate {
  /** Unique gate ID. */
  id: string;
  /** Human-readable name. */
  name: string;
  /** "auto" = system evaluates condition. "human" = blocks for human approval. */
  handler: ApprovalGateHandler;
  /** Which lifecycle hook triggers this gate. */
  hook: string;
  /** Optional condition — when to activate the gate. */
  condition?: ApprovalGateCondition;
  /** Notification channels to alert on gate activation (for "human" gates). */
  notifyChannels?: string[];
  /** Timeout in ms (for "human" gates). 0 = no timeout. */
  timeoutMs?: number;
  /** Action when timeout expires. Default: "reject". */
  timeoutAction?: "approve" | "reject";
  /** Priority within the same hook point. Lower = first. Default: 100. */
  priority?: number;
  /** Max revision rounds before only approve/reject is allowed. Default: 3. */
  maxRevisions?: number;
  /** Include task outcomes as attachments in the approval notification. */
  includeOutcomes?: boolean;
}

/** withdrawn: nobody has to answer it any more (the agent asked again with a newer version, or what it was for is over). */
export type ApprovalStatus = "pending" | "approved" | "rejected" | "timeout" | "withdrawn";

/** gate: a task's approval gate; action: one tool call an agent wants to make; intent: a plan of actions (docs/autonomy.md §4). */
export type ApprovalKind = "gate" | "action" | "intent";
/**
 * How a person may answer an action or a plan: run it once, always allow it, run it with changes,
 * ask the agent to change it and ask again (revise: nothing runs), refuse.
 */
export type ApprovalAnswer = "once" | "always" | "edit" | "revise" | "no";
/** Where a request comes from: the conversation (chat or task) that waits for it. */
export interface ApprovalOrigin {
  agent?: string;
  sessionId?: string;
  messageId?: string;
  toolCallId?: string;
  taskId?: string;
  missionId?: string;
  runId?: string;
  topicId?: string;
  /** chat, task, endpoint, channel_peer */
  context?: string;
}
/** What the person sees before answering. */
export interface ApprovalPreview {
  title: string;
  summary?: string;
  tool?: string;
  args?: unknown;
  fields?: Array<{ label: string; value: string }>;
  media?: string[];
  /** A new version of an earlier request (the person asked for changes, or the agent asked again). */
  revision?: ApprovalRevision;
}
/** What a new version changes from the request it follows. */
export interface ApprovalRevision {
  /** 2 for the first new version. */
  number: number;
  /** The request it follows. */
  previousId: string;
  /** What the person asked to change. */
  asked?: string;
  /** What is different from the previous version (before absent: new; after absent: gone). */
  changes?: Array<{ label: string; before?: string; after?: string }>;
}

export interface ApprovalRequest {
  /** Unique request ID. */
  id: string;
  /** Gate that triggered this request. */
  gateId: string;
  /** Gate name (denormalized for display). */
  gateName: string;
  /** Related task ID, if applicable. */
  taskId?: string;
  /** Related mission ID, if applicable. */
  missionId?: string;
  /** Current status. */
  status: ApprovalStatus;
  /** Hook payload snapshot at time of request. */
  payload: unknown;
  /** When the request was created. */
  requestedAt: string;
  /** When the request was resolved (approved/rejected/timeout). */
  resolvedAt?: string;
  /** Who resolved it (user ID, "system", "timeout"). */
  resolvedBy?: string;
  /** Optional resolution note. */
  note?: string;
  /** What is being approved (absent on older requests: a gate). */
  kind?: ApprovalKind;
  origin?: ApprovalOrigin;
  preview?: ApprovalPreview;
  /** Why it asks: the autonomy decision (reason, and the layer/rule it comes from). */
  decision?: { reason: string; source: string };
  /** The answers offered (actions: once, always, edit, revise, no). */
  answers?: ApprovalAnswer[];
  /** The answer given, with the edited arguments for "edit"; a withdrawn request says which one took its place. */
  resolution?: { answer?: ApprovalAnswer; editedArgs?: unknown; replacedBy?: string };
}

// === Channel Gateway & Peer Identity ===

/** Supported messaging channel types for inbound message routing. */
export type ChannelType = "telegram" | "whatsapp" | "whatsapp-business" | "slack" | "discord" | "webchat" | "webhook";

/**
 * Peer identity — represents a person talking to the bot from a messaging channel.
 * Inspired by OpenClaw's session key model but adapted for orchestrator use-cases.
 *
 * A peer is identified by their channel-specific ID (e.g., Telegram chatId, WhatsApp phone).
 * Identity links allow the same person on multiple channels to share a session.
 */
export interface PeerIdentity {
  /** Canonical peer ID (format: "channel:externalId", e.g. "telegram:123456789"). */
  id: string;
  /** Channel type. */
  channel: ChannelType;
  /** Channel-specific external ID (chatId, phone number, user ID, etc.). */
  externalId: string;
  /** Display name (from channel profile, if available). */
  displayName?: string;
  /** When this peer was first seen. */
  firstSeenAt: string;
  /** When this peer last sent a message. */
  lastSeenAt: string;
  /** Linked canonical identity — allows cross-channel session sharing.
   *  If set, this peer shares sessions with the peer identified by this ID. */
  linkedTo?: string;
}

/**
 * DM access policy — controls who can message the bot.
 * Modeled after OpenClaw's 4-tier DM security model.
 */
export type DmPolicy = "pairing" | "allowlist" | "open" | "disabled";

/** Pairing request — pending approval for a new peer to talk to the bot. */
export interface PairingRequest {
  /** Unique request ID. */
  id: string;
  /** Peer requesting access. */
  peerId: string;
  /** Channel type. */
  channel: ChannelType;
  /** Channel-specific external ID. */
  externalId: string;
  /** Display name of the requester. */
  displayName?: string;
  /** Short pairing code sent to the user. */
  code: string;
  /** When the request was created. */
  createdAt: string;
  /** When the request expires (1 hour from creation). */
  expiresAt: string;
  /** Whether the request has been resolved. */
  resolved: boolean;
}

/**
 * Channel gateway configuration — extends notification channel config
 * with inbound message handling settings.
 */
export interface ChannelGatewayConfig {
  /** DM access policy. Default: "allowlist". */
  dmPolicy?: DmPolicy;
  /** Allowlist of external IDs that can message the bot.
   *  Use "*" to allow all (only with dmPolicy="open"). */
  allowFrom?: string[];
  /** Enable inbound message routing (chat with orchestrator). Default: false. */
  enableInbound?: boolean;
  /** Minutes of inactivity before a new session starts. 0 = never expire. Default: 60. */
  sessionIdleMinutes?: number;
  /**
   * How channel conversations map to chat sessions. Default: "per-peer".
   * - "per-peer": each peer keeps its own sessions, one per interlocutor
   *   (orchestrator or agent), separate from the web UI.
   * - "shared": the channel continues the latest session of the same
   *   interlocutor, the same one the web UI resumes.
   */
  sessionMode?: ChannelSessionMode;
  /** Per-agent overrides of sessionMode / sessionIdleMinutes, keyed by agent name. */
  agentSessions?: Record<string, ChannelSessionSettings>;
  /**
   * Dedicate this channel (e.g. its own Telegram bot) to one agent: every message
   * goes to that agent and /agent is disabled. Unset = orchestrator with /agent.
   */
  agent?: string;
  /**
   * Answer this channel through an agent endpoint (its id) instead of an agent: every person
   * (a group: the group) is one of the endpoint's users, with their own memory and conversation,
   * only the endpoint's tools and no vault: the isolation of the public API. Takes the place of
   * agent; who may write, commands and operator takeover stay the channel's.
   */
  endpoint?: string;
  /** With an endpoint in task mode: what the person reads while the task runs (its result follows). */
  endpointAck?: string;
  /**
   * Live progress while the agent works: "tools" sends one short line per notable step
   * ("🔎 Searching the web…", "🧭 Opening example.com…"), at most one every few seconds and six
   * per turn; "off" (default) only keeps the typing indicator alive.
   */
  progress?: "off" | "tools";
  /**
   * Conversation pipe: deliver chat replies through another channel instead of this one
   * (e.g. messages in from a webhook, replies out on Telegram). Unset = reply here.
   */
  replyTo?: ChannelReplyTarget;
  /**
   * Which group messages get an answer. "mentions" (default): mentions, replies to the bot and
   * commands. "intent": those, plus the messages a fast classifier (TypeSafe Jev, needs
   * TYPESAFE_API_KEY) judges this bot's agent should answer; without a key it stays "mentions".
   */
  groupReplies?: "mentions" | "intent";
  /** groupReplies "intent": how sure the classifier must be (0–1) before the agent joins in. Default 0.7. */
  intentThreshold?: number;
  /**
   * Telegram: the answer appears while it is being written (one message, updated about every
   * second, then the final text). Default off: the answer arrives whole.
   */
  liveReplies?: boolean;
  /**
   * Telegram: the bot's menu button opens this Mini App (an https page) instead of the command list.
   * Absent: the usual menu.
   */
  miniApp?: { text: string; url: string };
  /**
   * Telegram: agents may ask for payments in Telegram Stars (invoices); payment checks are answered and
   * paid invoices arrive as events. Default off: invoices are refused and so are payments.
   */
  starsPayments?: boolean;
  /**
   * Who may use slash commands (/help, /new, /agent, /pair…). "all" (default): everyone allowed to write;
   * "operators": only operators (WhatsApp Business: business.operators; elsewhere: people paired or in allowFrom);
   * "none": nobody, every message is chat. A WhatsApp Business channel facing customers always uses "operators".
   */
  commands?: "all" | "operators" | "none";
}

/** Channel a conversation reply is delivered through. */
export interface ChannelReplyTarget {
  /** Channel name (key of notifications.channels). */
  channel: string;
  /** Chat on the target channel; default: the channel's chat ID, or its only paired person (Telegram). */
  chatId?: string;
  /** Show the incoming message on the target before the reply. Default: true. */
  echoInbound?: boolean;
}

/** Session mapping strategy for inbound channel conversations. */
export type ChannelSessionMode = "per-peer" | "shared";

/** Session behaviour for one interlocutor on a channel. */
export interface ChannelSessionSettings {
  sessionMode?: ChannelSessionMode;
  /** 0 = never expire. */
  sessionIdleMinutes?: number;
}

/**
 * Presence entry — lightweight, ephemeral tracking of connected peers.
 * Inspired by OpenClaw's in-memory presence with TTL.
 */
export interface PresenceEntry {
  /** Peer ID (format: "channel:externalId"). */
  peerId: string;
  /** Display name. */
  displayName?: string;
  /** Channel type. */
  channel: ChannelType;
  /** Last activity timestamp (ISO). */
  lastActivityAt: string;
  /** What the peer is doing ("idle" | "chatting" | "approving"). */
  activity: "idle" | "chatting" | "approving";
}

// === Notification System ===

export type NotificationChannelType = "slack" | "email" | "telegram" | "whatsapp" | "whatsapp-business" | "webhook" | "push" | "expo-push";

export interface NotificationChannelConfig {
  type: NotificationChannelType;
  /** Slack: webhook URL. */
  webhookUrl?: string;
  /** Email: recipient addresses. */
  to?: string[];
  /** Email: provider ("smtp" | "resend" | "sendgrid"). */
  provider?: string;
  /** API key (direct value or "${ENV_VAR}" reference). */
  apiKey?: string;
  /** Telegram: bot token. */
  botToken?: string;
  /** Telegram: chat ID. */
  chatId?: string;
  /** WhatsApp: credentials directory path (relative to .polpo/). Defaults to "whatsapp-profiles/default". */
  profileDir?: string;
  /** Webhook: target URL. */
  url?: string;
  /** Webhook: custom headers. */
  headers?: Record<string, string>;
  /**
   * Webhook: shared secret for inbound messages (direct value or "${ENV_VAR}").
   * Callers send it as "Authorization: Bearer <secret>" to POST /api/v1/channels/<name>/inbound.
   */
  inboundSecret?: string;
  /** Push: VAPID public key. Defaults to the generated project key. */
  vapidPublicKey?: string;
  /** Push: VAPID private key. Defaults to the generated project key. */
  vapidPrivateKey?: string;
  /** Push: VAPID subject ("mailto:" or "https:" contact). */
  vapidSubject?: string;
  /** Push: message TTL in seconds. */
  ttl?: number;
  /** Push: delivery urgency. */
  urgency?: "very-low" | "low" | "normal" | "high";
  /** SMTP host. */
  host?: string;
  /** SMTP port. */
  port?: number;
  /** SMTP from address. */
  from?: string;
  /** WhatsApp Business (Meta Cloud API): the phone number's id. */
  phoneNumberId?: string;
  /** WhatsApp Business: the WhatsApp Business Account id (templates, subscriptions). */
  wabaId?: string;
  /** WhatsApp Business: Graph API version. Default "v23.0". */
  graphApiVersion?: string;
  /** WhatsApp Business: the system user's access token (vault reference, owner "$channels", set from the dashboard). */
  accessTokenRef?: import("./vault-ref.js").VaultRefLike;
  /** WhatsApp Business: the Meta app's secret, to verify webhook signatures (vault reference, owner "$channels"). */
  appSecretRef?: import("./vault-ref.js").VaultRefLike;
  /** WhatsApp Business: the webhook verify token (vault reference, owner "$channels"). */
  verifyTokenRef?: import("./vault-ref.js").VaultRefLike;
  /** WhatsApp Business: who it talks to, limits and policies (see whatsapp-business.ts). */
  business?: import("./whatsapp-business.js").WaBusinessSettings;
  /**
   * Slack inbound (Socket Mode): the bot token (xoxb-) and the app-level token (xapp-) live in the
   * vault (owner "$channels", set from the dashboard), never here. `chatId` is the default Slack
   * channel id notifications are posted to with the bot token.
   */
  slack?: SlackChannelSettings;
  /** Channel gateway config — enables inbound message routing for this channel. */
  gateway?: ChannelGatewayConfig;
}

/** Slack inbound settings (no secrets: the tokens are in the vault). */
export interface SlackChannelSettings {
  /**
   * In Slack channels: "mentions" (default) answers messages that mention the bot, replies in its
   * threads and /polpo; "all" answers every message of an enabled channel.
   */
  channelMessages?: "mentions" | "all";
}

export type NotificationSeverity = "info" | "warning" | "critical";

/**
 * JSON-based condition for notification rule filtering.
 *
 * Supports:
 *   - Single comparison: { "field": "status", "op": "==", "value": "failed" }
 *   - Logical AND:       { "and": [ ...conditions ] }
 *   - Logical OR:        { "or": [ ...conditions ] }
 *   - Logical NOT:       { "not": condition }
 *   - Inclusion:         { "field": "tags", "op": "includes", "value": "urgent" }
 *   - Existence:         { "field": "error", "op": "exists" }
 *
 * Fields are dot-paths resolved on the event data (e.g. "task.status", "score").
 */
export type ConditionOp = "==" | "!=" | ">" | ">=" | "<" | "<=" | "includes" | "not_includes" | "exists" | "not_exists";

export interface ConditionExpr {
  field: string;
  op: ConditionOp;
  value?: string | number | boolean | null;
}

export interface ConditionAnd {
  and: NotificationCondition[];
}

export interface ConditionOr {
  or: NotificationCondition[];
}

export interface ConditionNot {
  not: NotificationCondition;
}

export type NotificationCondition = ConditionExpr | ConditionAnd | ConditionOr | ConditionNot;

export interface NotificationRule {
  /** Unique rule ID. */
  id: string;
  /** Human-readable name. */
  name: string;
  /** Event patterns to match (glob-style: "task:*", "mission:completed"). */
  events: string[];
  /** Optional JSON condition on the event payload. No eval — pure data. */
  condition?: NotificationCondition;
  /** Channels to notify (references to channel IDs in config). */
  channels: string[];
  /** Severity level. Default: "info". */
  severity?: NotificationSeverity;
  /** Mustache-style template for the notification body. */
  template?: string;
  /** Minimum interval between notifications for the same rule (ms). */
  cooldownMs?: number;
  /** Attach task outcomes to the notification (files sent as attachments). Default: false. */
  includeOutcomes?: boolean;
  /** Only include outcomes of these types. When omitted, all types are included. */
  outcomeFilter?: OutcomeType[];
  /** Max file size per attachment in bytes. Files larger than this are skipped. Default: 10MB. */
  maxAttachmentSize?: number;
  /** Action triggers — executed when the rule fires, in addition to sending notifications. */
  actions?: NotificationAction[];
}

// === Notification Action Triggers ===

/** Action types that can be triggered by notification rules. */
export type NotificationActionType = "create_task" | "execute_mission" | "run_script" | "send_notification";

/** Base action interface. */
interface NotificationActionBase {
  type: NotificationActionType;
}

/** Create a task when the rule fires. */
export interface CreateTaskAction extends NotificationActionBase {
  type: "create_task";
  title: string;
  description: string;
  assignTo: string;
  expectations?: TaskExpectation[];
}

/** Execute an existing mission when the rule fires. */
export interface ExecuteMissionAction extends NotificationActionBase {
  type: "execute_mission";
  missionId: string;
}

/** Run a shell script when the rule fires. */
export interface RunScriptAction extends NotificationActionBase {
  type: "run_script";
  command: string;
  /** Max execution time in ms. Default: 30000. */
  timeoutMs?: number;
}

/** Send an additional notification to different channels. */
export interface SendNotificationAction extends NotificationActionBase {
  type: "send_notification";
  channel: string;
  title: string;
  body: string;
  severity?: NotificationSeverity;
}

export type NotificationAction = CreateTaskAction | ExecuteMissionAction | RunScriptAction | SendNotificationAction;

/** APNs credentials for native iOS push (settings.apns). The .p8 key itself never goes in the config. */
export interface ApnsSettings {
  /** Path of the .p8 signing key (absolute, or relative to .polpo/). */
  keyPath?: string;
  /** The key's id (10 characters, from the Apple Developer account). */
  keyId?: string;
  /** The Apple team id. */
  teamId?: string;
  /** Bundle id of the native iOS app (the APNs topic). Default "zhc.polpo.ios". */
  bundleId?: string;
  /** Bundle id of the Expo app, for its Live Activity tokens. Default "zhc.polpo.sh". */
  expoBundleId?: string;
}

/** Language of the default notification texts (rules without their own template). */
export type NotificationLanguage = "it" | "en";

/** The languages the default notification texts are written in. */
export const NOTIFICATION_LANGUAGES: readonly NotificationLanguage[] = ["it", "en"];

/** A notification language from a setting ("it", "IT", "it-IT" → "it"), or undefined when it is not one. */
export function normalizeNotificationLanguage(value: unknown): NotificationLanguage | undefined {
  if (typeof value !== "string") return undefined;
  const base = value.trim().toLowerCase().split(/[-_]/)[0];
  return (NOTIFICATION_LANGUAGES as readonly string[]).includes(base) ? base as NotificationLanguage : undefined;
}

export interface NotificationsConfig {
  channels: Record<string, NotificationChannelConfig>;
  rules: NotificationRule[];
  /**
   * Language of the default titles and bodies ("it" or "en"; default "en"). Rules with their own
   * `template` keep their text as written.
   */
  language?: NotificationLanguage;
}

/**
 * Scoped notification rules — can be attached to a Task or Mission to override
 * or extend the global notification rules.
 *
 * Precedence: task > mission > global.
 * - Default: more-specific scope **replaces** global rules for matching events.
 * - With `inherit: true`: scoped rules are **added** on top of the parent scope.
 */
export interface ScopedNotificationRules {
  /** Notification rules for this scope. */
  rules: NotificationRule[];
  /** If true, these rules are added on top of the parent scope (plan or global).
   *  If false (default), they replace parent rules for matching events. */
  inherit?: boolean;
}

// === Escalation ===

export type EscalationHandlerType = "agent" | "orchestrator" | "human";

export interface EscalationLevel {
  /** Level number (0 = first). */
  level: number;
  /** Who handles at this level. */
  handler: EscalationHandlerType;
  /** Target agent name (for "agent"), notification channel (for "human"). */
  target?: string;
  /** Timeout before escalating to next level (ms). */
  timeoutMs?: number;
  /** Notification channels to alert at this level. */
  notifyChannels?: string[];
}

export interface EscalationPolicy {
  /** Policy name. */
  name: string;
  /** Ordered escalation levels. */
  levels: EscalationLevel[];
}

// === Quality Layer ===

/** Quality gate defined within a mission — checkpoint between task phases. */
export interface MissionQualityGate {
  /** Gate name. */
  name: string;
  /** Tasks that must be completed before this gate is evaluated. */
  afterTasks: string[];
  /** Tasks that are blocked until this gate passes. */
  blocksTasks: string[];
  /** Minimum average score of `afterTasks` to pass. */
  minScore?: number;
  /** All `afterTasks` must have status "done" (not just completed — they must pass). */
  requireAllPassed?: boolean;
  /** Custom condition expression evaluated against gate context. */
  condition?: string;
  /** Notification channels to alert on gate pass/fail. */
  notifyChannels?: string[];
}

/** Checkpoint defined within a mission — planned stopping point for human review.
 *
 * Unlike approval gates (which ask yes/no and auto-resume on approval),
 * checkpoints unconditionally pause the mission until explicitly resumed.
 * Use checkpoints for human-in-the-loop review at defined milestones. */
export interface MissionCheckpoint {
  /** Checkpoint name (used in events and notifications). */
  name: string;
  /** Tasks that must be completed before this checkpoint triggers. */
  afterTasks: string[];
  /** Tasks that are blocked until the checkpoint is resumed. */
  blocksTasks: string[];
  /** Notification channels to alert when the checkpoint is reached. */
  notifyChannels?: string[];
  /** Optional message included in the notification when the checkpoint triggers. */
  message?: string;
}

/** Delay defined within a mission — timed wait between task groups.
 *
 * Unlike checkpoints (which pause until a human resumes), delays
 * automatically resume after a specified duration elapses.
 * The timer starts when ALL afterTasks reach a terminal state (done/failed).
 * Use delays for cooldown periods, staggered rollouts, rate-limiting, etc. */
export interface MissionDelay {
  /** Delay name (used in events and notifications). */
  name: string;
  /** Tasks that must be completed before this delay timer starts. */
  afterTasks: string[];
  /** Tasks that are blocked until the delay timer expires. */
  blocksTasks: string[];
  /** ISO 8601 duration (e.g. "PT2H" = 2 hours, "PT30M" = 30 minutes, "P1D" = 1 day). */
  duration: string;
  /** Notification channels to alert when the delay starts / expires. */
  notifyChannels?: string[];
  /** Optional message included in the notification when the delay starts. */
  message?: string;
}

/** Decision node defined within a mission — a typed decision (decisions.ts) that picks a branch.
 *
 * When ALL afterTasks have finished, the state (its template over their results, or every after
 * task's result) is decided by the decision model; the branch matching the answer runs, the other
 * branches' tasks (and the tasks that only depend on them) are skipped (done, marked skipped).
 * An uncertain answer (below `threshold`) or a failed decision goes to `onUncertain`: by default a
 * person chooses (the mission pauses at a checkpoint), or a named branch runs. The tasks a
 * branch starts get the decision in their description. */
export interface MissionDecision {
  /** Decision name (unique in the mission; used in events and the decision log). */
  name: string;
  /** Tasks whose results make the state; the decision is taken when they have all finished. */
  afterTasks: string[];
  /** The state: a template with {{tasks.<title>}} (that task's result). Default: every after task's result. */
  state?: string;
  question: {
    type: "predicate" | "choice" | "score" | "rank";
    instructions: string;
    /** choice: the options. */
    choices?: Array<{ value: string; description?: string }>;
    /** score (rank: the rating scale): ordered levels, lowest first. */
    levels?: Array<string | { label: string; description?: string }>;
    /** rank: the items, or a template ({{tasks.<title>}}) whose lines are the items. */
    items?: string | Array<string | { id?: string; label: string; description?: string }>;
  };
  /**
   * Answer → the tasks it starts: predicate "yes" / "no"; choice an option's value; score a level
   * index, a range ("0-1") or a level's label; rank "ranked" (the sorted list goes to its tasks).
   * An answer with no branch runs none of them.
   */
  branches: Record<string, string[]>;
  /** Confidence (0..1) below which the answer is uncertain. */
  threshold?: number;
  /** An uncertain answer or a failed decision: "human" (default: a person chooses) or { branch }. */
  onUncertain?: "human" | { branch: string };
  /** A decision model for this node ("gateway:model"); default settings.decisionModel. */
  model?: string;
  /** Notification channels when a person must choose. */
  notifyChannels?: string[];
}

/** SLA configuration for deadline monitoring. */
export interface SLAConfig {
  /** Percentage of deadline elapsed before emitting a warning (0-1). Default: 0.8 */
  warningThreshold?: number;
  /** Check interval in ms. Default: 30000 (30s). */
  checkIntervalMs?: number;
  /** Notification channels for SLA warnings. */
  warningChannels?: string[];
  /** Notification channels for SLA violations. */
  violationChannels?: string[];
  /** Action on SLA violation: "notify" (default) or "fail" (force-fail the task). */
  violationAction?: "notify" | "fail";
}

/** Quality metrics snapshot for a single entity (task, agent, mission). */
export interface QualityMetrics {
  /** Entity identifier. */
  entityId: string;
  /** Entity type. */
  entityType: "task" | "agent" | "mission";
  /** Total assessments run. */
  totalAssessments: number;
  /** Assessments that passed. */
  passedAssessments: number;
  /** Average global score (1-5). */
  avgScore?: number;
  /** Minimum score observed. */
  minScore?: number;
  /** Maximum score observed. */
  maxScore?: number;
  /** Per-dimension average scores. */
  dimensionScores: Record<string, number>;
  /** Total retries consumed. */
  totalRetries: number;
  /** Total fix attempts consumed. */
  totalFixes: number;
  /** Deadlines met vs missed. */
  deadlinesMet: number;
  deadlinesMissed: number;
  /** Last updated. */
  updatedAt: string;
}

/** Scheduled mission entry — runtime artifact derived from Mission fields. */
export interface ScheduleEntry {
  /** Unique schedule ID. */
  id: string;
  /** Mission ID to execute. */
  missionId: string;
  /** Cron expression (e.g. "0 2 * * *") or ISO timestamp for one-shot. */
  expression: string;
  /** Whether this schedule recurs (derived from mission status === "recurring"). */
  recurring: boolean;
  /** Whether this schedule is active. */
  enabled: boolean;
  /** Last execution time (ISO). */
  lastRunAt?: string;
  /** Next scheduled execution time (ISO). */
  nextRunAt?: string;
  /** Deadline offset — auto-set task/mission deadline to N ms after execution start. */
  deadlineOffsetMs?: number;
  /** The member (email) who owns the schedule (the mission's owner): its runs' tasks carry requestedBy = owner. */
  owner?: string;
  /** A run missed while the server was down: "once" (default) runs it at startup when it is at most one interval late, "none" skips to the next. */
  catchUp?: "none" | "once";
  /** How the last run went: started (in progress), completed, failed, skipped (a hook or another process), missed (server down), expired (endDate). */
  lastOutcome?: "started" | "completed" | "failed" | "skipped" | "missed" | "expired";
  /** Why the last run failed or was skipped. */
  lastError?: string;
  /** Runs missed (not run) because the server was down, in total. */
  missedRuns?: number;
  /** When the latest missed run should have happened (ISO). */
  lastMissedAt?: string;
  /** Created at. */
  createdAt: string;
}

// === Task Watchers ===

/** A watcher that fires an action when a task reaches a target status. */
export interface TaskWatcher {
  /** Unique watcher ID. */
  id: string;
  /** Task ID to watch. */
  taskId: string;
  /** Target status to trigger on. */
  targetStatus: TaskStatus;
  /** Action to execute when triggered. */
  action: NotificationAction;
  /** Whether the watcher has already fired. */
  fired: boolean;
  /** Created at (ISO). */
  createdAt: string;
  /** Fired at (ISO). */
  firedAt?: string;
}

// === Extended Settings ===

export interface PolpoSettingsExtended {
  /** Approval gates configuration. */
  approvalGates?: ApprovalGate[];
  /** Notification system configuration. */
  notifications?: NotificationsConfig;
  /** Default escalation policy for tasks. */
  escalationPolicy?: EscalationPolicy;
}

// === Quality & Scheduling Settings (on PolpoSettings) ===
// These are added to PolpoSettings directly — see the interface above.
