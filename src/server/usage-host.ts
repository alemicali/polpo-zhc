/**
 * The subscription usage service of a running orchestrator (one per orchestrator and polpo dir),
 * shared by the REST routes, the MCP tools and Polpo's chat tools, and wired into the orchestrator:
 * the gate before a task's run, the automatic resume check, the reports of runs.
 */
import type { Orchestrator } from "../core/orchestrator.js";
import { savePolpoSettingsKey } from "../core/config.js";
import { SubscriptionUsageService, type SubscriptionUsageDeps } from "../usage/service.js";
import { setRunUsageReporter } from "../usage/sink.js";
import { hostCommandRunner, remoteAccountPrefix, accountHostEnv } from "../cli-engine/accounts.js";

/** What only the server knows (its computers): set once by the app. */
export interface UsageHostExtras {
  onComputer?: SubscriptionUsageDeps["onComputer"];
  afterCodexRead?: SubscriptionUsageDeps["afterCodexRead"];
}

const services = new WeakMap<Orchestrator, { polpoDir: string; service: SubscriptionUsageService }>();
const extras = new WeakMap<Orchestrator, UsageHostExtras>();

export function configureUsageHost(o: Orchestrator, x: UsageHostExtras): void {
  extras.set(o, { ...(extras.get(o) ?? {}), ...x });
}

export function usageServiceFor(o: Orchestrator): SubscriptionUsageService {
  const polpoDir = o.getPolpoDir();
  const cached = services.get(o);
  if (cached && cached.polpoDir === polpoDir) return cached.service;
  cached?.service.stop();
  const service = new SubscriptionUsageService({
    polpoDir: () => polpoDir,
    settings: () => o.getConfig()?.settings,
    agents: () => o.getAgents(),
    tasks: () => o.getStore().getAllTasks(),
    catalog: (agent) => o.engineCatalog(agent),
    hostRun: async (command, env, timeoutMs) => hostCommandRunner(command, { ...process.env as Record<string, string>, ...env }, { timeoutMs }),
    onComputer: async (id, command, timeoutMs) => {
      const f = extras.get(o)?.onComputer;
      return f ? f(id, command, timeoutMs) : undefined;
    },
    hostEnv: (a) => accountHostEnv(a),
    remotePrefix: (a) => remoteAccountPrefix(a),
    saveSettings: async (value) => {
      savePolpoSettingsKey(polpoDir, "subscriptionUsage", value);
      await o.reloadConfig();
    },
    emit: (event, payload) => o.emit(event, payload as never),
    pauseTask: (taskId, opts) => o.pauseTask(taskId, opts),
    afterCodexRead: async (x) => { await extras.get(o)?.afterCodexRead?.(x); },
    log: (level, message) => o.emit("log", { level, message } as never),
  });
  services.set(o, { polpoDir, service });
  return service;
}

/** Wire the usage service into the orchestrator: gate, automatic resume check, run reports, busy refresh. */
export function attachUsageService(o: Orchestrator): SubscriptionUsageService {
  const svc = usageServiceFor(o);
  o.setSubscriptionGate((x) => usageServiceFor(o).gate(x));
  o.setAutoResumeCheck(async (check) => (check.kind === "usage" ? usageServiceFor(o).autoResumeCheck(check) : { resume: true }));
  setRunUsageReporter((key, usage) => { usageServiceFor(o).report(key, usage); });
  svc.start();
  return svc;
}
