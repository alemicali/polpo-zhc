import { mcpServerServiceFor } from "./mcp-servers-runtime.js";
import { existsSync } from "node:fs";
import { resolve, basename, join } from "node:path";
import { getPolpoDir } from "../core/constants.js";
import { loadPolpoConfig } from "../core/config.js";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { SyncScheduler } from "./sync-scheduler.js";
import { attachTerminalWebSocket, isTerminalRequestAuthorized, terminalRequestMember, type TerminalWebSocketHandle } from "./terminal.js";
import { attachComputerDesktopWebSocket } from "./computer-desktop-ws.js";
import { attachComputerTerminalWebSocket } from "./computer-terminal-ws.js";
import { configureComputerSsh } from "../sandbox/computer-ssh.js";
import { computerBusy, computerBusyMessage, isComputerBusy } from "../sandbox/computer-busy.js";
import { harnessSessionViews } from "../harness/control.js";
import { computerDesktopsFor } from "../sandbox/desktop.js";
import { attachCodeServerWebSocket, CodeServerManager } from "./code-server.js";
import { attachBrowserDashboardWebSocket } from "./routes/browser-dashboard.js";

import { Orchestrator } from "../core/orchestrator.js";
import { SSEBridge } from "./sse-bridge.js";
import type { Team } from "../core/types.js";
import type { ServerConfig } from "./types.js";
import { withEventOrigin } from "../core/events.js";
import { getStorageRuntime, type StorageRuntime } from "../storage/runtime.js";
import { configureRemoteProviders } from "../sandbox/remote-providers.js";
import { configureSshComputers } from "../sandbox/ssh-adapter.js";
import { TAILNET_STATE_FILE, configureTailnetEgress } from "../sandbox/tailnet-egress.js";
import { tailnetEgressFor } from "@polpo-ai/core/sandbox";
import { SandboxReaper } from "../sandbox/reaper.js";
import { ComputerUpkeep, RECONCILE_EVERY_MS, RECONCILE_WITH_WEBHOOKS_MS, computerManagerWithEvents } from "../sandbox/computers.js";
import { EgressHealth, tasksOnComputer } from "../sandbox/egress-health.js";
import { ComputerLoginKeeper, configureComputerLogins, loginHostOf, markComputerLoginsDirty } from "../sandbox/computer-logins.js";
import { isRemoteComputer, parseCliSettings, runComputerId } from "@polpo-ai/core";
import { computerWebhooksFor } from "../sandbox/computer-webhooks.js";
import { bridgeCommandRunner, HarnessSessionJanitor } from "../harness/janitor.js";
import { computerSandbox } from "../sandbox/manager.js";
import { closeAllConnectorManagers } from "../mcp/manager.js";

/**
 * Polpo HTTP Server.
 *
 * Single-orchestrator architecture. Manages one Polpo instance via HTTP API + SSE streaming.
 *
 * Usage:
 *   const server = new PolpoServer({
 *     port: 3890,
 *     host: "0.0.0.0",
 *     workDir: "./my-project",
 *     autoStart: true,
 *   });
 *   await server.start();
 */
export class PolpoServer {
  private orchestrator!: Orchestrator;
  private sseBridge!: SSEBridge;
  private server: ReturnType<typeof serve> | null = null;
  private terminalWs: TerminalWebSocketHandle | null = null;
  private codeServerManager: CodeServerManager | null = null;
  private codeServerWs: { close: () => void } | null = null;
  private browserDashboardWs: { close: () => void } | null = null;
  private computerDesktopWs: { close: () => void } | null = null;
  private computerTerminalWs: { close: () => void } | null = null;
  private syncScheduler: SyncScheduler | null = null;
  private syncRunning = false;
  private shutdownHandlers: (() => void)[] = [];
  private supervisorRun: Promise<void> | null = null;
  private storage: StorageRuntime | null = null;
  private sandboxReaper: SandboxReaper | null = null;
  private computerUpkeep: ComputerUpkeep | null = null;
  private egressHealth: EgressHealth | null = null;
  private loginKeeper: ComputerLoginKeeper | null = null;
  private loginDirtyListener: ((e: { agentName: string }) => void) | null = null;
  private harnessJanitor: HarnessSessionJanitor | null = null;

  constructor(private config: ServerConfig) {}

  /** Initialize the orchestrator (called at start or after setup completes). */
  private async initOrchestrator(overrideWorkDir?: string): Promise<void> {
    const workDir = resolve(overrideWorkDir ?? this.config.workDir);
    const polpoDir = getPolpoDir(workDir);
    const persistedConfig = loadPolpoConfig(polpoDir);
    // Source of truth at runtime is the configured TeamStore/AgentStore
    // (sqlite by default, file when storage="file", postgres when configured).
    // We always pass the first-run defaultTeam to initInteractive — the
    // orchestrator's populateStores() guards against re-seeding when ANY
    // team already exists in the store, so this is safe across all
    // backends and survives explicit user deletes.
    const defaultTeam: Team = {
      name: "default",
      agents: [{ name: "dev-1", role: "developer" }],
    };

    // Init may run inside the setup request: timers and pollers it starts belong to the system
    await withEventOrigin({ source: "system" }, () => this.orchestrator.initInteractive(
      persistedConfig?.project ?? basename(workDir), [defaultTeam]));

    // Storage buckets: mount the enabled ones on this host (the server is the only process that
    // mounts) and let workspaces ask which mounts an agent may see.
    const o = this.orchestrator;
    const storage = getStorageRuntime(polpoDir, o.getVaultStore(), (payload) => o.emit("storage:changed", payload));
    if (this.storage && this.storage !== storage) await this.storage.shutdown().catch(() => {});
    this.storage = storage;
    o.setStorageMountProvider(storage);
    void withEventOrigin({ source: "system" }, () => storage.startMounts()).catch((err) => {
      console.error("[PolpoServer] Storage mounts failed to start:", err instanceof Error ? err.message : err);
    });

    // Remote sandbox providers (Daytona, E2B): settings in settings.sandbox.providers, keys in
    // the vault entry each one references.
    configureRemoteProviders(o.getVaultStore(), () => o.getConfig()?.settings?.sandbox?.providers as Record<string, unknown> | undefined);
    // SSH machines (computers of kind "ssh"): their connection settings, and the vault their keys are in
    configureSshComputers({
      vaultStore: o.getVaultStore() ?? undefined,
      computers: () => o.getConfig()?.settings?.computers ?? [],
      stateDir: join(polpoDir, "ssh"),
    });
    // Tailscale in remote computers (egress through a tailnet-only proxy): the auth key's vault, and
    // each computer's tailnet egress from the current settings (brought up when it starts or resumes)
    // (healthy checks are shared with the task runners through .polpo/tailnet-egress.json)
    configureTailnetEgress({
      vaultStore: o.getVaultStore() ?? undefined,
      egressFor: (computer) => tailnetEgressFor(computer, o.getConfig()?.settings, o.getConfig()?.project),
      stateFile: join(polpoDir, TAILNET_STATE_FILE),
    });
    // SSH through the tailnet (settings.computers[].ssh): applied again when a computer starts or wakes
    configureComputerSsh({
      deps: () => ({ settings: o.getConfig()?.settings, instance: o.getConfig()?.project, vault: o.getVaultStore() ?? undefined }),
      onResult: (computer, status) => {
        if (!status.error) return;
        computerManagerWithEvents(polpoDir, (payload) => o.emit("computer:changed", payload)).note(computer, "warn", `SSH through the tailnet could not be applied: ${status.error}`);
      },
    });

    // Remote VM pool upkeep: expired and orphaned VMs, warm VMs (server process only)
    this.sandboxReaper?.stop();
    this.sandboxReaper = new SandboxReaper({
      polpoDir,
      settings: () => o.getConfig()?.settings?.sandbox,
      onDeleted: (e) => o.emit("sandbox:destroyed", {
        workspaceId: e.remoteId, provider: e.provider, durationMs: 0, reason: e.reason, remoteId: e.remoteId, outcome: "destroyed",
        ...(e.owner && e.owner !== "-" ? { agentName: e.owner } : {}),
      }),
      onWarmCreated: (e) => o.emit("log", { level: "info", message: `[sandbox] warm ${e.provider} VM ${e.remoteId} ready` }),
      onError: (message) => o.emit("log", { level: "warn", message: `[sandbox] ${message}` }),
    });
    this.sandboxReaper.start();

    // Computers (persistent machines): stop the ones nobody used for their idle time (never
    // delete them; Daytona v2: hibernate, safety snapshots, rotation before the wall clock),
    // announce status changes made by task runners
    this.computerUpkeep?.stop();
    const webhooks = () => computerWebhooksFor(o, () => computerManagerWithEvents(polpoDir, (payload) => o.emit("computer:changed", payload)),
      (level, message) => o.emit("log", { level, message: `[computers] ${message}` }));
    this.computerUpkeep = new ComputerUpkeep(
      computerManagerWithEvents(
        polpoDir, (payload) => o.emit("computer:changed", payload), (level, message) => o.emit("log", { level, message: `[computers] ${message}` }),
        () => o.getConfig()?.settings?.computers ?? [],
      ),
      () => o.getConfig()?.settings?.computers ?? [],
      (message) => o.emit("log", { level: "warn", message: `[computers] ${message}` }),
      (c) => computerSandbox(c, o.getConfig()?.settings),
      {
        // providers that push their machines' events (webhooks): the reconcile is only a safety net
        reconcileEveryMs: async () => (await webhooks().pushing().catch(() => false) ? RECONCILE_WITH_WEBHOOKS_MS : RECONCILE_EVERY_MS),
        beforeReconcile: () => webhooks().autoRegister(),
      },
    );
    this.computerUpkeep.start();

    // Egress health (egressMode "full", or a block / pause failure policy): each running computer's
    // tunnel checked and kept as its policy wants; state changes announced; "pause" pauses its tasks
    this.egressHealth?.stop();
    this.egressHealth = new EgressHealth({
      computers: () => o.getConfig()?.settings?.computers ?? [],
      settings: () => o.getConfig()?.settings,
      instance: () => o.getConfig()?.project,
      manager: () => computerManagerWithEvents(polpoDir, (payload) => o.emit("computer:changed", payload)),
      emit: (payload) => o.emit("computer:changed", payload),
      log: (level, message) => o.emit("log", { level, message: `[egress] ${message}` }),
      pauseTasks: async (computerId, reason) => {
        const [tasks, runs, agents] = await Promise.all([o.getStore().getAllTasks(), o.getRunStore().getActiveRuns(), o.getAgents()]);
        const ids = tasksOnComputer(computerId, tasks, runs.map((r) => ({ taskId: r.taskId, computerId: runComputerId(r) })), agents);
        const paused: string[] = [];
        for (const id of ids) {
          try { await o.pauseTask(id, { reason, by: "polpo" }); paused.push(id); } catch { /* finished or changed meanwhile */ }
        }
        return paused;
      },
      resumeTasks: async (_computerId, reason, message) => {
        const tasks = (await o.getStore().getAllTasks()).filter((t) => t.status === "paused" && t.pause?.reason === reason);
        const resumed: string[] = [];
        for (const t of tasks) {
          try { await o.resumeTask(t.id, { message, by: "polpo" }); resumed.push(t.id); } catch { /* resumed or deleted meanwhile */ }
        }
        return resumed;
      },
    });
    this.egressHealth.start();

    // Sign-ins kept across a recreation (settings.computers[].persistLogins): the CLI accounts'
    // config directories bound to each computer and its browser profiles, copied (encrypted) while
    // it runs and put back on a machine recreated from its image (computer-logins.ts)
    configureComputerLogins({
      sourcesFor: (c) => {
        const raw = (o.getConfig()?.settings?.harnesses as { cli?: unknown } | undefined)?.cli;
        let accounts: Array<{ computer?: string; configDir: string }> = [];
        try { accounts = raw ? parseCliSettings(raw).accounts : []; } catch { /* no accounts */ }
        return { cliDirs: accounts.filter((a) => a.computer === c.id).map((a) => a.configDir), browserProfiles: true };
      },
    });
    this.loginKeeper?.stop();
    const loginManager = () => computerManagerWithEvents(polpoDir, (payload) => o.emit("computer:changed", payload));
    this.loginKeeper = new ComputerLoginKeeper({
      polpoDir: () => polpoDir,
      computers: () => o.getConfig()?.settings?.computers ?? [],
      isRunning: (c) => loginManager().live(c.id).status === "running",
      whenRunning: (c, fn) => loginManager().whenRunning(c, (d) => fn(loginHostOf(d))),
      log: (level, message) => o.emit("log", { level, message: `[computers] ${message}` }),
    });
    this.loginKeeper.start();
    // an agent's run ended on its computer: what it signed in to is copied soon
    if (this.loginDirtyListener) o.off("agent:finished", this.loginDirtyListener as never);
    this.loginDirtyListener = (e) => {
      void o.getAgents().then((agents) => {
        const id = agents.find((a) => a.name === e.agentName)?.defaultComputer;
        const c = id ? (o.getConfig()?.settings?.computers ?? []).find((x) => x.id === id) : undefined;
        if (c && isRemoteComputer(c)) markComputerLoginsDirty(c.id);
      }).catch(() => undefined);
    };
    o.on("agent:finished", this.loginDirtyListener as never);

    // Harness sessions follow their task, agent and computer: reset when one is deleted, and a
    // sweep (now and every few minutes) for the orphans a delete left behind
    this.harnessJanitor?.stop();
    const computersNow = () => o.getConfig()?.settings?.computers ?? [];
    this.harnessJanitor = new HarnessSessionJanitor({
      polpoDir: () => o.getPolpoDir(),
      vault: () => o.getVaultStore() ?? undefined,
      onComputer: bridgeCommandRunner(
        () => computerManagerWithEvents(o.getPolpoDir(), (payload) => o.emit("computer:changed", payload), undefined, computersNow),
        computersNow,
      ),
      taskExists: async (taskId) => !!(await o.getStore().getTask(taskId)),
      agentNames: async () => (await o.getAgents()).map((a) => a.name),
      computerIds: () => (o.getConfig() ? computersNow().map((c) => c.id) : undefined),
      log: (level, message) => o.emit("log", { level, message }),
    });
    this.harnessJanitor.start({ on: (e, fn) => o.on(e, fn), off: (e, fn) => o.off(e, fn) });

    // Hosted MCP servers: approval tool calls become Approvals requests, approved calls run here
    mcpServerServiceFor(o);

    // Start the SSE bridge. After a setup from the dashboard, reuse the placeholder bridge:
    // the routes and the connected browsers hold that instance, and a new bridge would
    // leave them without events until a restart.
    if (!this.sseBridge) this.sseBridge = new SSEBridge(this.orchestrator);
    this.sseBridge.start();

    console.log("\n  Orchestrator initialized — dashboard is ready.\n");
  }

  /** Called by the initialize endpoint to transition from uninitialized → ready. */
  async completeSetup(workDir: string): Promise<void> {
    this.orchestrator.resetWorkDir(workDir);
    await this.initOrchestrator(workDir);
    this.ensureSupervisorRunning("setup complete");
  }

  private ensureSupervisorRunning(reason: string): void {
    if (this.config.autoStart === false) return;
    if (!this.orchestrator?.isInitialized) return;
    if (this.supervisorRun) return;

    // The loop outlives the request that may have woken it: its events are the system's own
    this.supervisorRun = withEventOrigin({ source: "system" }, () => this.orchestrator.run())
      .catch((err) => {
        console.error(`[PolpoServer] Supervisor loop crashed (${reason}):`, err instanceof Error ? err.message : err);
        this.orchestrator?.emit("orchestrator:stopped", { reason: "error", message: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        this.supervisorRun = null;
      });
  }

  /** Start the server: init orchestrator if config exists, bind HTTP. */
  async start(): Promise<void> {
    const workDir = resolve(this.config.workDir);
    this.orchestrator = new Orchestrator(workDir);
    this.codeServerManager = new CodeServerManager(this.orchestrator);
    const wakeSupervisor = () => this.ensureSupervisorRunning("task event");
    this.orchestrator.on("task:created", wakeSupervisor);
    this.orchestrator.on("task:updated", wakeSupervisor);
    this.shutdownHandlers.push(() => {
      this.orchestrator.off("task:created", wakeSupervisor);
      this.orchestrator.off("task:updated", wakeSupervisor);
    });

    const configPath = join(getPolpoDir(workDir), "polpo.json");
    const hasConfig = existsSync(configPath);

    if (hasConfig) {
      await this.initOrchestrator();

      this.ensureSupervisorRunning("startup");
    } else {
      // No config yet — placeholder SSE bridge, orchestrator will be initialized after setup
      this.sseBridge = new SSEBridge(this.orchestrator);
    }

    // Auto-push scheduler — reads `<polpoDir>/sync-config.json` so its
    // state survives restarts. Activates only when the schedule's
    // `enabled` flag is true and R2 is configured.
    this.syncScheduler = new SyncScheduler(
      getPolpoDir(workDir),
      workDir,
      () => this.syncRunning,
    );
    this.syncScheduler.reload();

    const app = createApp(this.orchestrator, this.sseBridge, {
      apiKeys: this.config.apiKeys,
      corsOrigins: this.config.corsOrigins,
      workDir,
      onInitialize: (workDir: string) => this.completeSetup(workDir),
      wakeSupervisor: () => this.ensureSupervisorRunning("task route"),
      codeServerManager: this.codeServerManager,
      // Late-bound: terminalWs is created after this createApp() call, but
      // the Processes panel only reads it at request time.
      getTerminalHandle: () => this.terminalWs,
      syncScheduler: this.syncScheduler,
    });

    this.server = serve({
      fetch: app.fetch,
      port: this.config.port,
      hostname: this.config.host,
      // Keep native fetch responses compatible with libraries that check instanceof Response.
      overrideGlobalObjects: false,
    });
    this.terminalWs = attachTerminalWebSocket(this.server, this.orchestrator, {
      apiKeys: this.config.apiKeys,
      workDir,
    });
    this.codeServerWs = attachCodeServerWebSocket(this.server, this.codeServerManager, this.orchestrator, {
      apiKeys: this.config.apiKeys,
      workDir,
    });
    // agent-browser dashboard WebSocket proxy. Path:
    //   /api/v1/browser-dashboard/view/... → ws://127.0.0.1:<dashboard-port>/...
    // every WebSocket is authorized like the terminal (API key or the instance session cookie)
    const authorizeWs = (req: import("node:http").IncomingMessage, query: Record<string, string | string[] | undefined>) => isTerminalRequestAuthorized(
      req, this.orchestrator.isInitialized ? this.orchestrator.getPolpoDir() : getPolpoDir(workDir), this.config.apiKeys ?? [], query.api_key,
    );
    this.browserDashboardWs = attachBrowserDashboardWebSocket(this.server, { authorize: authorizeWs });
    // a computer's live view (its desktop over VNC, take control):
    //   /api/v1/computers/:id/desktop/vnc → the VM's websockify through the provider's preview link
    //   the server answers the VM's VNC password itself; input passes only for the person holding it
    const desktopWs = attachComputerDesktopWebSocket(this.server, {
      authorize: authorizeWs,
      ready: () => this.orchestrator.isInitialized,
      computer: (id) => (this.orchestrator.getConfig()?.settings?.computers ?? []).find((c) => c.id === id),
      desktops: () => computerDesktopsFor(this.orchestrator.getPolpoDir(), {
        manager: () => computerManagerWithEvents(this.orchestrator.getPolpoDir(), (payload) => this.orchestrator.emit("computer:changed", payload)),
        sandboxFor: (c) => computerSandbox(c, this.orchestrator.getConfig()?.settings),
        vault: () => this.orchestrator.getVaultStore(),
        agents: () => this.orchestrator.getAgents(),
      }),
      // the person, as the REST routes see them (member email, else "someone")
      person: (req) => terminalRequestMember(req, this.orchestrator.getPolpoDir()),
      holder: (id) => {
        const control = this.orchestrator.getComputerTakeover()?.get(id);
        return control?.holder === "person" ? control.person ?? "someone" : undefined;
      },
    });
    const onControl = (e: { id?: string }) => desktopWs.controlChanged(e?.id);
    this.orchestrator.on("computer:takeover", onControl);
    this.computerDesktopWs = { close: () => { this.orchestrator.off("computer:takeover", onControl); desktopWs.close(); } };
    // an operator's shell on a remote computer: /api/v1/computers/:id/terminal/ws -> the provider's PTY
    // (no server environment; opening and closing go in the computer's activity, never what is typed)
    const operatorManager = () => computerManagerWithEvents(this.orchestrator.getPolpoDir(), (payload) => this.orchestrator.emit("computer:changed", payload));
    this.computerTerminalWs = attachComputerTerminalWebSocket(this.server, {
      authorize: authorizeWs,
      ready: () => this.orchestrator.isInitialized,
      computer: (id) => (this.orchestrator.getConfig()?.settings?.computers ?? []).find((c) => c.id === id),
      person: (req) => terminalRequestMember(req, this.orchestrator.getPolpoDir()),
      openPty: async (computer, command, size) => {
        const sandbox = computerSandbox(computer, this.orchestrator.getConfig()?.settings);
        if ("error" in sandbox) throw new Error(sandbox.error);
        const driver = await operatorManager().attach(computer, sandbox);
        if (!driver.pty) throw new Error(`Computer "${computer.id}" (${computer.kind}) has no terminal API here: use a Daytona v2 or E2B computer, or SSH through the tailnet`);
        const pty = await driver.pty(command, { ...size, env: { TERM: "xterm-256color", COLORTERM: "truecolor" } });
        return { pty, ...(driver.hold ? { release: driver.hold() } : {}) };
      },
      busy: async (computer) => {
        const tasks = await this.orchestrator.getStore().getAllTasks().catch(() => []);
        const busy = computerBusy(computer.id, tasks, harnessSessionViews(this.orchestrator.getPolpoDir(), { computer: computer.id }));
        if (!isComputerBusy(busy)) return undefined;
        return computerBusyMessage(computer.id, busy, "stop", "").replace(/ Stopping it now.*$/, "");
      },
      note: (computer, message) => {
        operatorManager().note(computer, "info", message);
        this.orchestrator.emit("computer:changed", { id: computer.id, action: "updated" });
      },
    });

    const base = `http://${this.config.host}:${this.config.port}`;

    console.log(`\n  Listening  ${base}`);
    console.log(`  WorkDir    ${workDir}`);
    console.log(`  API        ${base}/api/v1/health`);
    console.log();

    // Signal handlers for graceful shutdown
    const onSignal = () => { this.stop(); };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
    this.shutdownHandlers.push(() => {
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
    });
  }

  private stopping?: Promise<void>;

  /**
   * Graceful shutdown: stop orchestrator, close HTTP server. Safe to call more than once: a
   * SIGTERM reaches both this server's handler and the CLI's, and they share one shutdown.
   */
  stop(): Promise<void> {
    this.stopping ??= this.shutdown();
    return this.stopping;
  }

  private async shutdown(): Promise<void> {
    console.log("\nShutting down Polpo Server...");
    this.sseBridge?.dispose();
    this.terminalWs?.close();
    this.browserDashboardWs?.close();
    this.computerDesktopWs?.close();
    this.computerTerminalWs?.close();
    this.terminalWs = null;
    this.codeServerWs?.close();
    this.codeServerWs = null;
    this.syncScheduler?.stop();
    this.codeServerManager?.close();
    if (this.orchestrator?.isInitialized) {
      await this.orchestrator.gracefulStop();
    }
    // Unmount buckets after the runners stopped using them.
    this.sandboxReaper?.stop();
    this.computerUpkeep?.stop();
    this.egressHealth?.stop();
    this.loginKeeper?.stop();
    this.harnessJanitor?.stop();
    await this.storage?.shutdown().catch((err) => {
      console.error("[PolpoServer] Storage unmount failed:", err instanceof Error ? err.message : err);
    });
    // Close connector (MCP) connections and stop local connector processes
    await closeAllConnectorManagers().catch(() => undefined);
    this.server?.close();
    for (const fn of this.shutdownHandlers) fn();
    console.log("Polpo Server stopped.");
  }

  /** Get the orchestrator (for programmatic access). */
  getOrchestrator(): Orchestrator {
    return this.orchestrator;
  }
}

// Re-exports
export { createApp } from "./app.js";
export type { AppOptions } from "./app.js";
export { SSEBridge } from "./sse-bridge.js";
export type {
  ServerConfig,
  ApiResponse,
  ApiError,
  SSEEvent,
  CreateTaskRequest,
  UpdateTaskRequest,
  CreateMissionRequest,
  UpdateMissionRequest,
  AddAgentRequest,
} from "./types.js";

// Route factories — shared routes re-exported from @polpo-ai/server
export {
  taskRoutes, missionRoutes, chatRoutes, notificationRoutes, approvalRoutes,
  playbookRoutes, stateRoutes, completionRoutes, peerRoutes, scheduleRoutes,
  watcherRoutes, vaultRoutes, healthRoutes, agentRoutes, eventRoutes, configRoutes,
} from "@polpo-ai/server";
// eventRoutes now in @polpo-ai/server (decoupled with EventBridge interface)
export { skillRoutes } from "./routes/skills.js";
export { authRoutes } from "./routes/auth.js";
export { fileRoutes } from "./routes/files.js";
// configRoutes now in @polpo-ai/server (decoupled with saveConfig dep)
export { publicConfigRoutes } from "./routes/config.js";
