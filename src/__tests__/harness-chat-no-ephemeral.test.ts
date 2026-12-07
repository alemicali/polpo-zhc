/**
 * Chats of agents on a harness never create ephemeral machines (those are for task runs only).
 * An agent whose sandbox provider is "daytona" with chats on remote machines and no computer used to
 * get a new Daytona VM for every answer to another agent: now its chats run on this server (when
 * settings.harnesses.allowHost allows it) or on its persistent computer (woken when the chat needs
 * it), and otherwise fail with a clear message — no machine is created. A fake Daytona provider
 * stands in for the service.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentEngineProblem, effectiveLifecycle, harnessChatSandbox, isEphemeralRemoteSandbox, type EffectiveSandbox, type ResolvedSandboxVolume } from "@polpo-ai/core";
import { spawnHarnessEngine, type HarnessEngineDeps } from "../adapters/harness-engine.js";
import { harnessAnswerRunner, type HarnessAnswerDeps } from "../harness/answer-turn.js";
import { HarnessSessionStore, harnessSessionKey } from "../harness/session-store.js";
import { liveHarnessSessions } from "../harness/live-sessions.js";
import { RemoteWorkspace } from "../sandbox/remote.js";
import type { CreateSpec, RemoteAdapter, RemoteDriver } from "../sandbox/remote-adapters.js";
import { configureRemoteProviders } from "../sandbox/remote-providers.js";
import { Orchestrator } from "../core/orchestrator.js";

const dirs: string[] = [];
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };

const harnesses = { enabled: ["codex"], codex: { auth: "api-key", credentialRef: { owner: "ops", service: "openai" } } };
const daytonaV2 = { providers: { daytona: { api: "v2" } } };
// no computer, harnesses not allowed on this server: the instance used to make it an ephemeral VM per answer
const noHost = { harnesses, sandbox: daytonaV2 } as any;
const withHost = { harnesses: { ...harnesses, allowHost: true }, sandbox: daytonaV2 } as any;
const ricerca = { name: "ricerca", role: "research", engine: { harness: "codex", model: "gpt-5.5" }, sandbox: { provider: "daytona", chatRemote: true } } as any;

function memoryVault() {
  const m = new Map<string, any>([["ops/openai", { type: "api_key", credentials: { apiKey: "sk-openai-secret" } }]]);
  return {
    get: async (o: string, s: string) => m.get(`${o}/${s}`),
    set: async (o: string, s: string, e: any) => { m.set(`${o}/${s}`, e); },
    remove: async (o: string, s: string) => m.delete(`${o}/${s}`),
    getAllForAgent: async () => ({}), list: async () => [], hasEntries: async () => false, patch: async () => [], renameAgent: async () => {}, removeAgent: async () => {},
  } as any;
}

/** The chat sandbox Polpo's engine resolved before this fix: Daytona, no computer (an ephemeral machine). */
const ephemeralChat = (over: Partial<EffectiveSandbox> = {}): EffectiveSandbox => ({
  provider: "daytona", network: { mode: "open" }, resources: {}, providerOptions: {}, denied: [],
  isolation: "reuse", lifecycle: effectiveLifecycle(undefined), ...over,
});

const remoteVolume: ResolvedSandboxVolume = {
  name: "research", kind: "bucket", strategy: "mounted", mountPath: "/volumes/research", access: "read-write", driver: "rclone",
  remote: { bucket: "polpo-research", credentials: { accessKeyId: "AKIA-volume", secretAccessKey: "volume-secret" } },
};

/** A fake Daytona v2 that records every VM it is asked to create. */
function fakeDaytona() {
  const created: CreateSpec[] = [];
  const adapter: RemoteAdapter = {
    provider: "daytona",
    fastSuspend: false,
    suspendById: async () => {},
    create: async (spec) => {
      created.push(spec);
      const driver: RemoteDriver = {
        remoteId: `sbx_${created.length}`,
        exec: async (command) => ({ exitCode: 0, stdout: command.startsWith("for p in") ? "4100" : "", stderr: "" }),
        readFile: async () => { throw new Error("no such file"); },
        writeFile: async () => {},
        suspend: async () => {}, resume: async () => {}, destroy: async () => {},
        spawn: async () => {
          let end!: () => void;
          const exited = new Promise<{ exitCode: number }>((r) => { end = () => r({ exitCode: 0 }); });
          return { id: "proc", stdout: new ReadableStream({ start(c) { c.close(); } }), stderr: new ReadableStream({ start(c) { c.close(); } }), wait: () => exited, kill: async () => end(), detach: () => {} };
        },
        portEndpoint: async (port: number) => ({ url: `wss://${port}-vm.proxy.daytona.test` }),
      };
      return driver;
    },
    connect: async () => { throw new Error("not pooled"); },
    list: async () => [],
    remove: async () => {},
  };
  const workspaces: EffectiveSandbox[] = [];
  const createWorkspace: NonNullable<HarnessEngineDeps["createWorkspace"]> = (sandbox, req) => {
    workspaces.push(sandbox);
    return new RemoteWorkspace("daytona", {
      root: req.root, writable: req.writable, readable: req.readable, volumes: req.volumes, sandbox, onEvent: req.onRemoteEvent, pool: req.pool,
      labels: req.labels, lifetimeMinutes: req.lifetimeMinutes, adapter,
    });
  };
  return { created, workspaces, createWorkspace };
}

function fakeRuntime(text = "here is what I found") {
  return {
    harness: "codex",
    createSession: async (x: any) => ({
      sessionId: x.sessionId ?? "hs-1", workDir: "/work", isResume: !!x.resumeFrom,
      turn: async () => ({ text, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15 } }),
      steer: async () => {}, detach: async () => ({ type: "resume-session", data: {} }),
      stop: async () => ({ type: "resume-session", data: {} }), destroy: async () => {},
    }),
  };
}

/** A machine that answers like a computer's (for runs whose machine opening is observed). */
function fakeMachine(id: string) {
  return {
    id, description: "", workDir: "/w",
    exec: async (c: string) => ({ exitCode: 0, stdout: c.startsWith("for p in") ? "4007" : "", stderr: "" }),
    readFile: async () => null, writeFile: async () => {}, stat: async () => null, list: async () => null, remove: async () => false,
    spawn: async () => { throw new Error("no"); }, portEndpoint: async () => ({ url: "ws://x" }), close: vi.fn(),
  };
}

let root: string;
let polpoDir: string;
let vault: any;
beforeEach(() => {
  root = tmp("polpo-chat-noeph-");
  polpoDir = join(root, ".polpo");
  mkdirSync(polpoDir, { recursive: true });
  vault = memoryVault();
  liveHarnessSessions.clear();
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  configureRemoteProviders(undefined, () => undefined);
  vi.restoreAllMocks();
});

function answers(settings: any, engine: HarnessEngineDeps, chatSandbox: HarnessAnswerDeps["chatSandbox"], agent = ricerca) {
  return harnessAnswerRunner(agent, {
    polpoDir, workDir: () => root, settings: () => settings, vaultStore: () => vault, chatSandbox,
    engine: { runtimeFactory: () => fakeRuntime() as any, recordUsage: async () => {}, sleep: async () => {}, unavailableWaitMs: 0, ...engine },
  }, { chain: ["ada"] })!;
}

const turn = (sessionId: string) => ({ sessionId, prompt: "[from ada] what did the census find?", signal: new AbortController().signal });

describe("chats of harness agents never create ephemeral machines", () => {
  it("answers to other agents create no Daytona VM, one per answer or otherwise, and fail with a clear message when there is nowhere to run", async () => {
    const daytona = fakeDaytona();
    const runner = answers(noHost, { createWorkspace: daytona.createWorkspace }, async () => ({ sandbox: ephemeralChat(), volumes: [remoteVolume] }));
    for (const id of ["dm-1", "dm-2", "dm-3"]) {
      await expect(runner.turn(turn(id))).rejects.toThrow(/chats never create ephemeral machines \(those are for tasks only\).*persistent Daytona v2 computer.*allowHost/);
    }
    // before: three answers, three VMs (each labelled polpo-ephemeral, deleted after the answer)
    expect(daytona.created).toHaveLength(0);
    // and never a remote workspace for the chat either
    expect(daytona.workspaces.every((s) => !isEphemeralRemoteSandbox(s))).toBe(true);
  });

  it("with harnesses allowed on this server, the answer runs here, in a local jail, without a VM", async () => {
    const daytona = fakeDaytona();
    const opened: any[] = [];
    const runner = answers(withHost, {
      createWorkspace: daytona.createWorkspace,
      openMachine: async (o) => { opened.push({ sandbox: o.ctx.sandbox, volumes: o.ctx.volumes, chat: o.chat }); return { machine: fakeMachine("srv") as any, computerId: "srv", hold: () => () => {} }; },
    }, async () => ({ sandbox: ephemeralChat(), volumes: [remoteVolume] }));
    const a = await runner.turn(turn("dm-1"));
    const b = await runner.turn(turn("dm-2"));
    expect(a.text).toBe("here is what I found");
    expect(b.text).toBe("here is what I found");
    expect(daytona.created).toHaveLength(0);
    expect(opened).toHaveLength(2);
    for (const o of opened) {
      expect(o.chat).toBe(true);
      expect(o.sandbox.provider).toBe("bwrap");
      expect(isEphemeralRemoteSandbox(o.sandbox)).toBe(false);
      // a volume resolved for a remote VM is not attached on this server
      expect(o.volumes).toEqual([]);
    }
  });

  it("on the agent's persistent computer, the chat keeps it (woken by its workspace) and is never marked ephemeral", async () => {
    const pc = { id: "ricerca-pc", kind: "daytona" } as any;
    const agent = { ...ricerca, defaultComputer: "ricerca-pc" };
    const settings = { ...noHost, computers: [pc] };
    const opened: any[] = [];
    const store = new HarnessSessionStore(polpoDir, vault);
    const runner = answers(settings, {
      store,
      openMachine: async (o) => { opened.push({ sandbox: o.ctx.sandbox, chat: o.chat }); return { machine: fakeMachine("ricerca-pc") as any, computerId: "ricerca-pc", hold: () => () => {} }; },
    }, async () => ({ sandbox: ephemeralChat({ computer: pc }), volumes: [] }), agent);
    await runner.turn(turn("dm-1"));
    expect(opened[0].sandbox).toMatchObject({ provider: "daytona", computer: { id: "ricerca-pc" } });
    const s = store.get(harnessSessionKey({ scope: "chat", agent: "ricerca", chatSessionId: "dm-1" }))!;
    expect(s.computerId).toBe("ricerca-pc");
    expect(s.ephemeral).toBeUndefined();
  });

  it("a harness chat turn given an ephemeral sandbox directly is still refused, without a VM", async () => {
    const daytona = fakeDaytona();
    const handle = spawnHarnessEngine(ricerca, { id: "answer:dm-9", title: "Answer", description: "?", expectations: [], status: "in_progress" } as any, root,
      { polpoDir, vaultStore: vault, sandbox: ephemeralChat(), volumes: [remoteVolume] } as any, {
        settings: () => noHost, createWorkspace: daytona.createWorkspace, runtimeFactory: () => fakeRuntime() as any,
        recordUsage: async () => {}, sleep: async () => {}, unavailableWaitMs: 0,
        chat: { chatSessionId: "dm-9", prompt: "hello" },
      });
    const r = await handle.done;
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/chats never create ephemeral machines/);
    expect(daytona.created).toHaveLength(0);
  });

  it("a task of the same agent still gets its ephemeral machine", () => {
    expect(agentEngineProblem(ricerca, noHost, { daytonaApi: "v2", ephemeral: "daytona" })).toBeNull();
    expect(agentEngineProblem(ricerca, noHost, { daytonaApi: "v2", ephemeral: "daytona", scope: "chat" })).toMatch(/chats never create ephemeral machines/);
    expect(agentEngineProblem(ricerca, withHost, { daytonaApi: "v2", scope: "chat" })).toBeNull();
    expect(agentEngineProblem({ ...ricerca, defaultComputer: "ricerca-pc" }, { ...noHost, computers: [{ id: "ricerca-pc", kind: "daytona" }] }, { daytonaApi: "v2", scope: "chat" })).toBeNull();
  });
});

describe("the chat sandbox Polpo resolves for a harness agent", () => {
  const chatSandboxOf = (agent: any, settings: any) => Orchestrator.prototype.chatSandbox.call({ config: { settings }, storageMountProvider: undefined, emit: () => {} } as any, agent);

  it("is never an ephemeral machine: a remote provider without a computer becomes a jail on this server", async () => {
    configureRemoteProviders(undefined, () => ({ daytona: { credential: { owner: "ops", service: "daytona" }, api: "v2" } }));
    const { sandbox } = await chatSandboxOf(ricerca, withHost);
    expect(sandbox.provider).toBe("bwrap");
    expect(harnessChatSandbox(ephemeralChat({ egress: "home" })).egress).toBeUndefined();
    // an agent on Polpo's engine keeps its remote chats (Cowork) as before
    const { sandbox: cowork } = await chatSandboxOf({ name: "ada", role: "writer", sandbox: { provider: "daytona", chatRemote: true } }, withHost);
    expect(cowork.provider).toBe("daytona");
  });

  it("keeps the agent's persistent computer", async () => {
    configureRemoteProviders(undefined, () => ({ daytona: { credential: { owner: "ops", service: "daytona" }, api: "v2" } }));
    const settings = { ...withHost, computers: [{ id: "ricerca-pc", kind: "daytona" }] };
    const { sandbox } = await chatSandboxOf({ ...ricerca, defaultComputer: "ricerca-pc" }, settings);
    expect(sandbox.provider).toBe("daytona");
    expect(sandbox.computer?.id).toBe("ricerca-pc");
  });
});

describe("a chat whose saved conversation is gone from its machine", () => {
  it("starts a new conversation with the chat so far instead of failing («no rollout found»)", async () => {
    const prompts: { resumed: boolean; prompt: string }[] = [];
    let lost = false;
    const runtime = {
      harness: "codex",
      createSession: async (x: any) => {
        const resumed = !!x.resumeFrom || !!x.sessionId;
        return {
          sessionId: x.sessionId ?? `hs-${prompts.length + 1}`, workDir: "/work", isResume: !!x.resumeFrom,
          turn: async (prompt: string) => {
            prompts.push({ resumed, prompt });
            if (resumed && lost) throw new Error("Codex app-server thread/resume failed: no rollout found for thread id 019a");
            return { text: "fatto", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15 } };
          },
          steer: async () => {}, detach: async () => ({ type: "resume-session", data: {} }),
          stop: async () => ({ type: "resume-session", data: {} }), destroy: async () => {},
        };
      },
    };
    const runner = answers(withHost, {
      runtimeFactory: () => runtime as any,
      openMachine: async () => ({ machine: fakeMachine("srv") as any, computerId: "srv", hold: () => () => {} }),
    }, async () => ({ sandbox: ephemeralChat(), volumes: [] }));
    const first = await runner.turn({ ...turn("dm-lost"), prompt: "[from ada] first question" });
    expect(first.text).toBe("fatto");
    const saved = new HarnessSessionStore(polpoDir).get(harnessSessionKey({ scope: "chat", agent: "ricerca", chatSessionId: "dm-lost" }));
    expect(saved?.sessionId && saved.resumable).toBeTruthy();
    lost = true;
    const second = await runner.turn({ ...turn("dm-lost"), prompt: "[from ada] second question", history: "ada: first question\nricerca: fatto" } as any);
    expect(second.text).toBe("fatto");
    const last = prompts.at(-1)!;
    expect(last.resumed).toBe(false);
    expect(last.prompt).toContain("Our conversation so far");
    expect(last.prompt).toContain("second question");
    expect(prompts.at(-2)!.resumed).toBe(true);
  });
});
