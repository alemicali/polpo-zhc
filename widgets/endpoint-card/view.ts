/**
 * The endpoint card's view: DOM from a card (src/server/mcp-endpoint-card.ts) with no host wiring,
 * so it can be tested in a DOM. main.ts connects it to the MCP host.
 *
 *   endpoints  each endpoint with its agent, mode, URL, active keys and stats; one opens
 *   endpoint   one endpoint: its URL (copy), agent and mode, capabilities, stats (runs, active,
 *              users, spend today and this month), its keys with their status, its last runs
 */
import type { EndpointCard, EndpointDetailCard, EndpointListCard } from "../../src/server/mcp-endpoint-card.js";

export const STRINGS = {
  en: {
    open: "Open", refresh: "Refresh", ask: "Ask about it", back: "All endpoints", title: "Agent endpoints", disabled: "Disabled",
    noEndpoints: "No agent endpoints yet", noRuns: "No runs yet", noKeys: "No keys yet: no app can call it.",
    count: (n: number) => `${n} endpoint${n === 1 ? "" : "s"}`,
    copy: "Copy", copied: "Copied", url: "URL", agent: "Agent", mode: "Mode", tools: "Tools", task: "Task", origins: "Browser origins", none: "none (server to server only)",
    modes: { turn: "Turn (answers in the request)", task: "Task (fresh machine)" } as Record<string, string>,
    runs: "Runs", active: "Active", users: "Users", today: "Today", month: "This month", keys: "Keys", lastRuns: "Last runs",
    keysActive: (n: number) => (n ? `${n} active key${n === 1 ? "" : "s"}` : "no active key"),
    keyStatus: { active: "Active", revoked: "Revoked" } as Record<string, string>,
    lastUsed: "last used", neverUsed: "never used", test: "test", schemas: "Schemas", input: "input", output: "output",
    protocols: "Protocols", voice: "Voice", engine: "Engine", agentEngine: "the agent's",
    protocolNames: { runs: "Runs API", openai: "OpenAI compatible", voice: "Voice (ElevenLabs)" } as Record<string, string>,
    status: { queued: "Queued", running: "Running", completed: "Completed", failed: "Failed", cancelled: "Cancelled" } as Record<string, string>,
    error: "Could not load the card", superseded: "There is a newer card for this below",
    askAbout: (name: string) => `How is the agent endpoint "${name}" doing: who calls it, what it costs, and is anything failing?`,
    askAll: "How are my agent endpoints doing?",
  },
  it: {
    open: "Apri", refresh: "Aggiorna", ask: "Chiedi", back: "Tutti gli endpoint", title: "Endpoint degli agenti", disabled: "Disattivato",
    noEndpoints: "Ancora nessun endpoint", noRuns: "Ancora nessuna esecuzione", noKeys: "Ancora nessuna chiave: nessuna app può chiamarlo.",
    count: (n: number) => `${n} endpoint`,
    copy: "Copia", copied: "Copiato", url: "URL", agent: "Agente", mode: "Modalità", tools: "Strumenti", task: "Task", origins: "Origini browser", none: "nessuna (solo da server a server)",
    modes: { turn: "Turno (risponde nella richiesta)", task: "Task (macchina nuova)" } as Record<string, string>,
    runs: "Esecuzioni", active: "Attive", users: "Utenti", today: "Oggi", month: "Questo mese", keys: "Chiavi", lastRuns: "Ultime esecuzioni",
    keysActive: (n: number) => (n ? `${n} chiav${n === 1 ? "e attiva" : "i attive"}` : "nessuna chiave attiva"),
    keyStatus: { active: "Attiva", revoked: "Revocata" } as Record<string, string>,
    lastUsed: "ultimo uso", neverUsed: "mai usata", test: "test", schemas: "Schemi", input: "input", output: "output",
    protocols: "Protocolli", voice: "Voce", engine: "Engine", agentEngine: "quello dell'agente",
    protocolNames: { runs: "API Runs", openai: "Compatibile OpenAI", voice: "Voce (ElevenLabs)" } as Record<string, string>,
    status: { queued: "In coda", running: "In corso", completed: "Completata", failed: "Fallita", cancelled: "Annullata" } as Record<string, string>,
    error: "Non riesco a caricare la scheda", superseded: "C'è una scheda più recente più sotto",
    askAbout: (name: string) => `Come sta andando l'endpoint "${name}": chi lo chiama, quanto costa, e qualcosa fallisce?`,
    askAll: "Come stanno andando i miei endpoint degli agenti?",
  },
};
export type Strings = typeof STRINGS.en;
export const stringsFor = (locale: string | undefined): Strings => ((locale ?? "en").toLowerCase().startsWith("it") ? STRINGS.it : STRINGS.en) as Strings;

export interface ViewEnv {
  card?: EndpointCard;
  pending?: string;
  error?: string;
  locale?: string;
  full: boolean;
  canFullscreen: boolean;
  busy: boolean;
  superseded: boolean;
  onOpen?: () => void;
  onAsk?: () => void;
  onRefresh?: () => void;
  /** Switch the card: an endpoint, or the list (no id). */
  onShow?: (args: { id?: string }) => void;
  /** Copy a text (the URL); resolves false when the host does not allow it. */
  onCopy?: (text: string) => Promise<boolean>;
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

const tone = (st: string) => (st === "completed" ? "success" : st === "failed" ? "danger" : st === "running" || st === "queued" ? "info" : "neutral");
const when = (iso: string | undefined, locale: string | undefined) => (iso ? new Date(iso).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" }) : "");
const money = (n: number, locale: string | undefined) => new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: n && n < 1 ? 4 : 2 }).format(n);
const chip = (str: Strings, st: string) => h("span", { class: `chip chip-sm chip-${tone(st)}`, "data-status": st }, str.status[st] ?? st);

function header(title: string, subtitle: string, right?: Child): HTMLElement {
  return h("div", { class: "head" }, h("div", { class: "who" }, h("div", { class: "name" }, title), h("div", { class: "role" }, subtitle)), right);
}

function actions(str: Strings, extra: Child[] = []): HTMLElement {
  return h("div", { class: "actions" },
    env.canFullscreen && !env.full ? h("button", { class: "btn btn-primary", disabled: env.superseded, onclick: () => env.onOpen?.() }, str.open) : null,
    ...extra,
    h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onAsk?.() }, str.ask),
    h("button", { class: "btn", disabled: env.superseded || env.busy, onclick: () => env.onRefresh?.() }, str.refresh));
}

/** The URL with a copy button; when the host refuses the clipboard, the URL is selected to copy by hand. */
function urlBox(str: Strings, url: string): HTMLElement {
  const text = h("code", { class: "url-text mono", "data-url": url }, url);
  const btn = h("button", { class: "btn btn-sm", "data-copy": url }, str.copy);
  btn.addEventListener("click", () => {
    void (env.onCopy?.(url) ?? Promise.resolve(false)).then((done) => {
      if (done) {
        btn.textContent = str.copied;
        setTimeout(() => { btn.textContent = str.copy; }, 1500);
        return;
      }
      const range = document.createRange();
      range.selectNodeContents(text);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
  });
  return h("div", { class: "url" }, h("span", { class: "url-verb mono" }, "POST"), text, btn);
}

function kpi(label: string, value: string): HTMLElement {
  return h("div", { class: "kpi" }, h("div", { class: "kpi-n" }, value), h("div", { class: "muted small" }, label));
}

export function listView(c: EndpointListCard, str: Strings): HTMLElement {
  return h("div", { class: env.full ? "full" : "card" },
    header(str.title, str.count(c.endpoints.length)),
    c.endpoints.length ? h("div", { class: "endpoints" }, ...c.endpoints.map((e) => h("div", { class: "row", "data-endpoint": e.id },
      h("div", { class: "row-main" },
        h("div", {}, h("button", { class: "link-btn", disabled: env.superseded || env.busy, onclick: () => env.onShow?.({ id: e.id }) }, e.name),
          e.enabled ? null : h("span", { class: "chip chip-sm" }, str.disabled)),
        h("div", { class: "muted small mono" }, e.runsUrl),
        h("div", { class: "muted small" }, [
          `${e.agent}${e.agentVersion ? `@${e.agentVersion}` : ""}`, e.mode, str.keysActive(e.activeKeys),
          `${e.stats.runs} ${str.runs.toLowerCase()}`, `${e.stats.users} ${str.users.toLowerCase()}`, `${money(e.stats.monthUsd, env.locale)} ${str.month.toLowerCase()}`,
        ].join(" · ")),
        e.warning ? h("div", { class: "small danger-text" }, `⚠ ${e.warning}`) : null),
      h("div", { class: "row-actions" },
        e.stats.lastRunAt ? h("span", { class: "muted small" }, when(e.stats.lastRunAt, env.locale)) : null,
        e.stats.active ? h("span", { class: "chip chip-sm chip-info" }, `${e.stats.active} ${str.active.toLowerCase()}`) : null)))) : h("p", { class: "muted empty" }, str.noEndpoints),
    actions(str));
}

export function detailView(c: EndpointDetailCard, str: Strings): HTMLElement {
  const e = c.endpoint;
  const facts: Array<[string, string]> = [
    [str.agent, `${e.agent}${e.agentVersion ? `@${e.agentVersion}` : ""}`],
    [str.mode, str.modes[e.mode] ?? e.mode],
    [str.engine, e.engine ?? str.agentEngine],
    [str.protocols, (e.protocols ?? ["runs"]).map((p) => str.protocolNames[p] ?? p).join(" · ")],
    ...(e.voice ? [[str.voice, e.voice] as [string, string]] : []),
    [e.mode === "turn" ? str.tools : str.task, e.capabilities],
    ...(e.inputSchema || e.outputSchema ? [[str.schemas, [e.inputSchema ? str.input : "", e.outputSchema ? str.output : ""].filter(Boolean).join(" · ")] as [string, string]] : []),
    [str.origins, e.allowedOrigins.length ? e.allowedOrigins.join(", ") : str.none],
  ];
  return h("div", { class: env.full ? "full" : "card", "data-endpoint": e.id },
    header(e.name, str.keysActive(e.activeKeys), e.enabled ? null : h("span", { class: "chip" }, str.disabled)),
    e.description ? h("p", { class: "prose" }, e.description) : null,
    ...(e.urls && Object.keys(e.urls).length ? (e.protocols ?? ["runs"]).map((p) => e.urls[p] ? urlBox(str, p === "openai" ? `${e.urls[p]}/chat/completions` : e.urls[p]!) : null) : [urlBox(str, e.runsUrl)]),
    e.warning ? h("p", { class: "danger" }, `⚠ ${e.warning}`) : null,
    h("div", { class: "kpis kpis-5" },
      kpi(str.runs, String(e.stats.runs)), kpi(str.active, String(e.stats.active)), kpi(str.users, String(e.stats.users)),
      kpi(str.today, money(e.stats.todayUsd, env.locale)), kpi(str.month, money(e.stats.monthUsd, env.locale))),
    h("dl", { class: "facts" }, ...facts.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
    h("section", { class: "keys" }, h("div", { class: "section-title" }, str.keys),
      e.keys.length ? h("div", {}, ...e.keys.map((k) => h("div", { class: "row", "data-key": k.id },
        h("div", { class: "row-main" },
          h("div", { class: "small" }, k.name, " ", h("span", { class: "muted mono" }, k.hint)),
          h("div", { class: "muted small" }, [k.budget, k.lastUsedAt ? `${str.lastUsed} ${when(k.lastUsedAt, env.locale)}` : str.neverUsed].filter(Boolean).join(" · "))),
        h("span", { class: `chip chip-sm chip-${k.status === "active" ? "success" : "neutral"}`, "data-key-status": k.status }, str.keyStatus[k.status] ?? k.status)))) : h("p", { class: "muted small" }, str.noKeys)),
    h("section", { class: "runs" }, h("div", { class: "section-title" }, str.lastRuns),
      c.runs.length ? h("div", {}, ...c.runs.map((r) => h("div", { class: "row", "data-run": r.id },
        h("div", { class: "row-main" },
          h("div", { class: "small" }, when(r.createdAt, env.locale), ` · ${r.user}`, r.costUsd ? ` · ${money(r.costUsd, env.locale)}` : "", r.test ? h("span", { class: "chip chip-sm chip-info" }, str.test) : null),
          r.preview ? h("div", { class: "muted small fail-line" }, r.preview) : null,
          r.error ? h("div", { class: "small danger-text fail-line" }, r.error) : null,
          h("div", { class: "muted small mono" }, r.id)),
        chip(str, r.status)))) : h("p", { class: "muted small" }, str.noRuns)),
    actions(str, [h("button", { class: "btn", disabled: env.superseded || env.busy, onclick: () => env.onShow?.({}) }, str.back)]));
}

function skeleton(): HTMLElement {
  return h("div", { class: "card", "aria-busy": "true" },
    h("div", { class: "head" }, h("div", { class: "who" }, h("div", { class: "sk sk-line w40" }), h("div", { class: "sk sk-line w60" }))),
    h("div", { class: "sk sk-line w80" }), h("div", { class: "sk sk-line w55" }));
}

/** Draw the card into root. */
export function renderView(root: HTMLElement, next: ViewEnv): void {
  env = next;
  const str = stringsFor(env.locale);
  root.className = env.superseded ? "is-superseded" : "";
  root.replaceChildren(
    env.superseded ? h("div", { class: "banner" }, str.superseded) : "",
    env.error && !env.card ? h("div", { class: "card" }, h("p", { class: "danger" }, `${str.error}: ${env.error}`)) : "",
    !env.card && !env.error ? skeleton() : "",
    env.card?.kind === "endpoints" ? listView(env.card, str) : "",
    env.card?.kind === "endpoint" ? detailView(env.card, str) : "",
    env.card && env.error ? h("p", { class: "danger small" }, env.error) : "",
  );
}
