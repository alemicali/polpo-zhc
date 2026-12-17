/**
 * @polpo-ai/drizzle — Drizzle ORM store implementations for Polpo.
 *
 * Supports PostgreSQL (via postgres.js) and SQLite (via better-sqlite3).
 *
 * Usage:
 *   import { createPgStores } from "@polpo-ai/drizzle";
 *   import { drizzle } from "drizzle-orm/postgres-js";
 *   import postgres from "postgres";
 *
 *   const sql = postgres("postgres://...");
 *   const db = drizzle(sql);
 *   const stores = createPgStores(db);
 */

// ── Re-exports ────────────────────────────────────────────────────────

export * from "./stores/index.js";
export * from "./schema/index.js";
export { migratePg, migrateSqlite, configureSqlite, ensurePgSchema, type MigrationResult } from "./migrate.js";
export type { Dialect } from "./utils.js";
export { pgSafe } from "./utils.js";

// ── Schema sets ───────────────────────────────────────────────────────

import {
  tasksPg, missionsPg, metadataPg, processesPg,
  tasksSqlite, missionsSqlite, metadataSqlite, processesSqlite,
} from "./schema/tasks.js";
import { runsPg, runsSqlite } from "./schema/runs.js";
import {
  taskDirectionsPg, agentCheckpointsPg, backgroundWaitsPg,
  taskDirectionsSqlite, agentCheckpointsSqlite, backgroundWaitsSqlite,
} from "./schema/task-control.js";
import { sessionsPg, messagesPg, sessionsSqlite, messagesSqlite } from "./schema/sessions.js";
import { notificationsPg, notificationsSqlite } from "./schema/notifications.js";
import { logSessionsPg, logEntriesPg, logSessionsSqlite, logEntriesSqlite } from "./schema/logs.js";
import { approvalsPg, approvalsSqlite } from "./schema/approvals.js";
import { memoryPg, memorySqlite } from "./schema/memory.js";
import {
  peersPg, peerAllowlistPg, pairingRequestsPg, peerSessionsPg,
  peersSqlite, peerAllowlistSqlite, pairingRequestsSqlite, peerSessionsSqlite,
} from "./schema/peers.js";
import {
  teamsPg, agentsPg,
  teamsSqlite, agentsSqlite,
} from "./schema/teams.js";
import { vaultPg, vaultSqlite } from "./schema/vault.js";
import { playbooksPg, playbooksSqlite } from "./schema/playbooks.js";
import { attachmentsPg, attachmentsSqlite } from "./schema/attachments.js";
import { codingSessionsPg, codingSessionsSqlite } from "./schema/coding-sessions.js";
import { expoTokensPg, expoTokensSqlite } from "./schema/expo-tokens.js";
import { apnsTokensPg, apnsTokensSqlite, liveActivityTokensPg, liveActivityTokensSqlite } from "./schema/apns-tokens.js";
import {
  pushSubscriptionsPg, pushSubscriptionsSqlite,
  pushVapidPg, pushVapidSqlite,
} from "./schema/push-subscriptions.js";
import { tokenUsagePg, tokenUsageSqlite, contextCheckpointsPg, contextCheckpointsSqlite } from "./schema/usage.js";
import {
  appsPg, appsSqlite,
  dataSourcesPg, dataSourcesSqlite, dataViewsPg, dataViewsSqlite, dataActivityPg, dataActivitySqlite,
  storageEntriesPg, storageEntriesSqlite,
} from "./schema/registries.js";
import { brainItemsPg, brainItemsSqlite } from "./schema/company-brain.js";
import { conversationChecksPg, conversationChecksSqlite } from "./schema/conversation-checks.js";
import { wabizContactsPg, wabizContactsSqlite, wabizMessagesPg, wabizMessagesSqlite, wabizProcessedPg, wabizProcessedSqlite } from "./schema/whatsapp-business.js";
import { schedulesPg, schedulesSqlite, leasesPg, leasesSqlite, taskWatchersPg, taskWatchersSqlite } from "./schema/scheduling.js";
import { artifactsPg, artifactsSqlite } from "./schema/artifacts.js";
import {
  whatsappMessagesPg, whatsappMessagesSqlite, whatsappContactsPg, whatsappContactsSqlite,
} from "./schema/whatsapp.js";
import {
  chatQueueItemsPg, chatQueueItemsSqlite, chatQueueSettingsPg, chatQueueSettingsSqlite,
} from "./schema/chat-queue.js";
import { roomsPg, roomsSqlite, roomMessagesPg, roomMessagesSqlite } from "./schema/rooms.js";
import {
  agentVersionsPg, agentVersionsSqlite, agentDraftsPg, agentDraftsSqlite,
  agentPointersPg, agentPointersSqlite, agentDeploysPg, agentDeploysSqlite,
} from "./schema/agent-versions.js";

// ── Store classes ─────────────────────────────────────────────────────

import { DrizzleTaskStore } from "./stores/task-store.js";
import { DrizzleRunStore } from "./stores/run-store.js";
import { DrizzleTaskControlStore } from "./stores/task-control-store.js";
import { DrizzleSessionStore } from "./stores/session-store.js";
import { DrizzleNotificationStore } from "./stores/notification-store.js";
import { DrizzleLogStore } from "./stores/log-store.js";
import { DrizzleApprovalStore } from "./stores/approval-store.js";
import { DrizzleMemoryStore } from "./stores/memory-store.js";
import { DrizzlePeerStore } from "./stores/peer-store.js";
import { DrizzleCheckpointStore } from "./stores/checkpoint-store.js";
import { DrizzleDelayStore } from "./stores/delay-store.js";
import { DrizzleConfigStore } from "./stores/config-store.js";
import { DrizzleTeamStore } from "./stores/team-store.js";
import { DrizzleAgentStore } from "./stores/agent-store.js";
import { DrizzleVaultStore } from "./stores/vault-store.js";
import { DrizzlePlaybookStore } from "./stores/playbook-store.js";
import { DrizzleAttachmentStore } from "./stores/attachment-store.js";
import {
  DrizzleCodingSessionStore,
  type CodingSessionStoreLike,
} from "./stores/coding-session-store.js";
import { DrizzleExpoTokenStore } from "./stores/expo-token-store.js";
import { DrizzleApnsTokenStore, DrizzleLiveActivityTokenStore } from "./stores/apns-token-store.js";
import { DrizzlePushSubscriptionStore } from "./stores/push-subscription-store.js";
import { DrizzleTokenUsageStore } from "./stores/token-usage-store.js";
import { DrizzleContextCheckpointStore } from "./stores/context-checkpoint-store.js";
import { DrizzleThreadStateStore } from "./stores/thread-state-store.js";
import { threadEventsPg, threadEventsSqlite } from "./schema/thread-state.js";
import { DrizzleAppRegistryStore } from "./stores/app-registry-store.js";
import { DrizzleDataRegistryStore } from "./stores/data-registry-store.js";
import { DrizzleStorageRegistryStore } from "./stores/storage-registry-store.js";
import { DrizzleConversationCheckStore } from "./stores/conversation-check-store.js";
import { DrizzleScheduleStore, DrizzleLeaseStore, DrizzleTaskWatcherStore } from "./stores/scheduling-store.js";
import { DrizzleArtifactStore } from "./stores/artifact-store.js";
import { DrizzleCompanyBrainStore } from "./stores/company-brain-store.js";
import { DrizzleWhatsAppStore } from "./stores/whatsapp-store.js";
import { DrizzleWaBusinessStore } from "./stores/whatsapp-business-store.js";
import { DrizzleChatQueueStore } from "./stores/chat-queue-store.js";
import { DrizzleRoomStore } from "./stores/room-store.js";
import { DrizzleAgentVersionStore } from "./stores/agent-version-store.js";

// ── Store bundle type ─────────────────────────────────────────────────

import type { TaskStore } from "@polpo-ai/core/task-store";
import type { RunStore } from "@polpo-ai/core/run-store";
import type { BackgroundWaitStore, TaskControlStore } from "@polpo-ai/core";
import type { ChatQueueStore, SessionStore } from "@polpo-ai/core/session-store";
import type { RoomStore } from "@polpo-ai/core/room-store";
import type { NotificationStore } from "@polpo-ai/core/notification-store";
import type { LogStore } from "@polpo-ai/core/log-store";
import type { ApprovalStore } from "@polpo-ai/core/approval-store";
import type { MemoryStore } from "@polpo-ai/core/memory-store";
import type { PeerStore } from "@polpo-ai/core/peer-store";
import type { CheckpointStore } from "@polpo-ai/core/checkpoint-store";
import type { DelayStore } from "@polpo-ai/core/delay-store";
import type { ConfigStore } from "@polpo-ai/core/config-store";
import type { TeamStore } from "@polpo-ai/core/team-store";
import type { AgentStore } from "@polpo-ai/core/agent-store";
import type { AgentVersionStore } from "@polpo-ai/core/agent-versions";
import type { VaultStore } from "@polpo-ai/core/vault-store";
import type { PlaybookStore } from "@polpo-ai/core/playbook-store";
import type { AttachmentStore } from "@polpo-ai/core/attachment-store";
import type { TokenUsageStore } from "@polpo-ai/core/token-usage";
import type { ContextCheckpointStore } from "@polpo-ai/core/context-checkpoint";
import type { ThreadStateStore } from "@polpo-ai/core/thread-state";
import type { AppRegistryStore } from "@polpo-ai/core/app-registry";
import type { DataRegistryStore } from "@polpo-ai/core/data-registry";
import type { StorageRegistryStore } from "@polpo-ai/core/storage-registry";
import type { ConversationCheckStore } from "@polpo-ai/core/conversation-checks";
import type { ArtifactStore } from "@polpo-ai/core/artifacts";
import type { CompanyBrainStore } from "@polpo-ai/core/company-brain";
import type { WhatsAppMessageStore } from "@polpo-ai/core/whatsapp-store";

export interface DrizzleStores {
  taskStore: TaskStore;
  runStore: RunStore;
  taskControlStore: TaskControlStore & BackgroundWaitStore;
  sessionStore: SessionStore;
  notificationStore: NotificationStore;
  logStore: LogStore;
  approvalStore: ApprovalStore;
  memoryStore: MemoryStore;
  peerStore: PeerStore;
  checkpointStore: CheckpointStore;
  delayStore: DelayStore;
  configStore: ConfigStore;
  teamStore: TeamStore;
  agentStore: AgentStore;
  agentVersionStore: AgentVersionStore;
  vaultStore: VaultStore;
  playbookStore: PlaybookStore;
  attachmentStore: AttachmentStore;
  codingSessionStore: CodingSessionStoreLike;
  expoTokenStore: DrizzleExpoTokenStore;
  apnsTokenStore: DrizzleApnsTokenStore;
  liveActivityTokenStore: DrizzleLiveActivityTokenStore;
  pushSubscriptionStore: DrizzlePushSubscriptionStore;
  tokenUsageStore: DrizzleTokenUsageStore & TokenUsageStore;
  contextCheckpointStore: ContextCheckpointStore;
  threadStateStore: ThreadStateStore;
  appRegistryStore: DrizzleAppRegistryStore & AppRegistryStore;
  dataRegistryStore: DrizzleDataRegistryStore & DataRegistryStore;
  storageRegistryStore: DrizzleStorageRegistryStore & StorageRegistryStore;
  companyBrainStore: CompanyBrainStore;
  whatsappStore: WhatsAppMessageStore;
  chatQueueStore: ChatQueueStore;
  roomStore: RoomStore;
  conversationCheckStore: DrizzleConversationCheckStore & ConversationCheckStore;
  scheduleStore: DrizzleScheduleStore;
  leaseStore: DrizzleLeaseStore;
  taskWatcherStore: DrizzleTaskWatcherStore;
  artifactStore: DrizzleArtifactStore & ArtifactStore;
  waBusinessStore: DrizzleWaBusinessStore;
}

// ── PostgreSQL factory ────────────────────────────────────────────────

/**
 * Create all Drizzle stores backed by PostgreSQL.
 *
 * @param db A Drizzle database instance (e.g. from `drizzle(postgres(...))`)
 */
export function createPgStores(db: any): DrizzleStores {
  return {
    taskStore: new DrizzleTaskStore(db, {
      tasks: tasksPg, missions: missionsPg, metadata: metadataPg, processes: processesPg,
    }, "pg"),
    runStore: new DrizzleRunStore(db, runsPg, "pg"),
    taskControlStore: new DrizzleTaskControlStore(db, taskDirectionsPg, agentCheckpointsPg, backgroundWaitsPg, "pg"),
    sessionStore: new DrizzleSessionStore(db, sessionsPg, messagesPg, "pg"),
    notificationStore: new DrizzleNotificationStore(db, notificationsPg, "pg"),
    logStore: new DrizzleLogStore(db, logSessionsPg, logEntriesPg, "pg"),
    approvalStore: new DrizzleApprovalStore(db, approvalsPg, "pg"),
    memoryStore: new DrizzleMemoryStore(db, memoryPg),
    peerStore: new DrizzlePeerStore(db, {
      peers: peersPg, peerAllowlist: peerAllowlistPg,
      pairingRequests: pairingRequestsPg, peerSessions: peerSessionsPg,
    }),
    checkpointStore: new DrizzleCheckpointStore(db, metadataPg, "pg"),
    delayStore: new DrizzleDelayStore(db, metadataPg, "pg"),
    configStore: new DrizzleConfigStore(db, metadataPg, "pg"),
    teamStore: new DrizzleTeamStore(db, teamsPg, agentsPg, "pg"),
    agentStore: new DrizzleAgentStore(db, agentsPg, "pg"),
    agentVersionStore: new DrizzleAgentVersionStore(db, { versions: agentVersionsPg, drafts: agentDraftsPg, pointers: agentPointersPg, deploys: agentDeploysPg }, "pg"),
    vaultStore: new DrizzleVaultStore(db, vaultPg),
    playbookStore: new DrizzlePlaybookStore(db, playbooksPg, "pg"),
    attachmentStore: new DrizzleAttachmentStore(db, attachmentsPg, "pg"),
    codingSessionStore: new DrizzleCodingSessionStore(db, codingSessionsPg, "pg"),
    expoTokenStore: new DrizzleExpoTokenStore(db, expoTokensPg, "pg"),
    apnsTokenStore: new DrizzleApnsTokenStore(db, apnsTokensPg, "pg"),
    liveActivityTokenStore: new DrizzleLiveActivityTokenStore(db, liveActivityTokensPg, "pg"),
    pushSubscriptionStore: new DrizzlePushSubscriptionStore(db, pushSubscriptionsPg, pushVapidPg, "pg"),
    tokenUsageStore: new DrizzleTokenUsageStore(db, tokenUsagePg, "pg"),
    contextCheckpointStore: new DrizzleContextCheckpointStore(db, contextCheckpointsPg, "pg"),
    threadStateStore: new DrizzleThreadStateStore(db, threadEventsPg, "pg"),
    appRegistryStore: new DrizzleAppRegistryStore(db, appsPg, "pg"),
    dataRegistryStore: new DrizzleDataRegistryStore(db, { sources: dataSourcesPg, views: dataViewsPg, activity: dataActivityPg }, "pg"),
    storageRegistryStore: new DrizzleStorageRegistryStore(db, storageEntriesPg, "pg"),
    companyBrainStore: new DrizzleCompanyBrainStore(db, brainItemsPg, "pg"),
    whatsappStore: new DrizzleWhatsAppStore(db, { messages: whatsappMessagesPg, contacts: whatsappContactsPg }, "pg"),
    chatQueueStore: new DrizzleChatQueueStore(db, chatQueueItemsPg, chatQueueSettingsPg, "pg"),
    roomStore: new DrizzleRoomStore(db, roomsPg, roomMessagesPg, "pg"),
    conversationCheckStore: new DrizzleConversationCheckStore(db, conversationChecksPg, "pg"),
    scheduleStore: new DrizzleScheduleStore(db, schedulesPg, "pg"),
    leaseStore: new DrizzleLeaseStore(db, leasesPg),
    taskWatcherStore: new DrizzleTaskWatcherStore(db, taskWatchersPg, "pg"),
    artifactStore: new DrizzleArtifactStore(db, artifactsPg, "pg"),
    waBusinessStore: new DrizzleWaBusinessStore(db, { contacts: wabizContactsPg, messages: wabizMessagesPg, processed: wabizProcessedPg }, "pg"),
  };
}

// ── SQLite factory ────────────────────────────────────────────────────

/**
 * Create all Drizzle stores backed by SQLite (better-sqlite3).
 *
 * @param db A Drizzle database instance (e.g. from `drizzle(new Database(...))`)
 */
export function createSqliteStores(db: any): DrizzleStores {
  return {
    taskStore: new DrizzleTaskStore(db, {
      tasks: tasksSqlite, missions: missionsSqlite, metadata: metadataSqlite, processes: processesSqlite,
    }, "sqlite"),
    runStore: new DrizzleRunStore(db, runsSqlite, "sqlite"),
    taskControlStore: new DrizzleTaskControlStore(db, taskDirectionsSqlite, agentCheckpointsSqlite, backgroundWaitsSqlite, "sqlite"),
    sessionStore: new DrizzleSessionStore(db, sessionsSqlite, messagesSqlite, "sqlite"),
    notificationStore: new DrizzleNotificationStore(db, notificationsSqlite, "sqlite"),
    logStore: new DrizzleLogStore(db, logSessionsSqlite, logEntriesSqlite, "sqlite"),
    approvalStore: new DrizzleApprovalStore(db, approvalsSqlite, "sqlite"),
    memoryStore: new DrizzleMemoryStore(db, memorySqlite),
    peerStore: new DrizzlePeerStore(db, {
      peers: peersSqlite, peerAllowlist: peerAllowlistSqlite,
      pairingRequests: pairingRequestsSqlite, peerSessions: peerSessionsSqlite,
    }),
    checkpointStore: new DrizzleCheckpointStore(db, metadataSqlite, "sqlite"),
    delayStore: new DrizzleDelayStore(db, metadataSqlite, "sqlite"),
    configStore: new DrizzleConfigStore(db, metadataSqlite, "sqlite"),
    teamStore: new DrizzleTeamStore(db, teamsSqlite, agentsSqlite, "sqlite"),
    agentStore: new DrizzleAgentStore(db, agentsSqlite, "sqlite"),
    agentVersionStore: new DrizzleAgentVersionStore(db, { versions: agentVersionsSqlite, drafts: agentDraftsSqlite, pointers: agentPointersSqlite, deploys: agentDeploysSqlite }, "sqlite"),
    vaultStore: new DrizzleVaultStore(db, vaultSqlite),
    playbookStore: new DrizzlePlaybookStore(db, playbooksSqlite, "sqlite"),
    attachmentStore: new DrizzleAttachmentStore(db, attachmentsSqlite, "sqlite"),
    codingSessionStore: new DrizzleCodingSessionStore(db, codingSessionsSqlite, "sqlite"),
    expoTokenStore: new DrizzleExpoTokenStore(db, expoTokensSqlite, "sqlite"),
    apnsTokenStore: new DrizzleApnsTokenStore(db, apnsTokensSqlite, "sqlite"),
    liveActivityTokenStore: new DrizzleLiveActivityTokenStore(db, liveActivityTokensSqlite, "sqlite"),
    pushSubscriptionStore: new DrizzlePushSubscriptionStore(db, pushSubscriptionsSqlite, pushVapidSqlite, "sqlite"),
    tokenUsageStore: new DrizzleTokenUsageStore(db, tokenUsageSqlite, "sqlite"),
    contextCheckpointStore: new DrizzleContextCheckpointStore(db, contextCheckpointsSqlite, "sqlite"),
    threadStateStore: new DrizzleThreadStateStore(db, threadEventsSqlite, "sqlite"),
    appRegistryStore: new DrizzleAppRegistryStore(db, appsSqlite, "sqlite"),
    dataRegistryStore: new DrizzleDataRegistryStore(db, { sources: dataSourcesSqlite, views: dataViewsSqlite, activity: dataActivitySqlite }, "sqlite"),
    storageRegistryStore: new DrizzleStorageRegistryStore(db, storageEntriesSqlite, "sqlite"),
    companyBrainStore: new DrizzleCompanyBrainStore(db, brainItemsSqlite, "sqlite"),
    whatsappStore: new DrizzleWhatsAppStore(db, { messages: whatsappMessagesSqlite, contacts: whatsappContactsSqlite }, "sqlite"),
    chatQueueStore: new DrizzleChatQueueStore(db, chatQueueItemsSqlite, chatQueueSettingsSqlite, "sqlite"),
    roomStore: new DrizzleRoomStore(db, roomsSqlite, roomMessagesSqlite, "sqlite"),
    conversationCheckStore: new DrizzleConversationCheckStore(db, conversationChecksSqlite, "sqlite"),
    scheduleStore: new DrizzleScheduleStore(db, schedulesSqlite, "sqlite"),
    leaseStore: new DrizzleLeaseStore(db, leasesSqlite),
    taskWatcherStore: new DrizzleTaskWatcherStore(db, taskWatchersSqlite, "sqlite"),
    artifactStore: new DrizzleArtifactStore(db, artifactsSqlite, "sqlite"),
    waBusinessStore: new DrizzleWaBusinessStore(db, { contacts: wabizContactsSqlite, messages: wabizMessagesSqlite, processed: wabizProcessedSqlite }, "sqlite"),
  };
}

// ── All PG table references (for drizzle-kit migrations) ──────────────

export const pgSchema = {
  tasks: tasksPg,
  missions: missionsPg,
  metadata: metadataPg,
  processes: processesPg,
  runs: runsPg,
  backgroundWaits: backgroundWaitsPg,
  sessions: sessionsPg,
  messages: messagesPg,
  notifications: notificationsPg,
  logSessions: logSessionsPg,
  logEntries: logEntriesPg,
  approvals: approvalsPg,
  memory: memoryPg,
  peers: peersPg,
  peerAllowlist: peerAllowlistPg,
  pairingRequests: pairingRequestsPg,
  peerSessions: peerSessionsPg,
  teams: teamsPg,
  agents: agentsPg,
  vault: vaultPg,
  playbooks: playbooksPg,
  attachments: attachmentsPg,
  codingSessions: codingSessionsPg,
  expoTokens: expoTokensPg,
  apnsTokens: apnsTokensPg,
  liveActivityTokens: liveActivityTokensPg,
  pushSubscriptions: pushSubscriptionsPg,
  pushVapid: pushVapidPg,
  tokenUsage: tokenUsagePg,
  contextCheckpoints: contextCheckpointsPg,
  threadEvents: threadEventsPg,
  apps: appsPg,
  dataSources: dataSourcesPg,
  dataViews: dataViewsPg,
  dataActivity: dataActivityPg,
  storageEntries: storageEntriesPg,
  conversationChecks: conversationChecksPg,
  schedules: schedulesPg,
  leases: leasesPg,
  taskWatchers: taskWatchersPg,
  artifacts: artifactsPg,
  brainItems: brainItemsPg,
  whatsappMessages: whatsappMessagesPg,
  whatsappContacts: whatsappContactsPg,
  chatQueueItems: chatQueueItemsPg,
  chatQueueSettings: chatQueueSettingsPg,
  rooms: roomsPg,
  agentVersions: agentVersionsPg,
  agentDrafts: agentDraftsPg,
  agentPointers: agentPointersPg,
  agentDeploys: agentDeploysPg,
  roomMessages: roomMessagesPg,
  wabizContacts: wabizContactsPg,
  wabizMessages: wabizMessagesPg,
  wabizProcessed: wabizProcessedPg,
};

export const sqliteSchema = {
  tasks: tasksSqlite,
  missions: missionsSqlite,
  metadata: metadataSqlite,
  processes: processesSqlite,
  runs: runsSqlite,
  backgroundWaits: backgroundWaitsSqlite,
  sessions: sessionsSqlite,
  messages: messagesSqlite,
  notifications: notificationsSqlite,
  logSessions: logSessionsSqlite,
  logEntries: logEntriesSqlite,
  approvals: approvalsSqlite,
  memory: memorySqlite,
  peers: peersSqlite,
  peerAllowlist: peerAllowlistSqlite,
  pairingRequests: pairingRequestsSqlite,
  peerSessions: peerSessionsSqlite,
  teams: teamsSqlite,
  agents: agentsSqlite,
  vault: vaultSqlite,
  playbooks: playbooksSqlite,
  attachments: attachmentsSqlite,
  codingSessions: codingSessionsSqlite,
  expoTokens: expoTokensSqlite,
  apnsTokens: apnsTokensSqlite,
  liveActivityTokens: liveActivityTokensSqlite,
  pushSubscriptions: pushSubscriptionsSqlite,
  pushVapid: pushVapidSqlite,
  tokenUsage: tokenUsageSqlite,
  contextCheckpoints: contextCheckpointsSqlite,
  threadEvents: threadEventsSqlite,
  apps: appsSqlite,
  dataSources: dataSourcesSqlite,
  dataViews: dataViewsSqlite,
  dataActivity: dataActivitySqlite,
  storageEntries: storageEntriesSqlite,
  conversationChecks: conversationChecksSqlite,
  schedules: schedulesSqlite,
  leases: leasesSqlite,
  taskWatchers: taskWatchersSqlite,
  artifacts: artifactsSqlite,
  brainItems: brainItemsSqlite,
  whatsappMessages: whatsappMessagesSqlite,
  whatsappContacts: whatsappContactsSqlite,
  chatQueueItems: chatQueueItemsSqlite,
  chatQueueSettings: chatQueueSettingsSqlite,
  rooms: roomsSqlite,
  agentVersions: agentVersionsSqlite,
  agentDrafts: agentDraftsSqlite,
  agentPointers: agentPointersSqlite,
  agentDeploys: agentDeploysSqlite,
  roomMessages: roomMessagesSqlite,
  wabizContacts: wabizContactsSqlite,
  wabizMessages: wabizMessagesSqlite,
  wabizProcessed: wabizProcessedSqlite,
};
