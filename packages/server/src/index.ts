/**
 * @polpo-ai/server — Edge-compatible Hono route factories.
 *
 * These route factories accept dependency thunks and return OpenAPIHono apps.
 * They work on any runtime: Node.js, Cloudflare Workers, Deno, Bun.
 *
 * For routes that require Node.js (completions, files, agents avatar),
 * import from "polpo-ai" instead.
 */

// Route factories
export { taskRoutes } from "./routes/tasks.js";
export { missionRoutes } from "./routes/missions.js";
export { playbookRoutes, withFlowControlDependencies, runPlaybook, PlaybookRunError, type PlaybookRunDeps } from "./routes/playbooks.js";
export { approvalRoutes } from "./routes/approvals.js";
export { chatRoutes, channelOfScope } from "./routes/chat.js";
export { threadRoutes } from "./routes/threads.js";
export { vaultRoutes } from "./routes/vault.js";
export { peerRoutes } from "./routes/peers.js";
export { notificationRoutes } from "./routes/notifications.js";
export { scheduleRoutes } from "./routes/schedules.js";
export { watcherRoutes } from "./routes/watchers.js";
export { stateRoutes } from "./routes/state.js";
export { healthRoutes } from "./routes/health.js";
export { completionRoutes, CHAT_ORIGIN_HEADER, AGENT_CHAIN_HEADER, TURN_TOOLS_HEADER, TURN_MAX_STEPS_HEADER, TURN_ENGINE_HEADER, turnEngineSelection, TURN_USER_CONTEXT_HEADER, turnUserScope, USER_CONTEXT_PREAMBLE, turnToolAllowlist, EMPTY_REPLY_NUDGE, STEP_LIMIT_NUDGE, toolProgressDetail, modelAcceptsImages, toolResultContent, shownToolImages, vaultRequestOf, type CompletionRouteDeps, type TokenUsageRecord, type ToolExecutionContext, type ToolResultImage, type ToolCallImageRef } from "./routes/completions.js";
export { checkToolCalls, invalidArgumentsResult, type ToolArgumentsValidator } from "./tool-arguments.js";
export { carryContextCheckpoint, checkpointText, contextCheckpointProjection, type CarryContextCheckpointResult, type CheckpointSession, inspectContextCheckpoint, loadContextCheckpoint, saveContextCheckpoint, type ContextCheckpoint, type ContextCheckpointInspection, type ContextCheckpointStore } from "./context-checkpoint.js";
export { createSessionCompaction, threadTopicCompaction, type SessionCompaction, type SessionCompactorOptions } from "./session-compactor.js";
export { reviewThreadTurn, type ThreadReviewOptions } from "./thread-review.js";
export { agentRoutes } from "./routes/agents.js";
export { AgentTestError, type AgentTestRouteDeps } from "./routes/agent-tests.js";
export { registerAgentSuiteRoutes, type AgentSuiteRouteDeps, type SuiteRouteTarget } from "./routes/agent-suites.js";
export { benchmarkRoutes, type BenchmarkRouteDeps, type PlaygroundRouteEvent } from "./routes/benchmarks.js";
export { eventRoutes, type EventBridge, type EventClient } from "./routes/events.js";
export { configRoutes } from "./routes/config.js";
export { fileRoutes, type FileRouteDeps } from "./routes/files.js";
export { skillRoutes, type SkillRouteDeps } from "./routes/skills.js";
export { attachmentRoutes } from "./routes/attachments.js";
export { countsRoutes } from "./routes/counts.js";
export { streamRegistry, type PendingSteer, type SteerResult } from "./stream-registry.js";
export { sessionLeases, MAX_LEASE_MS } from "./session-lease.js";
export { internalCallHeaders, isInternalCall, INTERNAL_CALL_HEADER, trustedApiCallHeaders, isTrustedApiCall, TRUSTED_API_CALL_HEADER } from "./internal-call.js";
export { TurnScheduler, SessionBusyError, createTurnScheduler, type TurnSchedulerDeps, type TurnOutcome, type TurnStartReason, type CarriedSteer, type SendNowResult } from "./turn-scheduler.js";

// Conditional GET (ETag / If-None-Match → 304) and cursor pagination shared by the list endpoints
export { compressJson, pickEncoding, type CompressJsonOptions } from "./compress.js";
export { buildETag, buildWeakETag, conditionalGet, contentFingerprint, handleConditional, ifNoneMatchMatches, quickFingerprint } from "./etag.js";
export { compareKeys, decodeCursor, encodeCursor, idOf, InvalidCursorError, invalidCursorBody, pageQuery, paginate, parseLimit, timeOf, wantsPage, type CursorKey, type Page, type PageOptions } from "./pagination.js";

// Dependency types
export type {
  TaskRouteDeps,
  MissionRouteDeps,
  PlaybookRouteDeps,
  ApprovalRouteDeps,
  ChatRouteDeps,
  VaultRouteDeps,
  PeerRouteDeps,
  NotificationRouteDeps,
  ScheduleRouteDeps,
  WatcherRouteDeps,
  StateRouteDeps,
  ConfigRouteDeps,
  AuthRouteDeps,
  AgentRouteDeps,
} from "./deps.js";

// Playbook utilities (pure logic, edge-compatible)
export { validateParams, instantiatePlaybook, resolveMissionName, missionNameErrors } from "./playbook-utils.js";
export type { PlaybookParameter, PlaybookDefinition, ValidationResult } from "./playbook-utils.js";
