/**
 * The live model behind the Agents 3D views (Office, Activity map): what each agent is doing, on
 * which computer, which tools it used and what the scene should animate next. Pure functions over
 * the app's SSE events (agent:spawned / agent:activity / agent:finished / agent:message /
 * task:question / task:outcome / computer:changed) and the snapshots the page already has
 * (processes, computers, agents): no network, no three.js, unit-tested.
 */

/** Where a tool call happens or what it means, as the map draws it. */
export type ToolCategory = "pc" | "web" | "site" | "data" | "vault" | "out" | "team" | "skill" | "you";

export const CATEGORY_ORDER: ToolCategory[] = ["pc", "web", "site", "data", "vault", "out", "team", "skill", "you"];

export const CATEGORY_LABEL: Record<ToolCategory, string> = {
  pc: "Computer",
  web: "Internet",
  site: "Sites",
  data: "Data",
  vault: "Vault",
  out: "Deliveries",
  team: "Talking",
  skill: "Skills & memory",
  you: "Asks you",
};

/** The category of a tool call (lastTool of an agent:activity). */
export function toolCategory(tool: string | undefined): ToolCategory {
  const x = (tool ?? "").toLowerCase();
  if (!x) return "pc";
  if (x.includes("sitoinchat") || x.includes("site_") || x.startsWith("sites_")) return "site";
  if (/^(bash|read|write|edit|multiedit|filechange|taskstop|monitor|glob|grep|ls|exec|shell|apply_patch)$/.test(x)) return "pc";
  if (x.startsWith("browser_") || x.startsWith("http_") || x === "webfetch" || x === "websearch" || x === "web_search") return "web";
  if (x === "register_outcome" || x.startsWith("outcome")) return "out";
  if (x.startsWith("data_")) return "data";
  if (x.startsWith("vault_") || x === "run_with_vault") return "vault";
  if (/^(message_agent|ask_agent|task_result|decide|list_chats|room_post|room_wait)$/.test(x)) return "team";
  if (/^(request_computer_takeover|escalate|ask_user|ask_question)$/.test(x)) return "you";
  if (x === "skill" || x.startsWith("tools_") || x.startsWith("memory_") || x.startsWith("image_")) return "skill";
  return "pc";
}

/** A short sentence for a tool call ("opens a page", "asks you to take over the computer"). */
export function toolSentence(tool: string | undefined, file?: string): string {
  const x = (tool ?? "").toLowerCase();
  const f = file ? shortFile(file) : "";
  if (!x) return "is working";
  if (x === "bash" || x === "exec" || x === "shell") return "runs a command";
  if (x === "read") return f ? `reads ${f}` : "reads a file";
  if (x === "write") return f ? `writes ${f}` : "writes a file";
  if (x === "edit" || x === "multiedit" || x === "apply_patch" || x === "filechange") return f ? `edits ${f}` : "edits a file";
  if (x === "glob" || x === "grep" || x === "ls") return "looks through the files";
  if (x === "taskstop") return "stops a process";
  if (x === "browser_navigate") return "opens a page";
  if (x === "browser_click") return "clicks in the page";
  if (x === "browser_fill" || x === "browser_type") return "fills in a field";
  if (x === "browser_snapshot" || x === "browser_screenshot") return "takes a look at the page";
  if (x.startsWith("browser_")) return "works in the browser";
  if (x === "http_download") return "downloads a file";
  if (x.startsWith("http_") || x === "webfetch") return "reads a web address";
  if (x === "websearch" || x === "web_search") return "searches the web";
  if (x === "register_outcome") return "delivers a result";
  if (x === "data_list_sources") return "opens the data sources";
  if (x.startsWith("data_")) return "queries the data";
  if (x === "run_with_vault") return "runs with a vault key";
  if (x.startsWith("vault_")) return "takes a key from the vault";
  if (x === "message_agent" || x === "ask_agent") return "writes to a colleague";
  if (x === "task_result") return "reads the previous step's result";
  if (x === "decide") return "makes a decision";
  if (x === "list_chats") return "looks at the chats";
  if (x === "request_computer_takeover") return "asks you to take over the computer";
  if (x === "escalate") return "flags a blocker to you";
  if (x === "ask_user" || x === "ask_question") return "asks you a question";
  if (x === "skill") return "opens a skill";
  if (x.startsWith("memory_")) return "saves a fact to memory";
  if (x.startsWith("tools_")) return "looks for a tool";
  if (x === "image_generate") return "generates an image";
  if (x.startsWith("image_")) return "works on an image";
  if (x.includes("sitoinchat") || x.includes("site")) return "works on a site";
  return `uses ${tool}`;
}

function shortFile(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.at(-1) ?? path;
}

// ── State ──

export interface StepRow {
  id: string;
  cat: ToolCategory;
  tool: string;
  text: string;
  /** Same tool again in a row: one row, counted. */
  count: number;
  at: number;
}

export type RunOutcome = "ok" | "failed";

export interface RunView {
  taskId: string;
  agent: string;
  title: string;
  computerId?: string;
  startedAt: number;
  endedAt?: number;
  outcome?: RunOutcome;
  rows: StepRow[];
  mix: Partial<Record<ToolCategory, number>>;
  tokens: number;
  deliveries: number;
  lastTool?: string;
  asking: boolean;
}

/** What the scene should animate, in order. */
export type SceneCue =
  | { kind: "spawn"; agent: string; taskId: string; computerId?: string }
  | { kind: "step"; agent: string; taskId: string; cat: ToolCategory; tool: string; text: string; to?: string }
  | { kind: "talk"; from: string; to: string; text: string }
  | { kind: "ask"; agent: string; taskId: string }
  | { kind: "deliver"; agent: string; taskId: string; label: string }
  | { kind: "finish"; agent: string; taskId: string; outcome: RunOutcome; tokens: number }
  | { kind: "computer"; id: string };

export interface WorldState {
  runs: Map<string, RunView>;
  /** Finished runs, newest first (bounded). */
  recent: RunView[];
  /** Outcomes of the last runs (for the efficacy meter), newest last. */
  results: RunOutcome[];
  /** Tool calls seen, as timestamps (for the pace meter). */
  calls: number[];
  talks: number;
  deliveries: number;
  asks: number;
  streak: number;
  /** Handled event ids (never twice). */
  seen: Set<string>;
  cues: SceneCue[];
  rowSeq: number;
}

export function emptyWorld(): WorldState {
  return { runs: new Map(), recent: [], results: [], calls: [], talks: 0, deliveries: 0, asks: 0, streak: 0, seen: new Set(), cues: [], rowSeq: 0 };
}

export interface ProcessLike {
  agentName: string;
  taskId: string;
  startedAt: string;
  alive: boolean;
  activity?: { lastTool?: string; lastFile?: string; totalTokens?: number };
}

export interface EventLike {
  id: string;
  event: string;
  data: unknown;
  timestamp: string;
}

const MAX_RECENT = 12;
const MAX_ROWS = 30;
const MAX_CALLS = 600;

function newRun(agent: string, taskId: string, startedAt: number, title = ""): RunView {
  return { taskId, agent, title, startedAt, rows: [], mix: {}, tokens: 0, deliveries: 0, asking: false };
}

/** Runs already going when the view opens (GET /processes): they appear at once, mid-run. */
export function seedFromProcesses(state: WorldState, processes: readonly ProcessLike[], now: number): void {
  for (const p of processes) {
    if (!p.alive || state.runs.has(p.taskId)) continue;
    const started = Date.parse(p.startedAt);
    const run = newRun(p.agentName, p.taskId, Number.isFinite(started) ? started : now);
    run.tokens = p.activity?.totalTokens ?? 0;
    if (p.activity?.lastTool) addRow(state, run, p.activity.lastTool, p.activity.lastFile, now);
    state.runs.set(p.taskId, run);
    state.cues.push({ kind: "spawn", agent: p.agentName, taskId: p.taskId });
  }
  // runs the server no longer lists ended while we were not looking
  for (const [taskId, run] of state.runs) {
    if (!processes.some((p) => p.taskId === taskId && p.alive)) finishRun(state, run, "ok", now, false);
  }
}

function addRow(state: WorldState, run: RunView, tool: string, file: string | undefined, at: number): StepRow {
  const cat = toolCategory(tool);
  const text = toolSentence(tool, file);
  const last = run.rows[0];
  run.mix[cat] = (run.mix[cat] ?? 0) + 1;
  run.lastTool = tool;
  if (last && last.tool === tool && last.text === text && cat !== "out") {
    last.count += 1;
    last.at = at;
    return last;
  }
  const row: StepRow = { id: `s${++state.rowSeq}`, cat, tool, text, count: 1, at };
  run.rows.unshift(row);
  if (run.rows.length > MAX_ROWS) run.rows.pop();
  return row;
}

function finishRun(state: WorldState, run: RunView, outcome: RunOutcome, at: number, cue = true): void {
  state.runs.delete(run.taskId);
  run.endedAt = at;
  run.outcome = outcome;
  run.asking = false;
  state.recent.unshift(run);
  if (state.recent.length > MAX_RECENT) state.recent.pop();
  state.results.push(outcome);
  if (state.results.length > 40) state.results.shift();
  if (outcome === "failed") state.streak = 0;
  if (cue) state.cues.push({ kind: "finish", agent: run.agent, taskId: run.taskId, outcome, tokens: run.tokens });
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

/** Apply the new SSE events (any order of arrival; each id once). */
export function applyEvents(state: WorldState, events: readonly EventLike[], titles?: ReadonlyMap<string, string>): boolean {
  let changed = false;
  for (const ev of events) {
    if (state.seen.has(ev.id)) continue;
    state.seen.add(ev.id);
    if (state.seen.size > 4000) state.seen = new Set([...state.seen].slice(-2000));
    const at = Date.parse(ev.timestamp) || Date.now();
    const d = (ev.data ?? {}) as Record<string, unknown>;
    const taskId = str(d.taskId);
    const agent = str(d.agentName);
    switch (ev.event) {
      case "agent:spawned": {
        if (!taskId || !agent) break;
        const run = state.runs.get(taskId) ?? newRun(agent, taskId, at, str(d.taskTitle) ?? titles?.get(taskId) ?? "");
        run.title = str(d.taskTitle) ?? run.title;
        run.computerId = str(d.computerId) ?? run.computerId;
        state.runs.set(taskId, run);
        state.cues.push({ kind: "spawn", agent, taskId, computerId: run.computerId });
        changed = true;
        break;
      }
      case "agent:activity": {
        if (!taskId || !agent) break;
        let run = state.runs.get(taskId);
        if (!run) {
          run = newRun(agent, taskId, at, titles?.get(taskId) ?? "");
          state.runs.set(taskId, run);
          state.cues.push({ kind: "spawn", agent, taskId });
        }
        const tool = str(d.tool);
        if (!tool) break;
        const row = addRow(state, run, tool, str(d.file), at);
        state.calls.push(at);
        if (state.calls.length > MAX_CALLS) state.calls.splice(0, state.calls.length - MAX_CALLS);
        if (row.cat === "you") { run.asking = true; state.asks += 1; state.cues.push({ kind: "ask", agent, taskId }); }
        else run.asking = false;
        if (row.cat === "out") {
          run.deliveries += 1; state.deliveries += 1; state.streak += 1;
          state.cues.push({ kind: "deliver", agent, taskId, label: str(d.summary) ?? "a result" });
        } else {
          state.cues.push({ kind: "step", agent, taskId, cat: row.cat, tool, text: row.text });
        }
        changed = true;
        break;
      }
      case "task:outcome": {
        if (!taskId) break;
        const run = state.runs.get(taskId);
        const outcomes = Array.isArray(d.outcomes) ? d.outcomes as Array<{ label?: string }> : [];
        if (!run || outcomes.length === 0) break;
        for (const o of outcomes) {
          run.deliveries += 1; state.deliveries += 1; state.streak += 1;
          run.mix.out = (run.mix.out ?? 0) + 1;
          state.cues.push({ kind: "deliver", agent: run.agent, taskId, label: o.label ?? "a result" });
        }
        changed = true;
        break;
      }
      case "task:question": {
        if (!taskId) break;
        const run = state.runs.get(taskId);
        if (!run) break;
        run.asking = true; state.asks += 1;
        state.cues.push({ kind: "ask", agent: run.agent, taskId });
        changed = true;
        break;
      }
      case "agent:message": {
        const from = str(d.from), to = str(d.to);
        if (!from || !to || d.status !== "working") break;
        state.talks += 1;
        state.cues.push({ kind: "talk", from, to, text: str(d.message) ?? "" });
        changed = true;
        break;
      }
      case "agent:finished": {
        if (!taskId) break;
        const run = state.runs.get(taskId);
        if (!run) break;
        finishRun(state, run, d.exitCode === 0 ? "ok" : "failed", at);
        changed = true;
        break;
      }
      case "computer:changed": {
        const id = str(d.id);
        if (id) { state.cues.push({ kind: "computer", id }); changed = true; }
        break;
      }
    }
  }
  return changed;
}

/** Tokens of a run as the server reports them (processes' activity.totalTokens). */
export function syncTokens(state: WorldState, processes: readonly ProcessLike[]): void {
  for (const p of processes) {
    const run = state.runs.get(p.taskId);
    if (run && typeof p.activity?.totalTokens === "number") run.tokens = Math.max(run.tokens, p.activity.totalTokens);
  }
}

/** What the page renders: a copy of the model (the model itself is mutated in place). */
export interface WorldSnapshot {
  runs: RunView[];
  recent: RunView[];
  results: RunOutcome[];
  calls: number[];
  talks: number;
  deliveries: number;
  asks: number;
  streak: number;
}

const copyRun = (r: RunView): RunView => ({ ...r, rows: r.rows.map((x) => ({ ...x })), mix: { ...r.mix } });

export function snapshot(state: WorldState): WorldSnapshot {
  return {
    runs: [...state.runs.values()].sort((a, b) => b.startedAt - a.startedAt).map(copyRun),
    recent: state.recent.map(copyRun),
    results: [...state.results],
    calls: [...state.calls],
    talks: state.talks, deliveries: state.deliveries, asks: state.asks, streak: state.streak,
  };
}

// ── Meters ──

export interface Pace {
  /** 0…1: how busy the factory is (agents at work and tool calls per minute). */
  energy: number;
  /** 0…1: how the last runs ended (1 = all well). */
  efficacy: number;
  level: "calm" | "working" | "full" | "turbo";
  callsPerMinute: number;
}

export function pace(state: Pick<WorldState, "calls" | "results">, working: number, teamSize: number, now: number): Pace {
  const perMinute = state.calls.filter((t) => t > now - 60_000).length;
  const capacity = Math.max(4, teamSize);
  const energy = Math.min(1, (working / capacity) * 0.65 + Math.min(1, perMinute / 40) * 0.35);
  const last = state.results.slice(-12);
  const efficacy = last.length ? last.filter((o) => o === "ok").length / last.length : 1;
  const level = energy < 0.2 ? "calm" : energy < 0.45 ? "working" : energy < 0.7 ? "full" : "turbo";
  return { energy, efficacy, level, callsPerMinute: perMinute };
}

export const PACE_LABEL: Record<Pace["level"], string> = { calm: "Calm", working: "Working", full: "Full pace", turbo: "Turbo" };

/** Which computer an agent's run is on: the spawn's computerId, else the computer whose live runs name the agent, else its default. */
export function computerOfRun(
  run: Pick<RunView, "agent" | "computerId">,
  computers: ReadonlyArray<{ id: string; concurrency?: { agents: Array<{ name: string; running: number }> } }>,
  agentDefault?: string,
): string | undefined {
  if (run.computerId) return run.computerId;
  const busy = computers.find((c) => c.concurrency?.agents.some((a) => a.name === run.agent && a.running > 0));
  return busy?.id ?? agentDefault;
}

export function formatTokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(Math.round(n));
}
