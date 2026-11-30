/**
 * The instance's cost service (src/costs/service.ts) wired to the orchestrator: tasks and missions
 * from its stores, token-usage records, the media log, harness sessions, computers and their
 * runtime state, settings.costs, and the event bus for budget alerts and reports.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { harnessUsageByTask } from "@polpo-ai/core/task-cost";
import type { CostComputerRuntimeInput, CostMediaInput, CostUsageInput } from "@polpo-ai/core";
import type { Orchestrator } from "../core/orchestrator.js";
import { databaseStoresFor } from "../core/storage.js";
import { FileTokenUsageStore } from "../stores/file-token-usage-store.js";
import { FileMediaLogStore } from "../media/store.js";
import { HarnessSessionStore } from "../harness/session-store.js";
import { CostService } from "../costs/service.js";
import { listPriceOf } from "../costs/prices.js";

const services = new WeakMap<Orchestrator, { polpoDir: string; service: CostService }>();

/** Every media log entry (the store pages at most 200 at a time). */
function allMedia(polpoDir: string): CostMediaInput[] {
  const store = new FileMediaLogStore(() => polpoDir);
  const out: CostMediaInput[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const page = store.list({ limit: 200, ...(cursor ? { cursor } : {}) });
    out.push(...page.entries);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return out;
}

/** The computers' runtime state (.polpo/computers-state.json: status, uptime, activity). */
function computerRuntimes(polpoDir: string): Record<string, CostComputerRuntimeInput | undefined> {
  try {
    const s = JSON.parse(readFileSync(join(polpoDir, "computers-state.json"), "utf-8")) as { computers?: Record<string, CostComputerRuntimeInput> };
    return s.computers ?? {};
  } catch { return {}; }
}

export function costServiceFor(o: Orchestrator): CostService {
  const polpoDir = o.getPolpoDir();
  const cached = services.get(o);
  if (cached && cached.polpoDir === polpoDir) return cached.service;
  const usageStore = () => databaseStoresFor(polpoDir)?.tokenUsageStore ?? new FileTokenUsageStore(polpoDir);
  const service = new CostService({
    polpoDir: () => polpoDir,
    tasks: async () => (o.isInitialized ? await o.getStore().getAllTasks() : []),
    missions: async () => (o.isInitialized ? await o.getAllMissions() : []),
    usage: async () => (await usageStore().list("all")) as CostUsageInput[],
    media: () => allMedia(polpoDir),
    harnessSessions: () => new HarnessSessionStore(polpoDir).list(),
    computers: () => o.getConfig()?.settings?.computers ?? [],
    computerRuntimes: () => computerRuntimes(polpoDir),
    settings: () => o.getConfig()?.settings?.costs,
    listPrice: () => listPriceOf(),
    harnessUsage: (records, taskIds) => harnessUsageByTask(records, taskIds),
    emit: (event, payload) => o.emit(event, payload as never),
    gateways: async () => (o.isInitialized ? (await o.engineCatalog()).gateways : []),
  });
  services.set(o, { polpoDir, service });
  return service;
}
