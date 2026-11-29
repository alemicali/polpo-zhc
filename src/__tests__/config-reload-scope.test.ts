import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orchestrator, configSections } from "../core/orchestrator.js";
import { savePolpoSettingsKey } from "../core/config.js";
import { InMemoryTaskStore, InMemoryRunStore, InMemoryTaskControlStore, createTestAgent } from "./fixtures.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("config:reloaded after a settings save", () => {
  let dir: string;
  let orchestrator: Orchestrator;
  let events: Array<{ timestamp: string; changed?: string[] }>;
  const polpoDir = () => join(dir, ".polpo");
  const base = { project: "p", settings: { maxRetries: 1, workDir: ".", logLevel: "quiet", storage: "file" } };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "polpo-reload-scope-"));
    mkdirSync(polpoDir(), { recursive: true });
    writeFileSync(join(polpoDir(), "polpo.json"), JSON.stringify(base, null, 2));
    orchestrator = new Orchestrator({
      workDir: dir,
      store: new InMemoryTaskStore(),
      runStore: new InMemoryRunStore(),
      taskControlStore: new InMemoryTaskControlStore(),
      assessFn: async () => ({ passed: true, checks: [], metrics: [], timestamp: new Date().toISOString() }),
    });
    await orchestrator.initInteractive("p", { name: "t", agents: [createTestAgent({ name: "a" })] });
    events = [];
    orchestrator.on("config:reloaded", (e) => events.push(e));
  });

  afterEach(async () => {
    await orchestrator.gracefulStop?.(0).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  it("names only the settings key that changed (a CLI account renamed: settings.harnesses)", async () => {
    const cli = { accounts: [{ id: "me-claude", cli: "claude", owner: "instance", computer: "host", configDir: "/tmp/x", label: "Mine" }] };
    savePolpoSettingsKey(polpoDir(), "harnesses", { enabled: [], cli });
    await orchestrator.reloadConfig();
    savePolpoSettingsKey(polpoDir(), "harnesses", { enabled: [], cli: { accounts: [{ ...cli.accounts[0], label: "Renamed" }] } });
    await orchestrator.reloadConfig();
    expect(events.map((e) => e.changed)).toEqual([["settings.harnesses"], ["settings.harnesses"]]);
  });

  it("sends an empty list when nothing in polpo.json changed", async () => {
    await orchestrator.reloadConfig();
    expect(events.map((e) => e.changed)).toEqual([[]]);
  });

  it("names the branding when it changes", async () => {
    writeFileSync(join(polpoDir(), "polpo.json"), JSON.stringify({ ...base, settings: { ...base.settings, branding: { productName: "Q" } } }, null, 2));
    await orchestrator.reloadConfig();
    expect(events.at(-1)?.changed).toEqual(["settings.branding"]);
  });

  it("one save, one reload: the file watcher doesn't reload what the save already applied", async () => {
    savePolpoSettingsKey(polpoDir(), "sandbox", { provider: "local" });
    await orchestrator.reloadConfig();
    await wait(900); // past the watcher's 500 ms debounce
    expect(events).toHaveLength(1);
    expect(events[0]!.changed).toEqual(["settings.sandbox"]);
  });

  it("an edit on disk (outside the API) is still picked up by the watcher, once", async () => {
    writeFileSync(join(polpoDir(), "polpo.json"), JSON.stringify({ ...base, settings: { ...base.settings, maxRetries: 3 } }, null, 2));
    await wait(1200);
    expect(events).toHaveLength(1);
    expect(events[0]!.changed).toEqual(["settings.maxRetries"]);
  });

  it("reloads asked at the same time run one after the other", async () => {
    savePolpoSettingsKey(polpoDir(), "computers", [{ id: "c1", kind: "host" }]);
    const results = await Promise.all([orchestrator.reloadConfig(), orchestrator.reloadConfig()]);
    expect(results).toEqual([true, true]);
    expect(events.map((e) => e.changed)).toEqual([["settings.computers"], []]);
  });
});

describe("configSections", () => {
  it("treats no providers and an empty providers map alike", () => {
    const a = configSections({ version: "1", project: "p", teams: [], tasks: [], settings: {} as never, providers: {} });
    const b = configSections({ version: "1", project: "p", teams: [], tasks: [], settings: {} as never });
    expect(a.get("providers")).toBe(b.get("providers"));
  });
});
