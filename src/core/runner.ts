#!/usr/bin/env node

/**
 * Detached subprocess runner.
 * Spawned by the orchestrator for each agent task.
 * Lifecycle:
 *   1. Read --config <path> from args
 *   2. Open own RunStore connection (Drizzle SQLite or PG)
 *   3. Spawn agent via built-in engine
 *   4. Poll activity, write to RunStore
 *   5. Await handle.done, write result
 *   6. Cleanup & exit
 */

import { readFileSync, unlinkSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { FileRunStore } from "../stores/file-run-store.js";
import { FileTaskControlStore } from "../stores/file-task-control-store.js";
import { spawnEngine } from "../adapters/engine.js";
import { spawnHarnessEngine } from "../adapters/harness-engine.js";
import { spawnCliEngine } from "../adapters/cli-engine.js";
import { agentCliEngine, agentHarness, continuationSwitch, runEngineKey } from "@polpo-ai/core";
import { scopedAgentForRun } from "./task-tool-scope.js";
import type { RunStore, RunRecord } from "./run-store.js";
import type { LogStore } from "./log-store.js";
import type { RunnerConfig, TaskResult } from "./types.js";
import { notifyRunComplete, notifyNetworkDenied, notifySandboxEvent } from "./notification.js";
import { socketAgentTalk } from "./agent-talk-bridge.js";
import { socketAgentNotify } from "./agent-notify-bridge.js";
import { socketComputerTakeover } from "./computer-takeover.js";
import { socketVaultLogin } from "./vault-login-bridge.js";
import { socketCardPayments } from "./card-payment-bridge.js";
import { socketDecide } from "./decision-bridge.js";
import { socketMedia } from "./media-bridge.js";
import { socketThread } from "./thread-bridge.js";
import { socketAutonomy } from "../autonomy/bridge.js";
import { createRunSecrets } from "../vault/env-from-vault.js";
import { computerControlStore } from "../sandbox/computer-control.js";
import { sanitizeTranscriptEntry } from "../server/security.js";
import { EncryptedVaultStore } from "../vault/encrypted-store.js";
import { registerRunnerProviders } from "./runner-providers.js";
import { protectPolpoDir } from "../tools/path-sandbox.js";
import type { VaultStore } from "./vault-store.js";
import type { WhatsAppMessageStore } from "@polpo-ai/core/whatsapp-store";
import type { TaskControlStore, TaskDirection } from "./task-control-store.js";

const ACTIVITY_POLL_MS = 1500;
const CONTROL_POLL_MS = 350;

function readConfigFromFile(): RunnerConfig {
  const idx = process.argv.indexOf("--config");
  if (idx < 0 || !process.argv[idx + 1]) {
    console.error("Usage: runner --config <path> | --run-id <id> --db <url>");
    process.exit(1);
  }
  const configPath = process.argv[idx + 1];
  const raw = readFileSync(configPath, "utf-8");
  try {
    return JSON.parse(raw) as RunnerConfig;
  } catch (err) {
    console.error(`Failed to parse runner config at ${configPath}:`, err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

/**
 * Cloud mode: read RunnerConfig from Neon DB via RunStore.
 * Usage: runner --run-id <id> --db <postgres-url>
 */
async function readConfigFromDb(): Promise<RunnerConfig> {
  const runIdIdx = process.argv.indexOf("--run-id");
  const dbIdx = process.argv.indexOf("--db");
  if (runIdIdx < 0 || dbIdx < 0 || !process.argv[runIdIdx + 1] || !process.argv[dbIdx + 1]) {
    console.error("Usage: runner --run-id <id> --db <postgres-url>");
    process.exit(1);
  }
  const runId = process.argv[runIdIdx + 1];
  const dbUrl = process.argv[dbIdx + 1];

  const { createPgStores } = await import("@polpo-ai/drizzle");
  const postgres = (await import("postgres")).default;
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const sql = postgres(dbUrl, { max: 1, onnotice: () => {} });
  const db = drizzle(sql);
  const store = createPgStores(db).runStore;

  const run = await store.getRun(runId);
  if (!run?.config) {
    console.error(`Run ${runId} not found or has no config in DB`);
    await sql.end();
    process.exit(1);
  }

  await sql.end();
  return run.config;
}

function errorResult(err: unknown): TaskResult {
  const msg = err instanceof Error ? err.message : String(err);
  return { exitCode: 1, stdout: "", stderr: `Runner error: ${msg}`, duration: 0 };
}

function buildWaMediaContent(
  path: string,
  mimeType?: string,
  fileName?: string,
  caption?: string,
  mediaKind: "auto" | "image" | "video" | "audio" | "document" = "auto",
  viewOnce?: boolean,
  data?: Uint8Array,
): any {
  const mime = mimeType ?? guessMime(path);
  const kind = resolveMediaKind(mediaKind, mime);
  const file = data ? Buffer.from(data) : { url: path };
  const base = { mimetype: mime, ...(caption ? { caption } : {}), ...(viewOnce ? { viewOnce: true } : {}) };
  if (kind === "image") return { image: file, ...base };
  if (kind === "video") return { video: file, ...base };
  if (kind === "audio") return { audio: file, mimetype: mime };
  return { document: file, fileName: fileName ?? basename(path), ...base };
}

function resolveMediaKind(kind: string | undefined, mime: string): "image" | "video" | "audio" | "document" {
  if (kind && kind !== "auto") return kind as "image" | "video" | "audio" | "document";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "document";
}

function guessMime(path: string): string {
  const ext = extname(path).toLowerCase();
  const map: Record<string, string> = {
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif",
    ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
    ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".opus": "audio/ogg", ".wav": "audio/wav",
    ".pdf": "application/pdf", ".txt": "text/plain", ".json": "application/json", ".csv": "text/csv",
    ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".zip": "application/zip",
  };
  return map[ext] ?? "application/octet-stream";
}

/** Persistent per-run activity log (JSONL file in .polpo/logs/) */
class RunActivityLog {
  private logPath: string;
  private lastSnapshot = "";

  constructor(polpoDir: string, runId: string, taskId: string, agentName: string) {
    const logsDir = join(polpoDir, "logs");
    if (!existsSync(logsDir)) mkdirSync(logsDir, { recursive: true });
    this.logPath = join(logsDir, `run-${runId}.jsonl`);
    // Write header
    this.write({ _run: true, runId, taskId, agentName, startedAt: new Date().toISOString(), pid: process.pid });
  }

  /** Log activity diff — only writes if something changed */
  logActivity(activity: Record<string, unknown>): void {
    const snapshot = JSON.stringify(activity);
    if (snapshot === this.lastSnapshot) return;
    this.lastSnapshot = snapshot;
    this.write({ ts: new Date().toISOString(), event: "activity", data: activity });
  }

  /** Log a transcript entry from the engine (assistant text, tool_use, tool_result, etc.) */
  logTranscript(entry: Record<string, unknown>): void {
    this.write({ ts: new Date().toISOString(), ...sanitizeTranscriptEntry(entry) });
  }

  /** Log a lifecycle event */
  logEvent(event: string, data?: Record<string, unknown>): void {
    this.write({ ts: new Date().toISOString(), event, ...(data ? { data } : {}) });
  }

  private write(obj: Record<string, unknown>): void {
    try { appendFileSync(this.logPath, JSON.stringify(obj) + "\n", "utf-8"); } catch { /* best effort */ }
  }
}

interface RunnerStores {
  runStore: RunStore;
  taskControlStore: TaskControlStore;
  logStore?: LogStore;
  vaultStore?: VaultStore;
  whatsappStore?: WhatsAppMessageStore;
}

async function createStores(config: RunnerConfig): Promise<RunnerStores> {
  if (config.storage === "postgres" || config.storage === "sqlite") {
    const { openStorage } = await import("./storage.js");
    const opened = await openStorage({
      storage: config.storage,
      polpoDir: config.polpoDir,
      databaseUrl: config.databaseUrl,
      role: "runner",
    });
    if (opened.kind !== "file") {
      const stores = opened.stores;
      return {
        runStore: stores.runStore, taskControlStore: stores.taskControlStore, logStore: stores.logStore,
        vaultStore: stores.vaultStore, whatsappStore: stores.whatsappStore,
      };
    }
  }
  return {
    runStore: new FileRunStore(config.polpoDir),
    taskControlStore: new FileTaskControlStore(config.polpoDir),
  };
}

async function main(): Promise<void> {
  const isDbMode = process.argv.includes("--run-id");
  const config = isDbMode ? await readConfigFromDb() : readConfigFromFile();
  // Same guard as the server (Orchestrator.init): this process has its own copy of it, and without
  // this call the agent's file tools reached .polpo (.env, config, vault, sessions) through cwd.
  protectPolpoDir(config.polpoDir);
  const { runStore, taskControlStore, logStore, vaultStore: drizzleVaultStore, whatsappStore: dbWhatsAppStore } = await createStores(config);
  const actLog = new RunActivityLog(config.polpoDir, config.runId, config.taskId, config.agent.name);

  // When LogStore is available (postgres/sqlite), persist transcript to DB.
  // This ensures transcript survives sandbox destruction in cloud mode.
  let logSessionId: string | undefined;
  if (logStore) {
    logSessionId = await logStore.startSession();
  }

  const now = new Date().toISOString();
  const initialRecord: RunRecord = {
    id: config.runId,
    taskId: config.taskId,
    pid: process.pid,
    agentName: config.agent.name,
    status: "running",
    startedAt: now,
    updatedAt: now,
    activity: { filesCreated: [], filesEdited: [], toolCalls: 0, totalTokens: 0, lastUpdate: now },
    configPath: isDbMode ? `db://${config.runId}` : join(process.argv[process.argv.indexOf("--config") + 1]),
  };
  // In DB mode, run record already exists (created by cloud spawner) — update it with PID
  await runStore.upsertRun(initialRecord);
  actLog.logEvent("spawning", { task: config.task.title });

  let handle;
  // secrets the run learns while it runs (vault_create_login): masked in its transcript and result
  const runSecrets = createRunSecrets();
  let initialDirections: TaskDirection[] = [];
  let checkpointWrites: Promise<void> = Promise.resolve();
  try {
    // Same vault as the server: the database's vault table, or .polpo/vault.enc in file mode.
    let vaultStore: VaultStore | undefined = drizzleVaultStore;
    if (!vaultStore) try { vaultStore = new EncryptedVaultStore(config.polpoDir); } catch { /* vault unavailable */ }

    // Custom providers from polpo.json (local model servers, gateways), as the server registers them.
    registerRunnerProviders(config.polpoDir, vaultStore);

    // Remote sandbox (Daytona, E2B): this process creates the VM, so it needs the provider's
    // settings (they travel with the resolved sandbox: the key's vault reference, region…) and
    // the vault to read the key from. Without this the run silently fell back to bubblewrap.
    const remoteProvider = config.sandbox?.provider;
    // an SSH machine (a computer of kind "ssh"): its connection travels with the run's sandbox, its
    // key is read from the vault here
    if (remoteProvider === "ssh" && config.sandbox?.computer) {
      const { configureSshComputers } = await import("../sandbox/ssh-adapter.js");
      const computer = config.sandbox.computer;
      configureSshComputers({ vaultStore, computers: () => [computer], stateDir: join(config.polpoDir, "ssh") });
    }
    if (remoteProvider === "daytona" || remoteProvider === "e2b") {
      const { configureRemoteProviders } = await import("../sandbox/remote-providers.js");
      configureRemoteProviders(vaultStore, () => ({ [remoteProvider]: config.sandbox!.providerOptions }));
      // a remote computer going out through the tailnet: the auth key is read from the vault here
      // (the run's config carries only its reference)
      const tailnet = config.browserEgress?.tailnet;
      if (tailnet) {
        const { TAILNET_STATE_FILE, configureTailnetEgress } = await import("../sandbox/tailnet-egress.js");
        const egress = config.browserEgress;
        // a fresh healthy check by the server (or an earlier run) is trusted; a tailscaled alive
        // after a resume is restarted from a run only when the proxy does not answer through it
        configureTailnetEgress({
          vaultStore, egressFor: (computer) => (computer.id === tailnet.computerId ? egress : undefined),
          stateFile: join(config.polpoDir, TAILNET_STATE_FILE), restoredRestart: "when-probe-fails",
        });
      }
    }

    // WhatsApp store + send function (if configured)
    let waStore: WhatsAppMessageStore | undefined;
    let waSendMessage: ((jid: string, text: string) => Promise<string | undefined>) | undefined;
    let waSendMedia: ((jid: string, opts: {
      path: string;
      caption?: string;
      mimeType?: string;
      fileName?: string;
      mediaKind?: "auto" | "image" | "video" | "audio" | "document";
      viewOnce?: boolean;
      data?: Uint8Array;
    }) => Promise<string | undefined>) | undefined;
    let waMarkRead: ((keys: { remoteJid: string; id: string; fromMe?: boolean; participant?: string }[]) => Promise<void>) | undefined;
    if (config.whatsappDbPath && config.whatsappProfilePath) {
      try {
        if (dbWhatsAppStore) {
          waStore = dbWhatsAppStore;
        } else {
          const { WhatsAppStore: WAStore } = await import("../stores/whatsapp-store.js");
          waStore = new WAStore(config.whatsappDbPath);
        }

        // Lazy Baileys connection for sending — only connects when first send is called
        let waSock: any;
        const ensureWaSock = async () => {
          if (!waSock) {
            const {
              default: makeWASocket,
              useMultiFileAuthState,
              fetchLatestBaileysVersion,
              makeCacheableSignalKeyStore,
            } = await import("@whiskeysockets/baileys");
            const { state, saveCreds } = await useMultiFileAuthState(config.whatsappProfilePath!);
            const { version } = await fetchLatestBaileysVersion();
            waSock = makeWASocket({
              version,
              auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, undefined as any) },
              printQRInTerminal: false,
              browser: ["Polpo Agent", "Desktop", "1.0.0"],
              generateHighQualityLinkPreview: false,
              syncFullHistory: false,
            });
            waSock.ev.on("creds.update", saveCreds);
            // Wait for connection
            await new Promise<void>((resolve, reject) => {
              const timeout = setTimeout(() => reject(new Error("WhatsApp connection timeout")), 15000);
              waSock.ev.on("connection.update", (update: any) => {
                if (update.connection === "open") { clearTimeout(timeout); resolve(); }
                if (update.connection === "close") { clearTimeout(timeout); reject(new Error("WhatsApp connection closed")); }
              });
            });
          }
          return waSock;
        };
        waSendMessage = async (jid: string, text: string): Promise<string | undefined> => {
          const sock = await ensureWaSock();
          const result = await sock.sendMessage(jid, { text });
          return result?.key?.id ?? undefined;
        };
        waSendMedia = async (jid, opts) => {
          const sock = await ensureWaSock();
          const content = buildWaMediaContent(opts.path, opts.mimeType, opts.fileName, opts.caption, opts.mediaKind, opts.viewOnce, opts.data);
          const result = await sock.sendMessage(jid, content);
          return result?.key?.id ?? undefined;
        };
        waMarkRead = async (keys) => {
          const sock = await ensureWaSock();
          await sock.readMessages(keys);
          await waStore?.markRead(keys.map(k => k.id));
        };
      } catch { /* WhatsApp unavailable in runner — tools will be skipped */ }
    }

    initialDirections = await taskControlStore.claimDirections(config.taskId, config.runId);
    const continuationDirections = initialDirections.filter((item) => item.mode === "continue");
    // The task's tool scope narrows the agent's tools for this run: Polpo's engine, progressive
    // tools_search / tools_load and harness host tools all resolve from this config
    const runAgent = scopedAgentForRun(config);
    const cliEngine = agentCliEngine(runAgent);
    const harnessEngine = cliEngine ? undefined : agentHarness(runAgent);
    // the engine and computer of this run, recorded with the checkpoint: a continuation resumes a
    // session only on the same ones (an engine override removed, the agent moved to another harness
    // or computer: the direction goes to a new session, never into another engine's conversation)
    const runEngine = runEngineKey({ ...(cliEngine ? { cli: cliEngine.cli } : {}), ...(harnessEngine ? { harness: harnessEngine.harness } : {}) });
    const runComputer = config.sandbox?.computer?.id ?? (runAgent.defaultComputer || "host");
    const lastCheckpoint = await taskControlStore.getCheckpoint(config.taskId).catch(() => undefined);
    const switched = continuationDirections.length > 0 ? continuationSwitch(lastCheckpoint, { engine: runEngine, computerId: runComputer }) : undefined;
    const checkpoint = continuationDirections.length > 0 && !switched ? lastCheckpoint : undefined;
    const continuation = continuationDirections.length > 0
      ? {
          directionIds: continuationDirections.map((item) => item.id),
          message: continuationDirections.map((item) => item.message).join("\n\n"),
          ...(switched ? { fresh: switched } : {}),
        }
      : undefined;
    if (switched) actLog.logEvent("continuation:fresh", { reason: switched });
    // this run's engine and computer, from its start: a run that is not a resumed Polpo-engine
    // conversation leaves no messages a later continuation could wrongly pick up
    if (!continuation || switched || runEngine !== "polpo") {
      await taskControlStore.saveCheckpoint({
        taskId: config.taskId, runId: config.runId, messages: [], savedAt: new Date().toISOString(), turnCount: 0,
        engine: runEngine, computerId: runComputer,
      }).catch(() => undefined);
    }

    const spawnCtx = {
      polpoDir: config.polpoDir,
      outputDir: config.outputDir,
      emailAllowedDomains: config.emailAllowedDomains,
      browserEgress: config.browserEgress,
      reasoning: config.reasoning,
      compaction: config.compaction,
      sandbox: config.sandbox,
      volumes: config.volumes,
      onNetworkDenied: config.notifySocket
        ? (d: { host: string; port?: number; reason: "not-allowed" | "private-address" }) => notifyNetworkDenied(config.notifySocket!, {
            runId: config.runId, taskId: config.taskId, agentName: config.agent.name, provider: config.sandbox?.provider ?? "local", ...d,
          })
        : undefined,
      onSandboxEvent: config.notifySocket
        ? (event: unknown) => notifySandboxEvent(config.notifySocket!, {
            runId: config.runId, taskId: config.taskId, agentName: config.agent.name, provider: config.sandbox?.provider ?? "local", event: event as any,
          })
        : undefined,
      runId: config.runId,
      // talking to other agents: through the orchestrator, within the agent's communication lines
      ...(config.notifySocket && config.agentLines ? {
        agentTalk: {
          reach: config.agentLines,
          talk: socketAgentTalk(config.notifySocket, config.runId),
          task: { id: config.taskId, runId: config.runId },
        },
      } : {}),
      // send_notification: the orchestrator sends as this run's agent (allowlist, rate limit, origin)
      ...(config.notifySocket ? { agentNotify: socketAgentNotify(config.notifySocket, config.runId) } : {}),
      // request_computer_takeover: the orchestrator records it as this run's agent and notifies the person
      ...(config.notifySocket ? {
        computerTakeover: (computerId: string) => socketComputerTakeover(config.notifySocket!, config.runId, computerId, computerControlStore(config.polpoDir)),
      } : {}),
      // vault_create_login: the orchestrator writes the login into the vault of this run's agent
      ...(config.notifySocket ? { vaultLogin: socketVaultLogin(config.notifySocket, config.runId) } : {}),
      // decide: the orchestrator's decision service decides as this run's agent (this process has none)
      ...(config.notifySocket ? { decide: socketDecide(config.notifySocket, config.runId) } : {}),
      // image_generate / image_edit / image_analyze: the orchestrator's media service, as this run's agent (this process has none)
      ...(config.notifySocket ? { media: socketMedia(config.notifySocket, config.runId, config.polpoDir) } : {}),
      ...(config.notifySocket ? { threadState: socketThread(config.notifySocket, config.runId) } : {}),
      ...(config.notifySocket ? { autonomy: socketAutonomy(config.notifySocket, config.runId) } : {}),
      // browser_autofill with a card: the orchestrator decides (approval rule, Approvals) and logs the spending
      ...(config.notifySocket ? { cardPayments: socketCardPayments(config.notifySocket, config.runId) } : {}),
      runSecrets,
      vaultStore,
      whatsappStore: waStore,
      whatsappSendMessage: waSendMessage,
      whatsappSendMedia: waSendMedia,
      whatsappMarkRead: waMarkRead,
      resumeMessages: checkpoint?.messages,
      continuation,
    };
    // an agent on an official harness (Claude Code, Codex, OpenCode) runs it in its computer; others on Polpo's engine
    handle = cliEngine
      ? spawnCliEngine(runAgent, config.task, config.cwd, spawnCtx)
      : harnessEngine
      ? spawnHarnessEngine(runAgent, config.task, config.cwd, spawnCtx)
      : spawnEngine(runAgent, config.task, config.cwd, spawnCtx);
    // Wire transcript persistence — every agent message gets written to the run log
    handle.onTranscript = (raw) => {
      const entry = runSecrets.maskDeep(raw);
      actLog.logTranscript(entry);
      // Persist transcript to DB when LogStore is available (cloud mode)
      if (logStore && logSessionId) {
        const event = entry.type === "assistant" ? "transcript:assistant"
          : entry.type === "tool_result" ? "transcript:tool_result"
          : entry.type === "tool_use" ? "transcript:tool_use"
          : `transcript:${entry.type ?? "unknown"}`;
        logStore.append({ ts: new Date().toISOString(), event, data: sanitizeTranscriptEntry(entry) })
          .catch(() => {}); // best-effort, don't block engine
      }
    };
    handle.onCheckpoint = async (messages, turnCount) => {
      checkpointWrites = checkpointWrites.then(async () => {
        await taskControlStore.saveCheckpoint({
          taskId: config.taskId,
          runId: config.runId,
          messages,
          savedAt: new Date().toISOString(),
          turnCount,
          engine: runEngine,
          computerId: runComputer,
        });
        actLog.logEvent("checkpoint", { turnCount, messageCount: messages.length });
      });
      await checkpointWrites;
    };
    handle.onDirectionApplied = async (directionIds) => {
      const knownDirections = await taskControlStore.listDirections(config.taskId);
      for (const id of directionIds) await taskControlStore.markDirectionApplied(id);
      const modes = knownDirections
        .filter((direction) => directionIds.includes(direction.id))
        .map((direction) => direction.mode);
      actLog.logEvent("direction:applied", { directionIds, modes });
    };
    actLog.logEvent("spawned");
  } catch (err) {
    const result = errorResult(err);
    actLog.logEvent("error", { message: result.stderr });
    await runStore.completeRun(config.runId, "failed", result);
    if (config.notifySocket) {
      notifyRunComplete(config.notifySocket, config.runId, config.taskId, "failed");
    }
    await runStore.close();
    process.exit(1);
  }

  // Activity polling + persistent logging
  const poll = setInterval(async () => {
    try {
      await runStore.updateActivity(config.runId, handle.activity);
      actLog.logActivity({ ...handle.activity });
    } catch { /* DB temporarily locked */
    }
  }, ACTIVITY_POLL_MS);

  let controlPolling = false;
  const deliverDirection = async (direction: TaskDirection) => {
    try {
      if (direction.mode === "follow_up") {
        if (!handle.followUp) throw new Error("Agent adapter does not support follow-up messages");
        handle.followUp(direction.message, direction.id);
      } else {
        if (!handle.steer) throw new Error("Agent adapter does not support steering");
        handle.steer(direction.message, direction.id);
      }
    } catch (error) {
      await taskControlStore.failDirection(direction.id, error instanceof Error ? error.message : String(error));
    }
  };
  const controlPoll = setInterval(async () => {
    if (controlPolling || !handle.isAlive()) return;
    controlPolling = true;
    try {
      const directions = await taskControlStore.claimDirections(config.taskId, config.runId);
      for (const direction of directions) await deliverDirection(direction);
    } finally {
      controlPolling = false;
    }
  }, CONTROL_POLL_MS);
  for (const direction of initialDirections) {
    if (direction.mode !== "continue") await deliverDirection(direction);
  }

  // Unexpected errors (an unhandled "error" event or rejection in a library) would otherwise end
  // the process silently, leaving the run "running" until the stale check kills it. Close the
  // run as failed with the reason instead.
  let crashing = false;
  const crash = async (kind: string, err: unknown) => {
    if (crashing) return;
    crashing = true;
    const message = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
    process.stderr.write(`[runner] ${kind}: ${message}\n`);
    try { actLog.logEvent("error", { message: `${kind}: ${err instanceof Error ? err.message : String(err)}` }); } catch { /* best effort */ }
    try { await runStore.updateActivity(config.runId, handle.activity); } catch { /* best effort */ }
    try {
      await runStore.completeRun(config.runId, "failed", {
        exitCode: 1, stdout: "", stderr: `Runner crashed (${kind}): ${err instanceof Error ? err.message : String(err)}`, duration: 0,
      } as any);
      if (config.notifySocket) notifyRunComplete(config.notifySocket, config.runId, config.taskId, "failed");
    } catch { /* best effort */ }
    try { await runStore.close(); } catch { /* best effort */ }
    process.exit(1);
  };
  process.on("uncaughtException", (err) => { void crash("uncaught exception", err); });
  process.on("unhandledRejection", (reason) => { void crash("unhandled rejection", reason); });

  // SIGTERM handler: graceful kill
  let sigterm = false;
  process.on("SIGTERM", () => {
    sigterm = true;
    actLog.logEvent("sigterm");
    handle.kill();
  });

  try {
    // the result's text (stdout, stderr) goes through the run's masker too
    const result = runSecrets.maskDeep(await handle.done);
    clearInterval(poll);
    clearInterval(controlPoll);
    await checkpointWrites;
    // Final activity + sessionId flush before marking terminal
    try { await runStore.updateActivity(config.runId, handle.activity); } catch { /* best effort */ }
    actLog.logActivity({ ...handle.activity });

    // Store auto-collected outcomes on the run record
    if (handle.outcomes && handle.outcomes.length > 0) {
      try { await runStore.updateOutcomes(config.runId, handle.outcomes); } catch { /* best effort */ }
      actLog.logEvent("outcomes", { count: handle.outcomes.length, types: handle.outcomes.map((o: any) => o.type) });
    }

    // If we received SIGTERM (timeout/shutdown), force exitCode=1 regardless of
    // what the engine returned — an aborted task is not a successful task.
    if (sigterm) {
      result.exitCode = 1;
      result.stderr = (result.stderr ? result.stderr + "\n" : "") + "Killed by SIGTERM (timeout or shutdown)";
    }
    const status = sigterm ? "killed" : (result.exitCode === 0 ? "completed" : "failed");
    actLog.logEvent("done", {
      status, exitCode: result.exitCode, duration: result.duration,
      ...(status !== "completed" && result.stderr ? { error: result.stderr.slice(0, 2000) } : {}),
      ...(result.retryable === false ? { retryable: false } : {}),
    });
    await runStore.completeRun(config.runId, status, result);
    if (config.notifySocket) {
      notifyRunComplete(config.notifySocket, config.runId, config.taskId, status);
    }
  } catch (err) {
    clearInterval(poll);
    clearInterval(controlPoll);
    await checkpointWrites.catch(() => {});
    try { await runStore.updateActivity(config.runId, handle.activity); } catch { /* best effort */ }
    actLog.logEvent("error", { message: err instanceof Error ? err.message : String(err) });
    await runStore.completeRun(config.runId, "failed", errorResult(err));
    if (config.notifySocket) {
      notifyRunComplete(config.notifySocket, config.runId, config.taskId, "failed");
    }
  }

  // Cleanup config file (only in file mode, not DB mode)
  if (!isDbMode) {
    try { unlinkSync(join(process.argv[process.argv.indexOf("--config") + 1])); } catch { /* already gone */ }
  }

  await runStore.close();
  process.exit(0);
}

main().catch((err) => {
  console.error("Runner fatal error:", err);
  process.exit(1);
});

