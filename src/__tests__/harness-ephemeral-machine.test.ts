/**
 * Agent harnesses on an ephemeral Daytona machine: a task whose sandbox is
 * `{ computer: "ephemeral", provider: "daytona" }` gets a VM made for its run (the runner image,
 * its volumes at /volumes/<name>, its size), the harness bridge starts there as on a declared
 * computer, and the VM is deleted when the run ends — completed, failed or killed. A fake Daytona
 * provider stands in for the service.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TaskRunner, agentEngineProblem, effectiveLifecycle, ephemeralMachineId, finishRunContext, isEphemeralRemoteSandbox, mergeRunContext, normalizeTaskSandbox, resolveSandbox,
  type EffectiveSandbox, type ResolvedSandboxVolume, type TaskRunContext,
} from "@polpo-ai/core";
import { ephemeralComputeEstimates } from "@polpo-ai/core/costs";
import {
  EPHEMERAL_HARNESS_LIFETIME_MINUTES, ephemeralLifetimeMinutes, ephemeralRunSandbox, spawnHarnessEngine, type HarnessEngineDeps,
} from "../adapters/harness-engine.js";
import { RemoteWorkspace } from "../sandbox/remote.js";
import type { CreateSpec, RemoteAdapter, RemoteDriver } from "../sandbox/remote-adapters.js";
import { HarnessSessionStore, harnessSessionKey } from "../harness/session-store.js";
import { orphanReason } from "../harness/janitor.js";
import { tailnetCommandProxyEnv, tailnetEgress, TAILNET_COMMAND_PROXY } from "../sandbox/tailnet-egress.js";
import { SandboxPool, instanceLabel, poolFilePath } from "../sandbox/pool.js";
import { SandboxReaper } from "../sandbox/reaper.js";
import { WorkspaceShell } from "../sandbox/manager.js";
import { TypedEmitter } from "../core/events.js";

const dirs: string[] = [];
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); vi.restoreAllMocks(); });

const settings = {
  harnesses: { enabled: ["codex"], codex: { auth: "api-key", credentialRef: { owner: "ops", service: "openai" } } },
  sandbox: { providers: { daytona: { api: "v2" } } },
} as any;
// "ricerca" works on this server: no computer, harnesses not allowed there
const agent = { name: "ricerca", role: "research", engine: { harness: "codex", model: "gpt-5.5" } } as any;
const done = (text: string) => ({ text, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15 } });

function memoryVault() {
  const m = new Map<string, any>([["ops/openai", { type: "api_key", credentials: { apiKey: "sk-openai-secret" } }]]);
  return {
    get: async (o: string, s: string) => m.get(`${o}/${s}`),
    set: async (o: string, s: string, e: any) => { m.set(`${o}/${s}`, e); },
    remove: async (o: string, s: string) => m.delete(`${o}/${s}`),
    getAllForAgent: async () => ({}), list: async () => [], hasEntries: async () => false, patch: async () => [], renameAgent: async () => {}, removeAgent: async () => {},
  } as any;
}

const volume: ResolvedSandboxVolume = {
  name: "research", kind: "bucket", strategy: "mounted", mountPath: "/volumes/research", access: "read-write", driver: "rclone",
  remote: { bucket: "polpo-research", credentials: { accessKeyId: "AKIA-volume", secretAccessKey: "volume-secret" } },
};

const ephemeralSandbox = (over: Partial<EffectiveSandbox> = {}): EffectiveSandbox => ({
  provider: "daytona", network: { mode: "open" }, resources: { cpus: 2, memoryMb: 4096 }, providerOptions: {}, denied: [],
  isolation: "reuse", lifecycle: effectiveLifecycle(undefined), volumes: [{ name: "research", access: "read-write" }], ...over,
});

/** A fake Daytona v2: VMs whose commands are recorded, with processes (the bridge) and ports. */
function fakeDaytona(o: { v0?: boolean } = {}) {
  const created: CreateSpec[] = [];
  const vms: Array<{ id: string; destroyed: boolean; execs: Array<{ command: string; env?: Record<string, string> }>; spawns: Array<{ command: string; env?: Record<string, string> }> }> = [];
  const adapter: RemoteAdapter = {
    provider: "daytona",
    fastSuspend: false,
    suspendById: async () => {},
    create: async (spec) => {
      created.push(spec);
      const vm = { id: `sbx_${vms.length + 1}`, destroyed: false, execs: [] as any[], spawns: [] as any[] };
      vms.push(vm);
      const driver: RemoteDriver = {
        remoteId: vm.id,
        exec: async (command, opts) => {
          vm.execs.push({ command, ...(opts.env ? { env: opts.env } : {}) });
          if (command.startsWith("for p in")) return { exitCode: 0, stdout: "4100", stderr: "" };
          if (command.startsWith("printf %s \"$HOME\"")) return { exitCode: 0, stdout: "/home/daytona", stderr: "" };
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        readFile: async () => { throw new Error("no such file"); },
        writeFile: async () => {},
        suspend: async () => {}, resume: async () => {},
        destroy: async () => { vm.destroyed = true; },
        ...(o.v0 ? {} : {
          spawn: async (command: string, opts: { env?: Record<string, string> }) => {
            vm.spawns.push({ command, ...(opts.env ? { env: opts.env } : {}) });
            let end!: () => void;
            const exited = new Promise<{ exitCode: number }>((r) => { end = () => r({ exitCode: 0 }); });
            return {
              id: `proc_${vm.spawns.length}`, stdout: new ReadableStream({ start(c) { c.close(); } }), stderr: new ReadableStream({ start(c) { c.close(); } }),
              wait: () => exited, kill: async () => end(), detach: () => {},
            };
          },
          portEndpoint: async (port: number) => ({ url: `wss://${port}-${vm.id}.proxy.daytona.test` }),
        }),
      };
      return driver;
    },
    connect: async () => { throw new Error("not pooled"); },
    list: async () => [],
    remove: async (id) => { const vm = vms.find((v) => v.id === id); if (vm) vm.destroyed = true; },
  };
  const createWorkspace: NonNullable<HarnessEngineDeps["createWorkspace"]> = (sandbox, req) => new RemoteWorkspace("daytona", {
    root: req.root, writable: req.writable, readable: req.readable, volumes: req.volumes, sandbox, onEvent: req.onRemoteEvent, pool: req.pool,
    labels: req.labels, lifetimeMinutes: req.lifetimeMinutes, adapter,
  });
  return { adapter, created, vms, createWorkspace };
}

/** A runtime like the AI SDK's: its session starts the bridge through the sandbox, then turns. */
function fakeRuntime(o: { turn?: (prompt: string, x: any) => Promise<any>; failSession?: string; sessions?: any[] } = {}) {
  return {
    harness: "codex",
    createSession: async (x: any) => {
      o.sessions?.push(x);
      if (o.failSession) throw new Error(o.failSession);
      const proc = await x.sandbox.spawn({ command: "node bridge.mjs", abortSignal: x.abortSignal });
      return {
        sessionId: x.sessionId ?? "hs-1", workDir: "/work", isResume: !!x.resumeFrom,
        turn: o.turn ?? (async () => done("dossier ready")),
        steer: async () => {},
        detach: async () => ({ type: "resume-session", data: {} }),
        stop: async () => { await proc.kill(); return { type: "resume-session", data: {} }; },
        destroy: async () => {},
      };
    },
  };
}

function run(o: { daytona: ReturnType<typeof fakeDaytona>; runtime?: ReturnType<typeof fakeRuntime>; ctx?: Record<string, unknown>; task?: Record<string, unknown>; polpoDir?: string; store?: HarnessSessionStore }) {
  const root = tmp("polpo-eph-");
  const polpoDir = o.polpoDir ?? join(root, ".polpo");
  mkdirSync(polpoDir, { recursive: true });
  const transcript: any[] = [];
  const vault = memoryVault();
  const store = o.store ?? new HarnessSessionStore(polpoDir, vault);
  const handle = spawnHarnessEngine(agent, { id: "t1", title: "census", description: "map the zone", expectations: [], status: "in_progress", ...o.task } as any, root,
    { polpoDir, outputDir: join(polpoDir, "output", "t1"), vaultStore: vault, runId: "run_Abc-1", sandbox: ephemeralSandbox(), volumes: [volume], ...o.ctx } as any, {
      settings: () => settings,
      createWorkspace: o.daytona.createWorkspace,
      runtimeFactory: () => (o.runtime ?? fakeRuntime()) as any,
      recordUsage: async () => {},
      sleep: async () => {},
      unavailableWaitMs: 0,
      store,
    });
  handle.onTranscript = (e) => transcript.push(e);
  return { handle, transcript, polpoDir, store };
}

describe("a harness task on an ephemeral Daytona machine", () => {
  it("provisions a fresh VM (runner image, size, volumes, labels), starts the bridge there, and deletes the VM at the end", async () => {
    const daytona = fakeDaytona();
    const r = run({ daytona });
    const result = await r.handle.done;
    expect(result).toMatchObject({ exitCode: 0, stdout: "dossier ready" });

    // one VM, made for this run: never kept for another one, labelled with the run
    expect(daytona.created).toHaveLength(1);
    const spec = daytona.created[0]!;
    expect(spec.keep).toBe(false);
    expect(spec.labels).toMatchObject({ "polpo-run": "run_Abc-1", "polpo-ephemeral": "1", "polpo-harness": "codex", "polpo-scope": "task", "polpo-agent": "ricerca", "polpo-instance": instanceLabel(r.polpoDir) });
    expect(spec.lifetimeMinutes).toBe(EPHEMERAL_HARNESS_LIFETIME_MINUTES);
    expect(spec.sandbox).toMatchObject({ isolation: "fresh", lifecycle: { onRelease: "destroy" }, resources: { cpus: 2, memoryMb: 4096 } });
    // no image named: the runner image (the adapter's default) — nothing in the options overrides it
    expect(spec.sandbox.providerOptions.image).toBeUndefined();

    const vm = daytona.vms[0]!;
    // the volume is mounted at /volumes/research with its keys in the command's environment only
    const mount = vm.execs.find((e) => e.command.includes("rclone mount"));
    expect(mount?.command).toContain("'/volumes/research'");
    expect(mount?.command).not.toContain("volume-secret");
    expect(mount?.env?.RCLONE_CONFIG_POLPO_SECRET_ACCESS_KEY).toBe("volume-secret");
    // the bridge started in the VM, as on a declared computer
    expect(vm.spawns).toHaveLength(1);
    expect(vm.spawns[0]!.command).toContain("node bridge.mjs");
    // …and the VM is gone
    expect(vm.destroyed).toBe(true);
    expect(r.handle.activity.runContext?.machine?.state).toBe("destroyed");
    expect(r.handle.activity.runContext?.remoteId).toBe(vm.id);
    expect(r.transcript.some((e) => /ephemeral Daytona machine sbx_1, made for this run/.test(e.message ?? ""))).toBe(true);
    expect(r.transcript.some((e) => /Ephemeral machine sbx_1 deleted/.test(e.message ?? ""))).toBe(true);

    // its session ran on the ephemeral machine and can never be resumed
    const s = r.store.get(harnessSessionKey({ scope: "task", taskId: "t1" }))!;
    expect(s).toMatchObject({ computerId: ephemeralMachineId("run_Abc-1"), ephemeral: { provider: "daytona", runId: "run_Abc-1" }, resumable: false });
    // the pool forgets it (nothing for the reaper to delete)
    expect(new SandboxPool(poolFilePath(r.polpoDir)).list()).toEqual([]);
  });

  it("a task time limit sets the VM's wall clock", async () => {
    expect(ephemeralLifetimeMinutes(90 * 60_000)).toBe(105);
    expect(ephemeralLifetimeMinutes(undefined)).toBe(EPHEMERAL_HARNESS_LIFETIME_MINUTES);
    const daytona = fakeDaytona();
    await run({ daytona, task: { maxDuration: 30 * 60_000 } }).handle.done;
    expect(daytona.created[0]!.lifetimeMinutes).toBe(45);
  });

  it("deletes the VM when the run fails, when the session cannot start, and when the run is killed", async () => {
    // the turn fails
    const failed = fakeDaytona();
    const a = run({ daytona: failed, runtime: fakeRuntime({ turn: async () => { throw new Error("model exploded"); } }) });
    expect((await a.handle.done).exitCode).toBe(1);
    expect(failed.vms[0]!.destroyed).toBe(true);
    expect(a.handle.activity.runContext?.machine?.state).toBe("destroyed");

    // the session never starts
    const noSession = fakeDaytona();
    const b = run({ daytona: noSession, runtime: fakeRuntime({ failSession: "bootstrap failed" }) });
    expect((await b.handle.done).stderr).toContain("bootstrap failed");
    expect(noSession.vms[0]!.destroyed).toBe(true);

    // killed in the middle of a turn (a kill, or the task's timeout)
    const killed = fakeDaytona();
    let started!: () => void;
    const inTurn = new Promise<void>((r) => { started = r; });
    const c = run({
      daytona: killed,
      runtime: fakeRuntime({ turn: (_p, x) => new Promise((_res, rej) => { started(); x.abortSignal.addEventListener("abort", () => rej(new Error("aborted")), { once: true }); }) }),
    });
    await inTurn;
    c.handle.kill();
    expect(await c.handle.done).toMatchObject({ exitCode: 1, stderr: "Killed" });
    expect(killed.vms[0]!.destroyed).toBe(true);
  });

  it("a Daytona v0 VM (no processes, no ports) is refused, and deleted", async () => {
    const v0 = fakeDaytona({ v0: true });
    const r = run({ daytona: v0 });
    const result = await r.handle.done;
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/ephemeral Daytona machine runs on Daytona v0/);
    expect(v0.vms[0]!.destroyed).toBe(true);
  });

  it("a continuation gets a new machine and a new session (never a resume across machines)", async () => {
    const root = tmp("polpo-eph-cont-");
    const polpoDir = join(root, ".polpo");
    mkdirSync(polpoDir, { recursive: true });
    const store = new HarnessSessionStore(polpoDir, memoryVault());
    const first = fakeDaytona();
    await run({ daytona: first, polpoDir, store }).handle.done;
    // the conversation is resumable as far as the runtime goes: only the machine is gone
    await store.update(harnessSessionKey({ scope: "task", taskId: "t1" }), (cur) => ({ ...cur!, resumable: true }));

    const second = fakeDaytona();
    const sessions: any[] = [];
    const r = run({ daytona: second, polpoDir, store, runtime: fakeRuntime({ sessions }), ctx: { runId: "run_Def-2", continuation: { directionIds: [], message: "also the next zone" } } });
    expect((await r.handle.done).exitCode).toBe(0);
    expect(second.created).toHaveLength(1);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].resumeFrom).toBeUndefined();
    expect(r.transcript.some((e) => /a new session on a new machine \(the ephemeral machine eph-runabc1 of the previous run was deleted\)/.test(e.message ?? ""))).toBe(true);
    expect(second.vms[0]!.destroyed).toBe(true);
  });

  it("egressScope \"all\": the VM joins the tailnet first and the bridge's commands get the proxy (model hosts stay direct)", async () => {
    const ensure = vi.spyOn(tailnetEgress, "ensure").mockResolvedValue({ computerId: "eph-runabc1", tailnet: "up", proxyReachable: true, checkedAt: new Date().toISOString(), node: "polpo-sbx-eph" });
    const forget = vi.spyOn(tailnetEgress, "forget");
    const tailnet = { computerId: "eph-runabc1", hostname: "polpo-sbx-x-eph-runabc1", tags: ["tag:polpo-sandbox"], authKey: { owner: "ops", service: "tailscale" }, proxyHost: "100.101.55.7", proxyPort: 1080 };
    const daytona = fakeDaytona();
    const r = run({ daytona, ctx: { sandbox: ephemeralSandbox({ egress: "home", egressScope: "all" }), browserEgress: { name: "home", url: "socks5://100.101.55.7:1080", tailnet } } });
    expect((await r.handle.done).exitCode).toBe(0);
    expect(ensure).toHaveBeenCalledWith(expect.anything(), tailnet);
    const env = daytona.vms[0]!.spawns[0]!.env!;
    expect(env).toMatchObject({ HTTPS_PROXY: TAILNET_COMMAND_PROXY, HTTP_PROXY: TAILNET_COMMAND_PROXY, ALL_PROXY: TAILNET_COMMAND_PROXY, https_proxy: TAILNET_COMMAND_PROXY });
    expect(env.NO_PROXY).toContain("localhost");
    expect(forget).toHaveBeenCalledWith("eph-runabc1");
  });

  it("egressScope \"all\" with a proxy the VM cannot reach: the run fails saying so (never silently direct), and the VM is deleted", async () => {
    vi.spyOn(tailnetEgress, "ensure").mockResolvedValue({ computerId: "eph-runabc1", tailnet: "down", proxyReachable: false, checkedAt: new Date().toISOString(), error: "auth key expired" });
    const tailnet = { computerId: "eph-runabc1", hostname: "h", tags: [], authKey: { owner: "ops", service: "tailscale" }, proxyHost: "100.101.55.7", proxyPort: 1080 };
    const daytona = fakeDaytona();
    const r = run({ daytona, ctx: { sandbox: ephemeralSandbox({ egressScope: "all" }), browserEgress: { name: "home", url: "socks5://100.101.55.7:1080", tailnet } } });
    const result = await r.handle.done;
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/egress proxy "home".*not reachable.*auth key expired/);
    expect(daytona.vms[0]!.spawns).toHaveLength(0);
    expect(daytona.vms[0]!.destroyed).toBe(true);
  });
});

describe("egress environment for commands", () => {
  it("sends HTTP(S)/ALL_PROXY through the tailnet forwarder, with this machine and the given hosts direct", () => {
    const env = tailnetCommandProxyEnv(["relay.polpo.example", undefined, "bad host;rm"]);
    expect(env.ALL_PROXY).toBe("socks5h://127.0.0.1:1081");
    expect(env.no_proxy).toBe("localhost,127.0.0.1,::1,relay.polpo.example");
  });

  it("Polpo's own commands in the VM get it once the proxy answers, and fail (not run) when it does not", async () => {
    const calls: Array<Record<string, string> | undefined> = [];
    const ws = { exec: async (_c: string, o: any) => { calls.push(o.env); return { exitCode: 0, stdout: "", stderr: "", durationMs: 0 }; }, provider: "daytona" } as any;
    let up = false;
    const shell = new WorkspaceShell(ws, async () => { if (!up) throw new Error("proxy not reachable"); return { ALL_PROXY: "socks5h://127.0.0.1:1081" }; });
    expect(await shell.execute("curl https://example.com")).toMatchObject({ exitCode: 1, stderr: "proxy not reachable" });
    expect(calls).toHaveLength(0);
    up = true;
    await shell.execute("curl https://example.com", { env: { TOKEN: "x" } });
    expect(calls[0]).toEqual({ ALL_PROXY: "socks5h://127.0.0.1:1081", TOKEN: "x" });
  });
});

describe("resolution and checks", () => {
  const computers = { computers: [{ id: "nina", name: "Nina", kind: "daytona" as const }], defaultComputer: "nina", allowed: ["host", "nina"] };

  it("an agent on a harness without a computer may run on ephemeral Daytona v2 machines only", () => {
    const harnesses = { harnesses: settings.harnesses };
    expect(agentEngineProblem(agent, harnesses, { daytonaApi: "v2", ephemeral: "daytona" })).toBeNull();
    expect(agentEngineProblem(agent, harnesses, { daytonaApi: "v0", ephemeral: "daytona" })).toMatch(/needs Daytona v2/);
    expect(agentEngineProblem(agent, harnesses, { daytonaApi: "v2", ephemeral: "e2b" })).toMatch(/does not run on E2B/);
    expect(agentEngineProblem(agent, harnesses, { daytonaApi: "v2", ephemeral: false })).toMatch(/ephemeral Daytona v2 machines/);
    // saving an agent whose own sandbox is Daytona: its tasks run on ephemeral machines
    expect(agentEngineProblem({ ...agent, sandbox: { provider: "daytona" } }, harnesses, { daytonaApi: "v2" })).toBeNull();
  });

  it("the ephemeral sandbox the task asks for: provider, size, volumes, egress (task → mission → agent)", () => {
    const s = resolveSandbox({
      instance: { providers: { daytona: { api: "v2" } } },
      agent: { egress: "office" },
      mission: { egressScope: "all" },
      task: normalizeTaskSandbox({ computer: "ephemeral", provider: "daytona", volumes: [{ name: "research", access: "read-write" }], resources: { cpus: 2, memoryMb: 4096 }, egress: "home" }),
    }, { scope: "task", computers, available: new Set(["local", "daytona"]) });
    expect(s).toMatchObject({ provider: "daytona", resources: { cpus: 2, memoryMb: 4096 }, volumes: [{ name: "research", access: "read-write" }], egress: "home", egressScope: "all" });
    expect(s.computer).toBeUndefined();
    expect(isEphemeralRemoteSandbox(s)).toBe(true);
    expect(ephemeralRunSandbox(s)).toMatchObject({ isolation: "fresh", lifecycle: { onRelease: "destroy" } });
  });

  it("\"ephemeral\" without a provider (a playbook's computer parameter): a fresh machine of the agent's remote computer's provider", () => {
    const s = resolveSandbox({ task: { computer: "ephemeral" } }, { scope: "task", computers, available: new Set(["local", "daytona"]) });
    expect(s.provider).toBe("daytona");
    expect(isEphemeralRemoteSandbox(s)).toBe(true);
    // an agent working on this server: this server, as before
    expect(resolveSandbox({ task: { computer: "ephemeral" } }, { scope: "task", computers: { computers: [], allowed: ["host"] } }).provider).toBe("local");
    // the provider not configured here: not remote
    expect(resolveSandbox({ task: { computer: "ephemeral" } }, { scope: "task", computers, available: new Set(["local"]) }).provider).toBe("local");
  });

  it("the instance-only cap is dropped from a task's sandbox", () => {
    expect(normalizeTaskSandbox({ computer: "ephemeral", ephemeralMax: 2, egressScope: "nope" })).toEqual({ computer: "ephemeral" });
  });
});

describe("run context and compute cost", () => {
  const base: TaskRunContext = {
    runId: "r1", startedAt: "2026-11-30T10:00:00.000Z", status: "running", engine: "codex", egress: { mode: "direct" },
    computer: { id: "ephemeral", kind: "ephemeral", provider: "daytona", daytonaApi: "v2", state: "provisioning", cpus: 2, memoryMb: 4096 },
  };

  it("the machine's state and compute time reach the run's computer; an unreported end leaves no stale state", () => {
    const merged = mergeRunContext(base, { remoteId: "sbx_1", machine: { state: "destroyed", runningMs: 1_800_000 } });
    expect(merged.computer).toMatchObject({ remoteId: "sbx_1", state: "destroyed", runningMs: 1_800_000, cpus: 2 });
    expect(finishRunContext(base, { status: "completed", endedAt: "2026-11-30T10:30:00.000Z" }).computer.state).toBeUndefined();
    expect(finishRunContext(merged, { status: "completed", endedAt: "2026-11-30T10:30:00.000Z" }).computer.state).toBe("destroyed");
  });

  it("estimates ephemeral compute per provider from the runs' compute time and size", () => {
    const run = (runningMs: number, endedAt: string): any => ({ ...base, status: "completed", endedAt, computer: { ...base.computer, state: "destroyed", runningMs } });
    const tasks = [{ id: "t1", title: "census", runs: [run(3_600_000, "2026-11-30T11:00:00.000Z"), run(1_800_000, "2026-10-01T11:00:00.000Z")] }];
    const range = { from: Date.parse("2026-11-01T00:00:00.000Z"), to: Date.parse("2026-12-01T00:00:00.000Z") };
    const [row] = ephemeralComputeEstimates(tasks, range);
    // 2 vCPU × 0.0504 + 4 GiB × 0.0162 = 0.1656 $/h
    expect(row).toMatchObject({ id: "ephemeral-daytona", name: "Ephemeral · Daytona", kind: "daytona", hours: 1, ratePerHourUsd: 0.1656, usd: 0.1656, lifetimeHours: 1.5 });
    expect(ephemeralComputeEstimates(tasks, range, { computerHourlyUsd: { "ephemeral-daytona": 1 } })[0]).toMatchObject({ usd: 1, rateSource: "computer" });
  });
});

describe("leaked machines", () => {
  it("a VM whose run's process died is deleted by the reaper; an unknown labelled VM is deleted as an orphan", async () => {
    const polpoDir = tmp("polpo-eph-reaper-");
    const pool = new SandboxPool(poolFilePath(polpoDir));
    await pool.addLeased({ remoteId: "sbx_dead", provider: "daytona", key: "k", owner: "ricerca", runId: "run_dead", pid: 999_999_999 } as any);
    const removed: string[] = [];
    const deleted: string[] = [];
    const adapter = {
      provider: "daytona", fastSuspend: false, suspendById: async () => {}, create: async () => { throw new Error("no"); }, connect: async () => { throw new Error("no"); },
      list: async () => [
        { remoteId: "sbx_lost", state: "started", labels: { "polpo-instance": instanceLabel(polpoDir), "polpo-run": "run_lost", "polpo-ephemeral": "1" }, createdAt: "2026-11-30T09:00:00.000Z" },
        { remoteId: "sbx_young", state: "started", labels: { "polpo-instance": instanceLabel(polpoDir), "polpo-run": "run_new", "polpo-ephemeral": "1" }, createdAt: "2026-11-30T09:59:00.000Z" },
      ],
      remove: async (id: string) => { removed.push(id); },
    } as unknown as RemoteAdapter;
    const reaper = new SandboxReaper({
      polpoDir, settings: () => ({}), adapter: () => adapter, configured: () => ["daytona"], isAlive: (pid) => pid !== 999_999_999,
      now: () => Date.parse("2026-11-30T10:00:00.000Z"), onDeleted: (e) => deleted.push(`${e.remoteId}:${e.reason}`),
    });
    await reaper.tick(true);
    expect(deleted).toEqual(expect.arrayContaining(["sbx_dead:orphan", "sbx_lost:orphan"]));
    // a VM created moments ago may be between creation and bookkeeping: left alone
    expect(removed).not.toContain("sbx_young");
  });

  it("the harness janitor resets a stopped session of an ephemeral machine (nothing to resume)", async () => {
    const reason = await orphanReason({ key: "task:t1", agent: "ricerca", harness: "codex", computerId: "eph-runabc1", ephemeral: { provider: "daytona" }, scope: "task", taskId: "t1", state: "stopped", resumable: false, turns: 1, costUsd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, createdAt: "", updatedAt: "", live: false, liveHere: false } as any,
      { taskExists: async () => true });
    expect(reason).toMatch(/ephemeral daytona machine eph-runabc1 was deleted/);
  });
});

// ── the orchestrator side: egress and the instance's cap ─────────────────────

describe("spawning a task on an ephemeral machine", () => {
  const base = {
    sandbox: { providers: { daytona: { api: "v2" } } },
    egressProxies: { home: "socks5://100.101.55.7:1080" },
    tailscale: { authKey: { owner: "ops", service: "tailscale" } },
    harnesses: settings.harnesses,
  };
  const sandbox = { computer: "ephemeral", provider: "daytona", volumes: [{ name: "research", access: "read-write" }], resources: { cpus: 2, memoryMb: 4096 }, egress: "home", egressScope: "all" };

  function orchestrator(o: { settings?: Record<string, unknown>; active?: any[] } = {}) {
    const task: any = { id: "t1", title: "Census", description: "x", assignTo: agent.name, status: "pending", phase: "execution", dependsOn: [], sandbox };
    const runs = new Map<string, any>((o.active ?? []).map((r) => [r.id, r]));
    const spawned: any[] = [];
    const ctx = {
      emitter: new TypedEmitter(),
      polpoDir: "/tmp/polpo-test", agentWorkDir: "/tmp/polpo-test/work",
      config: { project: "p", settings: { ...base, ...o.settings } },
      hooks: { runBeforeSync: () => ({ cancelled: false }) },
      agentStore: { getAgent: async () => agent },
      memoryStore: { get: async () => "" },
      sandboxProviders: () => new Set(["local", "bwrap", "daytona"]),
      sandboxVolumes: async (_a: string, sel: any[]) => sel.map((s) => ({ ...volume, name: s.name })),
      spawner: { spawn: async (c: any) => { spawned.push(c); return { pid: 4242, configPath: "/tmp/c.json" }; }, isAlive: () => true, kill: () => {} },
      runStore: {
        upsertRun: async (r: any) => { runs.set(r.id, r); },
        getActiveRuns: async () => [...runs.values()].filter((r) => r.status === "running"),
        getTerminalRuns: async () => [],
        deleteRun: async (id: string) => { runs.delete(id); },
      },
      taskControlStore: { listDirections: async () => [] },
      registry: {
        transition: async (_id: string, to: string) => { task.status = to; },
        updateTask: async (_id: string, patch: any) => { Object.assign(task, patch); return task; },
        getTask: async () => task, getAllTasks: async () => [task], setState: async () => {},
      },
    } as never;
    return { runner: new TaskRunner(ctx), task, spawned };
  }

  it("the run gets the ephemeral machine with its volumes, size and the tailnet egress under a node of its own", async () => {
    const o = orchestrator();
    await o.runner.spawnForTask(o.task);
    expect(o.spawned).toHaveLength(1);
    const c = o.spawned[0];
    expect(c.sandbox).toMatchObject({ provider: "daytona", resources: { cpus: 2, memoryMb: 4096 }, egress: "home", egressScope: "all" });
    expect(c.sandbox.computer).toBeUndefined();
    expect(c.volumes).toEqual([expect.objectContaining({ name: "research", mountPath: "/volumes/research" })]);
    expect(c.browserEgress).toMatchObject({ name: "home", tailnet: { computerId: ephemeralMachineId(c.runId), proxyHost: "100.101.55.7", proxyPort: 1080 } });
    expect(o.task.runs[0]).toMatchObject({
      computer: { id: "ephemeral", kind: "ephemeral", provider: "daytona", daytonaApi: "v2", state: "provisioning", cpus: 2, memoryMb: 4096 },
      sandbox: { provider: "daytona", ephemeral: true },
      egress: { mode: "proxy", proxy: "home", tailscale: true, scope: "all" },
    });
  });

  it("counts against the agent, not a computer; settings.sandbox.ephemeralMax holds a task back while the cap is reached", async () => {
    const busy = { id: "r0", taskId: "t0", agentName: "other", status: "running", config: { sandbox: { provider: "daytona", network: { mode: "open" }, resources: {}, providerOptions: {}, denied: [] } } };
    const capped = orchestrator({ settings: { sandbox: { providers: { daytona: { api: "v2" } }, ephemeralMax: 1 } }, active: [busy] });
    await capped.runner.spawnForTask(capped.task);
    expect(capped.spawned).toHaveLength(0);
    expect(capped.task.status).toBe("pending");
    // a run on a declared computer does not count
    const onComputer = { ...busy, config: { sandbox: { ...busy.config.sandbox, computer: { id: "nina", kind: "daytona" } } } };
    const free = orchestrator({ settings: { sandbox: { providers: { daytona: { api: "v2" } }, ephemeralMax: 1 } }, active: [onComputer] });
    await free.runner.spawnForTask(free.task);
    expect(free.spawned).toHaveLength(1);
  });
});
