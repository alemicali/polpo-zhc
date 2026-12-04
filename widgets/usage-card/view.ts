/**
 * The subscription usage card's view: DOM from a card (src/server/mcp-usage-card.ts) with no host
 * wiring, so it can be tested in a DOM. main.ts connects it to the MCP host.
 *
 * Each account: its windows as bars (warning from 85%, danger at 100%), when each resets, when it
 * was read, its plan, its rules (or the defaults) and the agents on it. Codex plans: their free
 * reset credits and when each expires (spending one is a confirmed action: the dashboard or a tool).
 */
import type { UsageCard, UsageCardAccount, UsageCardRule } from "../../src/server/mcp-usage-card.js";

export const STRINGS = {
  en: {
    title: "Subscription usage", refresh: "Read again", ask: "Ask about it", openDashboard: "Open in the dashboard", open: "Open",
    resets: (t: string) => `resets ${t}`, read: (t: string) => `read ${t}`, fromRun: (t: string) => `reported by a run ${t}`, never: "not read yet",
    limited: "Limited", failed: "Last read failed", rules: "Rules", defaults: "Defaults: notify at 85% and 100%", agents: "Agents",
    credits: (n: number) => `${n} free resets`, loginExpires: (t: string) => `sign-in expires ${t}`,
    resetCredits: (n: number) => (n === 1 ? "1 free reset credit" : `${n} free reset credits`), noCredits: "No free reset credits",
    creditExpires: (t: string) => `expires ${t}`, creditPending: "a reset attempt has no answer yet",
    lastReset: (outcome: string, t: string) => `last reset: ${outcome} ${t}`,
    outcomes: { reset: "used", nothingToReset: "nothing to reset", noCredit: "no credit left", alreadyRedeemed: "already done", failed: "no answer" } as Record<string, string>,
    actions: { notify: "notify", continue: "continue", "pause-new": "pause new tasks", "switch-profile": "switch profile", "pause-running": "pause running tasks", "use-reset-credit": "use a reset credit" } as Record<string, string>,
    anyWindow: "any window", autoResume: "resumes at reset", none: "No subscription accounts on this instance.",
    error: "Could not load the card", superseded: "There is a newer card for this below",
    askText: "How much of our Claude and ChatGPT plans have we used, and when do they reset?",
  },
  it: {
    title: "Uso degli abbonamenti", refresh: "Rileggi", ask: "Chiedi", openDashboard: "Apri nella dashboard", open: "Apri",
    resets: (t: string) => `si azzera ${t}`, read: (t: string) => `letto ${t}`, fromRun: (t: string) => `segnalato da un'esecuzione ${t}`, never: "non ancora letto",
    limited: "Al limite", failed: "Ultima lettura fallita", rules: "Regole", defaults: "Predefinite: avviso all'85% e al 100%", agents: "Agenti",
    credits: (n: number) => `${n} reset gratuiti`, loginExpires: (t: string) => `il login scade ${t}`,
    resetCredits: (n: number) => (n === 1 ? "1 reset gratuito" : `${n} reset gratuiti`), noCredits: "Nessun reset gratuito",
    creditExpires: (t: string) => `scade ${t}`, creditPending: "un tentativo di reset non ha ancora risposto",
    lastReset: (outcome: string, t: string) => `ultimo reset: ${outcome} ${t}`,
    outcomes: { reset: "usato", nothingToReset: "niente da azzerare", noCredit: "nessun credito", alreadyRedeemed: "già fatto", failed: "nessuna risposta" } as Record<string, string>,
    actions: { notify: "avvisa", continue: "continua", "pause-new": "pausa nuovi task", "switch-profile": "cambia profilo", "pause-running": "pausa anche quelli in corso", "use-reset-credit": "usa un reset" } as Record<string, string>,
    anyWindow: "qualsiasi finestra", autoResume: "riprende al reset", none: "Nessun account in abbonamento su questa istanza.",
    error: "Non riesco a caricare la scheda", superseded: "C'è una scheda più recente più sotto",
    askText: "Quanto abbiamo usato dei piani Claude e ChatGPT, e quando si azzerano?",
  },
};
export type Strings = typeof STRINGS.en;
export const stringsFor = (locale: string | undefined): Strings => ((locale ?? "en").toLowerCase().startsWith("it") ? STRINGS.it : STRINGS.en) as Strings;

export interface ViewEnv {
  card?: UsageCard;
  pending?: boolean;
  error?: string;
  locale?: string;
  full: boolean;
  canFullscreen: boolean;
  busy: boolean;
  superseded: boolean;
  onOpen?: () => void;
  onAsk?: () => void;
  onRefresh?: (readAgain?: boolean) => void;
  onLink?: (url: string) => void;
}

let env: ViewEnv = { full: false, canFullscreen: false, busy: false, superseded: false };

type Child = Node | string | false | null | undefined;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false || v === null) continue;
    if (k === "class") el.className = String(v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== false && c !== null && c !== undefined) el.append(c);
  return el;
}

function when(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(env.locale, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(d);
}

const fillClass = (p: number) => (p >= 100 ? "fill-danger" : p >= 85 ? "fill-warning" : "");

function ruleText(r: UsageCardRule, str: Strings): string {
  return `${r.threshold}% · ${r.window === "any" ? str.anyWindow : r.window} → ${str.actions[r.action] ?? r.action}${r.profileId ? ` ${r.profileId}` : ""}${r.autoResume ? ` · ${str.autoResume}` : ""}`;
}

function accountView(a: UsageCardAccount, str: Strings): HTMLElement {
  return h("div", { class: "row", "data-account": a.account, "data-limited": a.status === "limited" ? "yes" : undefined },
    h("div", { class: "row-main" },
      h("div", { class: "name" }, a.label, h("span", { class: "muted mono small" }, ` ${a.account}`)),
      h("div", { class: "muted small" }, [a.cli === "claude" ? "Claude Code" : "Codex", a.plan, a.computer].filter(Boolean).join(" · ")),
      ...a.windows.map((w) => h("div", { class: "window", "data-window": w.id },
        h("div", { class: "window-head small" }, h("span", {}, w.label), h("strong", {}, `${Math.round(w.usedPercent)}%`)),
        h("div", { class: "bar" }, h("div", { class: `bar-fill ${fillClass(w.usedPercent)}`, style: `width: ${Math.min(100, Math.max(0, w.usedPercent))}%` })),
        w.resetsAt ? h("div", { class: "muted small" }, str.resets(when(w.resetsAt))) : null)),
      h("div", { class: "muted small" }, a.readAt ? (a.source === "run" ? str.fromRun(when(a.readAt)) : str.read(when(a.readAt))) : str.never,
        !a.credits && a.resetCredits ? ` · ${str.credits(a.resetCredits)}` : "", a.loginExpiresAt ? ` · ${str.loginExpires(when(a.loginExpiresAt))}` : ""),
      a.credits ? creditsView(a, str) : null,
      a.error ? h("div", { class: "small danger-text" }, `${str.failed}: ${a.error}`) : null,
      h("div", { class: "small" }, `${str.rules}: `, a.defaultRules ? str.defaults : a.rules.map((r) => ruleText(r, str)).join("; ")),
      a.agents.length ? h("div", { class: "small" }, `${str.agents}: ${a.agents.join(", ")}`) : null),
    h("span", { class: "chips" },
      a.status === "limited" ? h("span", { class: "chip chip-sm chip-danger", "data-chip": "limited" }, str.limited) : null,
      a.highest !== undefined ? h("span", { class: `chip chip-sm ${a.highest >= 100 ? "chip-danger" : a.highest >= 85 ? "chip-warning" : ""}` }, `${Math.round(a.highest)}%`) : null));
}

function creditsView(a: UsageCardAccount, str: Strings): HTMLElement {
  const c = a.credits!;
  const available = c.credits.filter((x) => x.status === "available");
  return h("div", { class: "small", "data-credits": String(c.available) },
    h("strong", {}, c.available ? str.resetCredits(c.available) : str.noCredits),
    available.length ? ` · ${available.map((x) => (x.expiresAt ? str.creditExpires(when(x.expiresAt)) : x.id)).join(", ")}` : "",
    c.pending ? ` · ${str.creditPending}` : "",
    c.lastAttempt ? h("div", { class: "muted small" }, str.lastReset(str.outcomes[c.lastAttempt.outcome] ?? c.lastAttempt.outcome, when(c.lastAttempt.at))) : null);
}

export function usageView(c: UsageCard, str: Strings): HTMLElement {
  const disabled = env.superseded || env.busy;
  return h("div", { class: env.full ? "full" : "card", "data-view": "usage" },
    h("div", { class: "section-title" }, str.title),
    c.accounts.length ? h("div", { class: "requests" }, ...c.accounts.map((a) => accountView(a, str))) : h("p", { class: "muted small empty" }, str.none),
    h("div", { class: "actions" },
      c.link ? h("button", { class: "btn btn-primary", disabled: env.superseded, onclick: () => env.onLink?.(c.link!) }, str.openDashboard) : null,
      env.canFullscreen && !env.full ? h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onOpen?.() }, str.open) : null,
      h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onAsk?.() }, str.ask),
      h("button", { class: "btn", disabled, onclick: () => env.onRefresh?.(true) }, str.refresh)));
}

export function renderView(root: HTMLElement, next: ViewEnv): void {
  env = next;
  const str = stringsFor(next.locale);
  const body = next.error && !next.card
    ? h("div", { class: "card" }, h("p", { class: "danger" }, `${str.error}: ${next.error}`))
    : next.card
      ? usageView(next.card, str)
      : h("div", { class: "card" }, h("div", { class: "sk sk-line" }), h("div", { class: "sk sk-line" }));
  root.replaceChildren(
    ...(next.superseded ? [h("div", { class: "banner" }, str.superseded)] : []),
    ...(next.error && next.card ? [h("p", { class: "danger small" }, next.error)] : []),
    body,
  );
}
