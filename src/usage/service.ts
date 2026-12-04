/**
 * Subscription usage per account (core: subscription-usage.ts): reading it where the account's
 * sign-in lives, keeping it, the rules that act on it, and the gate before a task's run.
 *
 * When it is read (never a loop over idle accounts):
 * - on demand (REST, MCP, chat tools, the dashboard's refresh);
 * - before a task's run on the account, when what is known is older than STALE_MS;
 * - every BUSY_REFRESH_MS, only for accounts with running or queued tasks;
 * - at a paused task's automatic resume (its usage check);
 * - and for free whenever a run reports it (Claude's rate_limit_event, Codex's rateLimits/updated).
 */
import {
  HOST_COMPUTER_ID, agentCliEngine, cliUsageAccount, evaluateUsageRules, gatewayUsageAccount, mergeUsage, parseCliSettings,
  parseSubscriptionUsageSettings, parseUsageAccountKey, parseUsageRules, reachedUsageRules, resolveCliAccount, resolveRunEngine,
  usageAtOrOver, usageHighest, usageResetAt, usageRulesFor, usageWindowLabel,
  type AgentConfig, type CliAccount, type CliSettings, type EngineCatalog, type ModelGateway, type PolpoSettings, type SubscriptionGateDecision,
  type SubscriptionUsage, type SubscriptionUsageSettings, type Task, type TaskPause, type UsageAccountKey, type UsageRule, type UsageWindow,
} from "@polpo-ai/core";
import { codexChatgptHome, hostHarnessHome } from "../harness/codex-chatgpt.js";
import { FileSubscriptionUsageStore } from "./store.js";
import { CLAUDE_USAGE_COMMAND, HARNESS_CODEX_JS, codexRateLimitsCommand, readClaudeUsage, readCodexUsage, type CommandResult, type UsageCommandRunner } from "./readers.js";

/** Older than this, a run's gate reads the account again first. */
export const STALE_MS = 10 * 60_000;
/** Accounts with running or queued tasks are read again this often. */
export const BUSY_REFRESH_MS = 15 * 60_000;
/** A gate waits at most this long for a read (then it decides on what is known). */
const GATE_READ_TIMEOUT_MS = 25_000;

export interface UsageAccountInfo {
  account: UsageAccountKey;
  kind: "cli" | "gateway";
  id: string;
  label: string;
  cli: "claude" | "codex";
  /** CLI accounts: their computer ("host" or a computer id). */
  computer?: string;
  owner?: string;
  usage?: SubscriptionUsage;
  /** The window with the highest used percent. */
  highest?: UsageWindow;
  rules: UsageRule[];
  /** No rules of its own: the defaults (notify at 85% and 100%). */
  defaultRules: boolean;
  /** Agents that run on it now (their resolved engine). */
  agents: string[];
  /** Engine profiles whose gateway is this account. */
  profiles: string[];
}

export interface SubscriptionUsageDeps {
  polpoDir: () => string;
  settings: () => PolpoSettings | undefined;
  agents: () => Promise<AgentConfig[]>;
  tasks: () => Promise<Task[]>;
  catalog: (agent?: AgentConfig) => Promise<EngineCatalog>;
  /** A command on this server, with this environment. */
  hostRun?: (command: string, env: Record<string, string>, timeoutMs: number) => Promise<CommandResult>;
  /** A command on a remote computer if it is running (undefined: not running; it is not woken up). */
  onComputer: (computerId: string, command: string, timeoutMs: number) => Promise<CommandResult | undefined>;
  /** The environment of a CLI account's commands on this server (its config directory). */
  hostEnv: (account: CliAccount) => Record<string, string>;
  /** The shell prefix that points the CLI at an account on a remote computer. */
  remotePrefix: (account: CliAccount) => string;
  /** Write settings.subscriptionUsage (undefined: remove it) and reload. */
  saveSettings: (value: SubscriptionUsageSettings | undefined) => Promise<void>;
  emit: (event: "usage:updated" | "usage:threshold", payload: Record<string, unknown>) => void;
  /** Pause a running task (pause-running rules). */
  pauseTask: (taskId: string, opts: { reason: string; by: string; usage: TaskPause["usage"]; autoResume?: TaskPause["autoResume"] }) => Promise<unknown>;
  /** After Codex's app server ran with an agent's ChatGPT sign-in: keep a refreshed login (write it back to the vault). */
  afterCodexRead?: (o: { agent: string; computer: string; gateway: ModelGateway }) => Promise<void>;
  log?: (level: "info" | "warn", message: string) => void;
  now?: () => number;
}

export class UsageAccountError extends Error {
  constructor(message: string, readonly code: "NOT_FOUND" | "UNAVAILABLE" | "VALIDATION_ERROR" = "NOT_FOUND") { super(message); this.name = "UsageAccountError"; }
}

const OPEN_STATUSES = new Set(["pending", "assigned", "in_progress", "review", "awaiting_approval"]);

export class SubscriptionUsageService {
  readonly store: FileSubscriptionUsageStore;
  private inflight = new Map<UsageAccountKey, Promise<SubscriptionUsage>>();
  private agentMap: { at: number; map: Map<string, UsageAccountKey> } | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: SubscriptionUsageDeps) {
    this.store = new FileSubscriptionUsageStore(deps.polpoDir);
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  // ── Accounts ────────────────────────────────────────────────────────

  private cliSettings(): CliSettings {
    const raw = (this.deps.settings()?.harnesses as { cli?: unknown } | undefined)?.cli;
    try { return raw ? parseCliSettings(raw) : { accounts: [] }; } catch { return { accounts: [] }; }
  }

  usageSettings(): SubscriptionUsageSettings {
    try { return parseSubscriptionUsageSettings(this.deps.settings()?.subscriptionUsage); } catch { return {}; }
  }

  private async subscriptionGateways(): Promise<ModelGateway[]> {
    const catalog = await this.deps.catalog().catch(() => undefined);
    return (catalog?.gateways ?? []).filter((g) => g.kind === "chatgpt-subscription");
  }

  /** The account a run of this (materialized) agent through this gateway uses, if it is a subscription. */
  accountOf(agent: AgentConfig, gateway?: ModelGateway): UsageAccountKey | undefined {
    const engine = agentCliEngine(agent);
    if (engine) {
      if (engine.account) return cliUsageAccount(engine.account);
      const computer = agent.defaultComputer && agent.defaultComputer !== HOST_COMPUTER_ID ? agent.defaultComputer : HOST_COMPUTER_ID;
      const r = resolveCliAccount(engine, computer, this.cliSettings());
      return "account" in r ? cliUsageAccount(r.account.id) : undefined;
    }
    if (gateway?.kind === "chatgpt-subscription") return gatewayUsageAccount(gateway.id);
    if (gateway?.kind === "cli-plan" && gateway.cli?.accounts?.length === 1) return cliUsageAccount(gateway.cli.accounts[0]!);
    return undefined;
  }

  /** Every agent's account (its resolved engine), briefly cached. */
  private async agentAccounts(): Promise<Map<string, UsageAccountKey>> {
    if (this.agentMap && this.now() - this.agentMap.at < 60_000) return this.agentMap.map;
    const map = new Map<string, UsageAccountKey>();
    for (const agent of await this.deps.agents().catch(() => [] as AgentConfig[])) {
      try {
        const catalog = await this.deps.catalog(agent);
        const r = resolveRunEngine({ catalog, agent });
        const gateway = r.resolved.gateway ? catalog.gateways.find((g) => g.id === r.resolved.gateway) : undefined;
        const key = this.accountOf(r.profileDriven && !r.problem ? r.agent : agent, gateway);
        if (key) map.set(agent.name, key);
      } catch { /* an agent whose engine does not resolve has no account */ }
    }
    this.agentMap = { at: this.now(), map };
    return map;
  }

  async list(): Promise<UsageAccountInfo[]> {
    const settings = this.usageSettings();
    const agentAccounts = await this.agentAccounts();
    const catalog = await this.deps.catalog().catch(() => undefined);
    const byAccount = (key: string) => [...agentAccounts.entries()].filter(([, k]) => k === key).map(([a]) => a).sort();
    const profilesOf = (key: string) => (catalog?.profiles ?? []).filter((p) => {
      const g = p.gateway ? catalog!.gateways.find((x) => x.id === p.gateway) : undefined;
      if (!g) return false;
      if (g.kind === "chatgpt-subscription") return gatewayUsageAccount(g.id) === key;
      if (g.kind === "cli-plan") return (g.cli?.accounts ?? []).some((id) => cliUsageAccount(id) === key);
      return false;
    }).map((p) => p.id);
    const out: UsageAccountInfo[] = [];
    const info = (o: Omit<UsageAccountInfo, "usage" | "highest" | "rules" | "defaultRules" | "agents" | "profiles">): UsageAccountInfo => {
      const usage = this.store.get(o.account);
      const r = usageRulesFor(settings, o.account);
      const highest = usageHighest(usage);
      return { ...o, ...(usage ? { usage } : {}), ...(highest ? { highest } : {}), rules: [...r.rules], defaultRules: r.defaults, agents: byAccount(o.account), profiles: profilesOf(o.account) };
    };
    for (const a of this.cliSettings().accounts) {
      out.push(info({ account: cliUsageAccount(a.id), kind: "cli", id: a.id, label: a.label ?? a.id, cli: a.cli, computer: a.computer, owner: a.owner }));
    }
    for (const g of await this.subscriptionGateways()) {
      out.push(info({ account: gatewayUsageAccount(g.id), kind: "gateway", id: g.id, label: g.label ?? g.id, cli: "codex" }));
    }
    return out;
  }

  async get(key: UsageAccountKey): Promise<UsageAccountInfo> {
    const a = (await this.list()).find((x) => x.account === key);
    if (!a) throw new UsageAccountError(`There is no subscription account "${key}" (CLI accounts: "cli:<id>", ChatGPT plans: "gateway:<id>")`);
    return a;
  }

  // ── Reading ─────────────────────────────────────────────────────────

  /** Read an account's usage now (one read at a time per account). Throws when it cannot be read; the error is kept on the account. */
  async refresh(key: UsageAccountKey): Promise<SubscriptionUsage> {
    const running = this.inflight.get(key);
    if (running) return running;
    const p = this.readNow(key).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async readNow(key: UsageAccountKey): Promise<SubscriptionUsage> {
    const parsed = parseUsageAccountKey(key);
    if (!parsed) throw new UsageAccountError(`"${key}" is not an account ("cli:<id>" or "gateway:<id>")`, "VALIDATION_ERROR");
    let usage: SubscriptionUsage;
    try {
      usage = parsed.kind === "cli" ? await this.readCli(key, parsed.id) : await this.readGateway(key, parsed.id);
    } catch (err) {
      const message = (err as Error).message;
      if (err instanceof UsageAccountError && err.code !== "UNAVAILABLE") throw err;
      this.store.update((s) => {
        const prev = s.accounts[key];
        s.accounts[key] = prev ? { ...prev, error: message } : { account: key, windows: [], status: "allowed", readAt: new Date(this.now()).toISOString(), source: "read", error: message };
      });
      throw new UsageAccountError(message, "UNAVAILABLE");
    }
    return this.accept(usage);
  }

  private async readCli(key: UsageAccountKey, id: string): Promise<SubscriptionUsage> {
    const account = this.cliSettings().accounts.find((a) => a.id === id);
    if (!account) throw new UsageAccountError(`There is no CLI account "${id}"`);
    let run: UsageCommandRunner;
    let prefix = "";
    if (account.computer === HOST_COMPUTER_ID) {
      if (!this.deps.hostRun) throw new UsageAccountError("Commands on this server are not available", "UNAVAILABLE");
      const env = this.deps.hostEnv(account);
      run = (command, o) => this.deps.hostRun!(command, env, o.timeoutMs);
    } else {
      prefix = this.deps.remotePrefix(account);
      run = async (command, o) => {
        const r = await this.deps.onComputer(account.computer, command, o.timeoutMs);
        if (!r) throw new UsageAccountError(`Computer "${account.computer}" is not running: its usage is read when it runs (the last one known is kept)`, "UNAVAILABLE");
        return r;
      };
    }
    if (account.cli === "claude") return readClaudeUsage(run, key, `${prefix}${CLAUDE_USAGE_COMMAND}`);
    return readCodexUsage(run, key, `${prefix}${codexRateLimitsCommand(undefined)}`);
  }

  /** A ChatGPT plan: read with an agent's Codex sign-in, on a computer where it already lives (its latest runs through the gateway). */
  private async readGateway(key: UsageAccountKey, id: string): Promise<SubscriptionUsage> {
    const gateway = (await this.subscriptionGateways()).find((g) => g.id === id);
    if (!gateway) throw new UsageAccountError(`There is no ChatGPT subscription gateway "${id}"`);
    const candidates: Array<{ agent: string; computer: string }> = [];
    const add = (agent: string | undefined, computer: string | undefined) => {
      if (!agent || !computer || computer === "ephemeral" || computer === "external") return;
      if (!candidates.some((c) => c.agent === agent && c.computer === computer)) candidates.push({ agent, computer });
    };
    const runs = (await this.deps.tasks().catch(() => [] as Task[]))
      .flatMap((t) => (t.runs ?? []).map((r) => ({ r, agent: r.agent ?? t.assignTo })))
      .filter((x) => x.r.gateway?.id === id)
      .sort((a, b) => (b.r.startedAt ?? "").localeCompare(a.r.startedAt ?? ""));
    for (const x of runs.slice(0, 40)) add(x.agent, x.r.computer?.id);
    const agents = await this.deps.agents().catch(() => [] as AgentConfig[]);
    const mapped = await this.agentAccounts();
    for (const a of agents) if (mapped.get(a.name) === key) add(a.name, a.defaultComputer ?? HOST_COMPUTER_ID);
    if (!candidates.length) throw new UsageAccountError(`No agent has run on "${id}" yet: its usage is read with an agent's Codex sign-in, on its computer`, "UNAVAILABLE");
    const tried: string[] = [];
    for (const c of candidates.slice(0, 6)) {
      try {
        let r: CommandResult | undefined;
        if (c.computer === HOST_COMPUTER_ID) {
          if (!this.deps.hostRun) continue;
          const home = codexChatgptHome(hostHarnessHome(this.deps.polpoDir(), c.agent), c.agent);
          r = await this.deps.hostRun(codexRateLimitsCommand(home), {}, 60_000);
        } else {
          r = await this.deps.onComputer(c.computer, codexRateLimitsCommand(codexChatgptHome("$HOME", c.agent), [HARNESS_CODEX_JS]), 60_000);
        }
        if (!r) { tried.push(`${c.computer} (not running)`); continue; }
        const result = r;
        const usage = await readCodexUsage(async () => result, key, "");
        await this.deps.afterCodexRead?.({ agent: c.agent, computer: c.computer, gateway }).catch((err) => this.deps.log?.("warn", `[usage] ${key}: keeping the Codex sign-in after the read failed: ${(err as Error).message}`));
        return usage;
      } catch (err) {
        tried.push(`${c.computer}: ${(err as Error).message}`);
      }
    }
    throw new UsageAccountError(`Could not read "${id}" (${tried.join("; ") || "no computer"}): the last usage known is kept`, "UNAVAILABLE");
  }

  /** A run reported the account's usage (free): merged with what is known. */
  report(key: UsageAccountKey, usage: SubscriptionUsage): SubscriptionUsage {
    return this.accept(usage, key);
  }

  private accept(next: SubscriptionUsage, key: UsageAccountKey = next.account): SubscriptionUsage {
    let merged!: SubscriptionUsage;
    this.store.update((s) => {
      merged = mergeUsage(s.accounts[key], { ...next, account: key });
      if (next.source === "read" && !next.error) delete merged.error;
      s.accounts[key] = merged;
    });
    const highest = usageHighest(merged);
    this.deps.emit("usage:updated", {
      account: key, status: merged.status, usedPercent: highest?.usedPercent ?? 0, source: merged.source,
      ...(highest ? { window: highest.id, ...(highest.resetsAt ? { resetsAt: highest.resetsAt } : {}) } : {}),
      ...(merged.error ? { error: merged.error } : {}),
    });
    void this.fireRules(key, merged).catch((err) => this.deps.log?.("warn", `[usage] ${key}: rules not applied: ${(err as Error).message}`));
    return merged;
  }

  // ── Rules ───────────────────────────────────────────────────────────

  async setRules(key: UsageAccountKey, rules: unknown): Promise<UsageAccountInfo> {
    if (!parseUsageAccountKey(key)) throw new UsageAccountError(`"${key}" is not an account ("cli:<id>" or "gateway:<id>")`, "VALIDATION_ERROR");
    await this.get(key);
    let parsed: UsageRule[];
    try { parsed = rules === null ? [] : parseUsageRules(rules); } catch (err) { throw new UsageAccountError((err as Error).message, "VALIDATION_ERROR"); }
    for (const r of parsed) {
      if (r.action !== "switch-profile") continue;
      const catalog = await this.deps.catalog().catch(() => undefined);
      if (catalog && !catalog.profiles.some((p) => p.id === r.profileId)) throw new UsageAccountError(`Unknown engine profile "${r.profileId}"`, "VALIDATION_ERROR");
    }
    const current = this.usageSettings();
    const accounts = { ...(current.accounts ?? {}) };
    if (parsed.length) accounts[key] = { rules: parsed }; else delete accounts[key];
    await this.deps.saveSettings(Object.keys(accounts).length ? { accounts } : undefined);
    const usage = this.store.get(key);
    if (usage) await this.fireRules(key, usage);
    return this.get(key);
  }

  /** Each reached rule fires once per window cycle: usage:threshold, and pause-running pauses the account's running tasks. */
  private async fireRules(key: UsageAccountKey, usage: SubscriptionUsage): Promise<void> {
    const { rules, defaults } = usageRulesFor(this.usageSettings(), key);
    const reached = reachedUsageRules(usage, rules);
    if (!reached.length) return;
    const today = new Date(this.now()).toISOString().slice(0, 10);
    const label = (await this.list().catch(() => [])).find((a) => a.account === key)?.label;
    const fresh = reached.filter((d) => {
      const cycle = d.window.resetsAt ?? today;
      return this.store.read().fired[key]?.[d.ruleKey] !== cycle;
    });
    if (!fresh.length) return;
    this.store.update((s) => {
      const f = (s.fired[key] ??= {});
      for (const d of fresh) f[d.ruleKey] = d.window.resetsAt ?? today;
    });
    for (const d of fresh) {
      this.deps.emit("usage:threshold", {
        account: key, ...(label ? { label } : {}), window: d.window.id, windowLabel: d.window.label || usageWindowLabel(d.window.id),
        usedPercent: d.window.usedPercent, threshold: d.rule.threshold, action: d.rule.action, defaults,
        ...(d.rule.profileId ? { profileId: d.rule.profileId } : {}), ...(d.window.resetsAt ? { resetsAt: d.window.resetsAt } : {}),
      });
      if (d.rule.action === "pause-running") await this.pauseRunning(key, d.rule, d.window, label);
    }
  }

  private async pauseRunning(key: UsageAccountKey, rule: UsageRule, w: UsageWindow, label?: string): Promise<void> {
    const accounts = await this.agentAccounts();
    const tasks = (await this.deps.tasks().catch(() => [] as Task[])).filter((t) => (t.status === "in_progress" || t.status === "assigned") && accounts.get(t.assignTo) === key);
    for (const t of tasks) {
      const reason = pauseReason(label ?? key, w, rule, true);
      await this.deps.pauseTask(t.id, {
        reason, by: "Polpo",
        usage: { account: key, window: w.id, usedPercent: w.usedPercent, threshold: rule.threshold, ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}) },
        ...(rule.autoResume ? { autoResume: { at: futureOr(w.resetsAt, this.now()), check: { kind: "usage" as const, account: key, window: rule.window === "any" ? w.id : rule.window, threshold: rule.threshold }, setBy: "rule" } } : {}),
      }).catch((err) => this.deps.log?.("warn", `[usage] task ${t.id} not paused: ${(err as Error).message}`));
    }
  }

  // ── The gate before a run ───────────────────────────────────────────

  async gate(o: { task: Task; agent: AgentConfig; gateway?: ModelGateway }): Promise<SubscriptionGateDecision> {
    const key = this.accountOf(o.agent, o.gateway);
    if (!key) return { action: "run" };
    const { rules } = usageRulesFor(this.usageSettings(), key);
    // only rules that act need a fresh read (notify / continue never stop a run)
    const acts = rules.some((r) => r.action === "pause-new" || r.action === "pause-running" || r.action === "switch-profile");
    let usage = this.store.get(key);
    if (acts && (!usage || this.now() - Date.parse(usage.readAt) > STALE_MS)) {
      usage = await withTimeout(this.refresh(key), GATE_READ_TIMEOUT_MS).catch(() => usage);
    }
    const d = evaluateUsageRules(usage, rules);
    if (!d) return { action: "run", account: key };
    const label = (await this.list().catch(() => [])).find((a) => a.account === key)?.label;
    if (d.rule.action === "pause-new" || d.rule.action === "pause-running") {
      return {
        action: "pause", account: key, ...(label ? { label } : {}), window: d.rule.window === "any" ? d.window.id : d.rule.window, windowLabel: d.window.label,
        usedPercent: d.window.usedPercent, threshold: d.rule.threshold, ...(d.window.resetsAt ? { resetsAt: d.window.resetsAt } : {}),
        autoResume: d.rule.autoResume === true, reason: pauseReason(label ?? key, d.window, d.rule, false),
      };
    }
    if (d.rule.action === "switch-profile" && d.rule.profileId) {
      return { action: "switch-profile", account: key, profileId: d.rule.profileId, reason: `${label ?? key}: ${d.window.label} at ${Math.round(d.window.usedPercent)}% (rule ${d.rule.threshold}%)` };
    }
    return { action: "run", account: key };
  }

  /** A paused task's automatic resume: its account read again; under the threshold → resume, else the next reset. */
  async autoResumeCheck(check: { account: string; window: string; threshold: number }): Promise<{ resume: true; message: string } | { resume: false; nextAt: string; reason: string }> {
    let usage: SubscriptionUsage | undefined;
    try { usage = await this.refresh(check.account); } catch (err) {
      return { resume: false, nextAt: new Date(this.now() + 15 * 60_000).toISOString(), reason: `the usage of ${check.account} could not be read (${(err as Error).message})` };
    }
    if (usageAtOrOver(usage, check.window, check.threshold)) {
      const next = usageResetAt(usage, check.window, check.threshold);
      const w = usage.windows.find((x) => check.window === "any" || x.id === check.window);
      return { resume: false, nextAt: futureOr(next, this.now()), reason: `${check.account} is still at ${Math.round(w?.usedPercent ?? 0)}% (threshold ${check.threshold}%)` };
    }
    const w = usage.windows.find((x) => check.window === "any" || x.id === check.window);
    return { resume: true, message: `Resumed automatically: the subscription usage of ${check.account} is back under ${check.threshold}%${w ? ` (${w.label}: ${Math.round(w.usedPercent)}%)` : ""}.` };
  }

  // ── Busy accounts, every BUSY_REFRESH_MS ─────────────────────────────

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.refreshBusy(); }, BUSY_REFRESH_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Read again the accounts with running or queued tasks (never the idle ones). */
  async refreshBusy(): Promise<UsageAccountKey[]> {
    const accounts = await this.agentAccounts();
    const busy = new Set<UsageAccountKey>();
    for (const t of await this.deps.tasks().catch(() => [] as Task[])) {
      if (!OPEN_STATUSES.has(t.status)) continue;
      const k = accounts.get(t.assignTo);
      if (k) busy.add(k);
    }
    for (const k of busy) {
      const u = this.store.get(k);
      if (u && this.now() - Date.parse(u.readAt) < BUSY_REFRESH_MS - 60_000) continue;
      await this.refresh(k).catch(() => undefined);
    }
    return [...busy];
  }
}

function pauseReason(name: string, w: UsageWindow, rule: UsageRule, running: boolean): string {
  const at = w.resetsAt ? `; it resets at ${w.resetsAt}` : "";
  const auto = rule.autoResume ? " It resumes by itself after the reset, once the usage is checked again." : " Resume it by hand, or set an automatic resume.";
  return `Subscription account ${name}: ${w.label} at ${Math.round(w.usedPercent)}% (rule ${rule.threshold}%: ${running ? "pause running tasks" : "pause new tasks"})${at}.${auto}`;
}

function futureOr(at: string | undefined, now: number): string {
  const ms = at ? Date.parse(at) : NaN;
  return new Date(Number.isFinite(ms) && ms > now ? ms : now + 30 * 60_000).toISOString();
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timed out")), ms);
    t.unref?.();
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
