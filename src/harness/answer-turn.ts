/**
 * An agent on a harness (Claude Code, Codex, OpenCode) answering another agent: when someone asks it
 * something (ask_agent, message_agent, escalate: a chat turn with an agent chain), the answer is a
 * turn of ITS harness on ITS computer, with its model, credentials, tools, skills and identity, as
 * its task runs (adapters/harness-engine.ts in chat mode) — never Polpo's model speaking for it.
 *
 * - the conversation is the pair's agent-dm session: its harness session ("chat:<agent>:<session>")
 *   is resumed answer after answer, so the runtime remembers the earlier exchanges (a conversation
 *   it lost gets the chat so far as text);
 * - the agent's maxConcurrency counts its task runs and its answers: a busy agent's answer waits for
 *   a free slot, within the asker's time limit, and then fails saying so;
 * - its computer is woken like a task run's; its spend limit (engine maxBudgetUsd) and loop guard
 *   apply to the turn; the caller's time limit stops it;
 * - each answer's cost and tokens are logged on the harness session with who asked (the costs page
 *   puts them on the agent, dated at the turn);
 * - when the engine cannot answer (computer unavailable, credentials, budget), the asker gets the
 *   error: there is no fallback to Polpo's model.
 */
import { agentHarness, HARNESS_NAMES, type PolpoSettings, type VaultStore } from "@polpo-ai/core";
import type { EffectiveSandbox, ResolvedSandboxVolume } from "@polpo-ai/core/sandbox";
import type { AgentConfig, Task } from "../core/types.js";
import type { SpawnContext } from "../core/adapter.js";
import { spawnHarnessEngine, type HarnessEngineDeps } from "../adapters/harness-engine.js";
import { HarnessSessionStore, harnessSessionKey } from "./session-store.js";

export interface HarnessAnswerDeps {
  polpoDir: string;
  /** The agent's working directory (as its chats and tasks). */
  workDir: () => string;
  settings: () => PolpoSettings | undefined;
  vaultStore?: () => VaultStore | undefined;
  /** The agent's computer for chats (its default computer), as Polpo's engine resolves it. */
  chatSandbox?: (agent: AgentConfig) => Promise<{ sandbox: EffectiveSandbox; volumes: ResolvedSandboxVolume[] }>;
  chatOutputDir?: (agent: string) => string;
  /** The agent's task runs going on now: maxConcurrency counts them with its answers. */
  activeRuns?: (agent: string) => Promise<number>;
  /** How often a busy agent is checked for a free slot (ms, default 2000). */
  slotPollMs?: number;
  /** Tests: a fake runtime and machine, the usage sink, the session store. */
  engine?: HarnessEngineDeps;
}

export type HarnessAnswerEvent =
  | { type: "text"; text: string }
  | { type: "tool-call"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool-result"; id: string; name?: string; output: string; isError: boolean };

/** One answer's input (the completions route's CliChatRunner turn). */
export interface HarnessAnswerTurnInput {
  sessionId: string | null;
  prompt: string;
  /** The conversation so far as text (used when the runtime lost its own). */
  history?: string;
  signal: AbortSignal;
  /** What the agent writes and does while it answers (the conversation shows it live). */
  onEvent?: (e: HarnessAnswerEvent) => void | Promise<void>;
}

export interface HarnessAnswerTurnResult {
  text: string;
  model?: string;
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; totalTokens: number };
}

/** Model steps an answer may take when the agent sets no maxTurns (a task's default is 150). */
export const ANSWER_MAX_TURNS = 60;

export const ANSWER_NOTE = [
  "## Answering another agent",
  "This turn is a message from another agent (or Polpo): the first line says who wrote it and what they expect.",
  "Your last message is your answer: it goes back to them as it is, so make it complete and to the point.",
  "Use your tools when the answer needs them (look something up, check a file, open the browser).",
  "Do not start long work they did not ask for; for a handoff, do the work and then report what you did.",
].join("\n");

/** Answers going on now, by agent (this process). */
const answering = new Map<string, number>();

/** The agent's answers going on now in this process (tests, status). */
export function answersInFlight(agent: string): number {
  return answering.get(agent) ?? 0;
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) { resolve(); return; }
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal.removeEventListener("abort", done); resolve(); }
  signal.addEventListener("abort", done, { once: true });
});

/** A slot within the agent's maxConcurrency (its task runs and its answers), waiting while it is busy. */
async function takeSlot(agent: AgentConfig, deps: HarnessAnswerDeps, signal: AbortSignal): Promise<() => void> {
  const name = agent.name;
  const take = () => {
    answering.set(name, (answering.get(name) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (answering.get(name) ?? 1) - 1;
      if (left > 0) answering.set(name, left); else answering.delete(name);
    };
  };
  const max = typeof agent.maxConcurrency === "number" && agent.maxConcurrency > 0 ? agent.maxConcurrency : undefined;
  if (!max) return take();
  for (;;) {
    const runs = (await deps.activeRuns?.(name).catch(() => 0)) ?? 0;
    const busy = runs + (answering.get(name) ?? 0);
    if (busy < max) return take();
    if (signal.aborted) {
      throw new Error(`${name} is busy: all ${max} of its slots (maxConcurrency) are taken by ${runs} task run(s) and ${busy - runs} other answer(s), and none freed up in time. Ask again later.`);
    }
    await sleep(deps.slotPollMs ?? 2_000, signal);
  }
}

/**
 * A runner for the agent's answers to other agents, or undefined: the agent is not on a harness,
 * or the turn is not from another agent (no chain: a person's chat stays on Polpo's engine).
 */
export function harnessAnswerRunner(agent: AgentConfig, deps: HarnessAnswerDeps, context: { chain: string[] }) {
  const engine = agentHarness(agent);
  if (!engine || !context.chain.length) return undefined;
  const harnessName = HARNESS_NAMES[engine.harness];
  const caller = context.chain[context.chain.length - 1];
  return {
    harness: engine.harness as string,
    async turn(i: HarnessAnswerTurnInput): Promise<HarnessAnswerTurnResult> {
      const chatSessionId = i.sessionId ?? `answer-${Date.now().toString(36)}`;
      const store = deps.engine?.store ?? new HarnessSessionStore(deps.polpoDir, deps.vaultStore?.());
      const release = await takeSlot(agent, deps, i.signal);
      try {
        if (i.signal.aborted) throw new Error("Stopped: the time to answer ran out");
        // a conversation the runtime keeps is resumed; else the chat so far comes with the message
        const prior = store.get(harnessSessionKey({ scope: "chat", agent: agent.name, chatSessionId }));
        const resumes = !!prior?.sessionId && !!prior.resumable;
        const withHistory = i.history?.trim()
          ? `Our conversation so far (for context):\n\n${i.history}\n\n---\n\n${i.prompt}`
          : i.prompt;
        const prompt = resumes ? i.prompt : withHistory;
        const chat = deps.chatSandbox ? await deps.chatSandbox(agent).catch(() => undefined) : undefined;
        const ctx = {
          polpoDir: deps.polpoDir,
          ...(deps.vaultStore?.() ? { vaultStore: deps.vaultStore!() } : {}),
          ...(deps.chatOutputDir ? { outputDir: deps.chatOutputDir(agent.name) } : {}),
          ...(chat ? { sandbox: chat.sandbox, volumes: chat.volumes } : {}),
        } as SpawnContext;
        const now = new Date().toISOString();
        // the engine's task shape: what the tools see as "the task" (no task exists)
        const task = {
          id: `answer:${chatSessionId}`, title: `Answer to ${caller}`, description: i.prompt, assignTo: agent.name,
          dependsOn: [], status: "in_progress", expectations: [], metrics: [], retries: 0, maxRetries: 0, createdAt: now, updatedAt: now,
        } as Task;
        const handle = spawnHarnessEngine(agent, task, deps.workDir(), ctx, {
          settings: deps.settings,
          ...deps.engine,
          // if the conversation to resume is gone, the new one gets the chat so far
          chat: { chatSessionId, prompt, ...(resumes ? { freshPrompt: withHistory } : {}), note: ANSWER_NOTE, ...(caller ? { caller } : {}), maxTurns: agent.maxTurns ?? ANSWER_MAX_TURNS },
        });
        let lastText = "";
        handle.onTranscript = (e) => {
          if (e.type === "assistant" && typeof e.text === "string" && e.text !== lastText) {
            lastText = e.text;
            void i.onEvent?.({ type: "text", text: e.text });
          } else if (e.type === "tool_use" && typeof e.toolId === "string") {
            void i.onEvent?.({ type: "tool-call", id: e.toolId, name: String(e.tool ?? "tool"), input: (e.input ?? {}) as Record<string, unknown> });
          } else if (e.type === "tool_result" && typeof e.toolId === "string") {
            void i.onEvent?.({ type: "tool-result", id: e.toolId, ...(e.tool ? { name: String(e.tool) } : {}), output: String(e.content ?? ""), isError: e.isError === true });
          }
        };
        const stop = () => handle.kill();
        if (i.signal.aborted) stop(); else i.signal.addEventListener("abort", stop, { once: true });
        let r;
        try {
          r = await handle.done;
        } finally {
          i.signal.removeEventListener("abort", stop);
        }
        if (r.exitCode !== 0) {
          if (i.signal.aborted) throw new Error(`Stopped: the time to answer ran out while ${agent.name} was working on ${harnessName}`);
          throw new Error(`${agent.name} could not answer on ${harnessName}: ${r.stderr || "the turn failed"}`);
        }
        const tokens = handle.activity.totalTokens ?? 0;
        const model = handle.activity.runContext?.model;
        return {
          text: r.stdout,
          ...(model ? { model } : {}),
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: tokens },
        };
      } finally {
        release();
      }
    },
  };
}
