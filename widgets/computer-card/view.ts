/**
 * The computer card's view: DOM from a card (src/server/mcp-computer-card.ts) with no host wiring,
 * so it can be tested in a DOM. main.ts connects it to the MCP host.
 *
 * Live view status, who holds the desktop (the agent, or a person since when), the agents'
 * requests for a person (open first), Take control / Give back (with a note for the agent), the
 * link to the live view in the dashboard (where the person types: never in the chat).
 */
import type { ComputerCard } from "../../src/server/mcp-computer-card.js";

export const STRINGS = {
  en: {
    open: "Open", refresh: "Refresh", ask: "Ask about it", openLive: "Open the live view", take: "Take control", give: "Give back",
    agentHolds: "The agent has control", personHolds: (p: string, since: string) => `${p} has control since ${since}: the agent's browser waits`,
    live: { running: "Live view on", stopped: "Live view off", "machine-off": "Machine off", unsupported: "No live view" } as Record<string, string>,
    waiting: "Waiting for a person", recent: "Recent requests", none: "No agent is waiting for a person.", until: (t: string) => `waits until ${t}`,
    status: { pending: "Waiting", in_control: "In control", released: "Given back", timeout: "Timed out", cancelled: "Cancelled" } as Record<string, string>,
    notePlaceholder: "Note for the agent (optional, never a password)", lastNote: "Last note", page: "Page", todo: "To do",
    error: "Could not load the card", superseded: "There is a newer card for this below",
    typeHere: "Type passwords and codes in the live view, never in the chat.",
    askAbout: (name: string) => `What is the computer "${name}" doing, and is an agent waiting for me?`,
    level: { hard: "Blocking", soft: "Optional" } as Record<string, string>,
    left: (min: number) => (min <= 0 ? "time is up" : min < 60 ? `${min} min left` : `${Math.floor(min / 60)} h ${min % 60} min left`),
    thenHard: "then its task pauses until you do it", thenSoft: "then the agent goes on without it",
    parked: "Nobody came in time: its task is paused until you take control and give it back",
    disk: "Disk", diskFree: (free: string, total: string, pct: number) => `${pct}% used · ${free} free of ${total}`, biggest: "Biggest directories",
    clean: "Clean temporary files", cleanConfirm: (what: string) => `Remove ${what}? Browser profiles and sign-ins stay.`, confirm: "Confirm", cancel: "Cancel",
    nothingToClean: "Nothing temporary to clean", heldOpen: (s: string) => `${s} held by deleted files still open (restart the process)`,
    runs: (running: number, max: number | undefined) => (max ? `Parallel runs ${running}/${max}` : `Parallel runs ${running} (no cap)`), full: "full: new tasks wait",
    egress: (proxy: string, full: boolean) => `Egress ${proxy}: ${full ? "the whole computer" : "browser only"}`,
    egressDirect: (hosts: string) => `Directly: ${hosts}`,
    egressPolicy: { block: "block", direct: "direct", pause: "pause tasks" } as Record<string, string>,
    egressState: { active: "Active", blocked: "Blocked", "direct-fallback": "Direct (fallback)", paused: "Paused", off: "Off" } as Record<string, string>,
    exit: (ip: string) => `exit ${ip}`, ifDown: "if it does not answer",
    broken: "Broken: its machine cannot start", brokenSince: (t: string) => `since ${t} · its tasks are paused until it is recovered`,
    recover: "Recreate from image",
    recoverConfirm: "Recreate its machine from its image? The broken snapshot is discarded: its local disk (files, tools, saved sign-ins) and its memory state are lost. Its volumes and settings are kept, and its paused tasks resume.",
  },
  it: {
    open: "Apri", refresh: "Aggiorna", ask: "Chiedi", openLive: "Apri la vista dal vivo", take: "Prendi il controllo", give: "Restituisci",
    agentHolds: "Il controllo è dell'agente", personHolds: (p: string, since: string) => `${p} ha il controllo dalle ${since}: il browser dell'agente aspetta`,
    live: { running: "Vista dal vivo attiva", stopped: "Vista dal vivo spenta", "machine-off": "Macchina spenta", unsupported: "Nessuna vista dal vivo" } as Record<string, string>,
    waiting: "In attesa di una persona", recent: "Richieste recenti", none: "Nessun agente aspetta una persona.", until: (t: string) => `aspetta fino alle ${t}`,
    status: { pending: "In attesa", in_control: "Controllo preso", released: "Restituito", timeout: "Scaduta", cancelled: "Annullata" } as Record<string, string>,
    notePlaceholder: "Nota per l'agente (facoltativa, mai una password)", lastNote: "Ultima nota", page: "Pagina", todo: "Da fare",
    error: "Non riesco a caricare la scheda", superseded: "C'è una scheda più recente più sotto",
    typeHere: "Password e codici si scrivono nella vista dal vivo, mai in chat.",
    askAbout: (name: string) => `Cosa sta facendo il computer "${name}", e c'è un agente che mi aspetta?`,
    level: { hard: "Bloccante", soft: "Facoltativa" } as Record<string, string>,
    left: (min: number) => (min <= 0 ? "tempo scaduto" : min < 60 ? `mancano ${min} min` : `mancano ${Math.floor(min / 60)} h ${min % 60} min`),
    thenHard: "poi il suo task va in pausa finché non lo fai tu", thenSoft: "poi l'agente va avanti senza",
    parked: "Nessuno è arrivato in tempo: il suo task è in pausa finché non prendi il controllo e lo restituisci",
    disk: "Disco", diskFree: (free: string, total: string, pct: number) => `${pct}% usato · ${free} liberi su ${total}`, biggest: "Cartelle più grandi",
    clean: "Pulisci file temporanei", cleanConfirm: (what: string) => `Rimuovere ${what}? Profili del browser e accessi restano.`, confirm: "Conferma", cancel: "Annulla",
    nothingToClean: "Niente di temporaneo da pulire", heldOpen: (s: string) => `${s} occupati da file cancellati ancora aperti (riavvia il processo)`,
    runs: (running: number, max: number | undefined) => (max ? `Esecuzioni in parallelo ${running}/${max}` : `Esecuzioni in parallelo ${running} (senza limite)`), full: "al massimo: i nuovi task aspettano",
    egress: (proxy: string, full: boolean) => `Uscita ${proxy}: ${full ? "tutto il computer" : "solo browser"}`,
    egressDirect: (hosts: string) => `Diretti: ${hosts}`,
    egressPolicy: { block: "blocca", direct: "diretta", pause: "metti in pausa i task" } as Record<string, string>,
    egressState: { active: "Attiva", blocked: "Bloccata", "direct-fallback": "Diretta (ripiego)", paused: "In pausa", off: "Spenta" } as Record<string, string>,
    exit: (ip: string) => `esce da ${ip}`, ifDown: "se non risponde",
    broken: "Guasto: la macchina non riparte", brokenSince: (t: string) => `dalle ${t} · i suoi task sono in pausa finché non viene ripristinato`,
    recover: "Ricrea dall'immagine",
    recoverConfirm: "Ricreare la macchina dalla sua immagine? Lo snapshot guasto viene scartato: si perdono il disco locale (file, strumenti, accessi salvati) e lo stato in memoria. Volumi e impostazioni restano, e i task in pausa ripartono.",
  },
};
export type Strings = typeof STRINGS.en;
export const stringsFor = (locale: string | undefined): Strings => ((locale ?? "en").toLowerCase().startsWith("it") ? STRINGS.it : STRINGS.en) as Strings;

export interface ViewEnv {
  card?: ComputerCard;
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
  onTake?: () => void;
  onGive?: (note: string) => void;
  onLink?: (url: string) => void;
  /** The clean asks first: the person confirms in the card. */
  confirmClean?: boolean;
  onClean?: () => void;
  onCleanConfirm?: () => void;
  onCleanCancel?: () => void;
  /** Recreate from image asks first: the person confirms in the card. */
  confirmRecover?: boolean;
  onRecover?: () => void;
  onRecoverConfirm?: () => void;
  onRecoverCancel?: () => void;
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

const when = (iso: string | undefined, locale: string | undefined) => (iso ? new Date(iso).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" }) : "");
const tone = (st: string) => (st === "pending" ? "warning" : st === "in_control" ? "info" : st === "released" ? "success" : st === "timeout" ? "danger" : "neutral");
const OPEN = new Set(["pending", "in_control"]);
const size = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;

/** The disk section: usage bar, the biggest directories, Clean temporary files (confirmed in the card). */
export function diskView(d: NonNullable<ComputerCard["disk"]>, str: Strings): HTMLElement {
  if (d.error) return h("section", { "data-disk": "error" }, h("div", { class: "section-title" }, str.disk), h("p", { class: "muted small" }, d.error));
  const pct = d.root ? Math.min(100, Math.max(0, d.root.usedPercent)) : 0;
  const reclaim = Object.entries(d.reclaimable).filter(([, r]) => r && r.bytes > 0) as Array<[string, { files: number; bytes: number }]>;
  const total = reclaim.reduce((s, [, r]) => s + r.bytes, 0);
  const disabled = env.superseded || env.busy;
  return h("section", { "data-disk": "ok" },
    h("div", { class: "section-title" }, str.disk),
    d.root ? h("div", {},
      h("div", { class: `small ${pct >= 95 ? "danger-text" : pct >= 85 ? "warning-text" : "muted"}`, "data-used": String(pct) }, str.diskFree(size(d.root.availBytes), size(d.root.sizeBytes), pct)),
      h("div", { class: "bar" }, h("div", { class: `bar-fill ${pct >= 95 ? "bar-over" : pct >= 85 ? "bar-warn" : ""}`, style: `width:${pct}%` }))) : null,
    d.top.length ? h("div", { class: "disk-top" },
      h("div", { class: "muted small" }, str.biggest),
      ...d.top.slice(0, 6).map((t) => h("div", { class: "disk-row small" }, h("span", { class: "disk-path" }, t.path), h("span", { class: "muted" }, size(t.bytes))))) : null,
    d.deletedOpenBytes > 0 ? h("p", { class: "muted small" }, str.heldOpen(size(d.deletedOpenBytes))) : null,
    reclaim.length
      ? env.confirmClean
        ? h("div", { class: "disk-confirm" },
          h("p", { class: "small" }, str.cleanConfirm(reclaim.map(([t, r]) => `${t} (${size(r.bytes)})`).join(", "))),
          h("div", { class: "actions" },
            h("button", { class: "btn btn-primary", "data-action": "clean-confirm", disabled, onclick: () => env.onCleanConfirm?.() }, str.confirm),
            h("button", { class: "btn", disabled, onclick: () => env.onCleanCancel?.() }, str.cancel)))
        : h("div", { class: "actions" }, h("button", { class: "btn", "data-action": "clean", disabled, onclick: () => env.onClean?.() }, `${str.clean} (${size(total)})`))
      : h("p", { class: "muted small" }, str.nothingToClean));
}

/** A broken computer: why, since when, and Recreate from image (confirmed in the card). */
export function brokenView(b: NonNullable<ComputerCard["broken"]>, str: Strings): HTMLElement {
  const disabled = env.superseded || env.busy;
  return h("section", { "data-broken": "true" },
    h("div", { class: "section-title danger-text" }, str.broken),
    h("p", { class: "small req-reason" }, b.reason),
    h("p", { class: "muted small" }, str.brokenSince(when(b.at, env.locale))),
    env.confirmRecover
      ? h("div", { class: "disk-confirm" },
        h("p", { class: "small" }, str.recoverConfirm),
        h("div", { class: "actions" },
          h("button", { class: "btn btn-primary", "data-action": "recover-confirm", disabled, onclick: () => env.onRecoverConfirm?.() }, str.confirm),
          h("button", { class: "btn", disabled, onclick: () => env.onRecoverCancel?.() }, str.cancel)))
      : h("div", { class: "actions" }, h("button", { class: "btn", "data-action": "recover", disabled, onclick: () => env.onRecover?.() }, str.recover)));
}

/** Runs on the computer now against its cap, per agent. */
export function concurrencyView(k: NonNullable<ComputerCard["concurrency"]>, str: Strings): HTMLElement {
  const full = !!k.max && k.running >= k.max;
  const who = k.agents.map((a) => `${a.name} ${a.running}`).join(" · ");
  return h("p", { class: `small ${full ? "warning-text" : "muted"}`, "data-concurrency": full ? "full" : "ok" },
    `${str.runs(k.running, k.max)}${full ? ` — ${str.full}` : ""}${who ? ` (${who})` : ""}`);
}

/** Its egress: mode, failure policy, state and exit address. */
export function egressView(e: NonNullable<ComputerCard["egress"]>, str: Strings): HTMLElement {
  const tone = e.state === "active" ? "success" : e.state === "blocked" || e.state === "paused" ? "danger" : e.state === "direct-fallback" ? "warning" : "neutral";
  return h("div", { class: "row", "data-egress": e.state ?? "unknown" },
    h("div", { class: "row-main" },
      h("div", { class: "small" }, str.egress(e.proxy, e.mode === "full")),
      h("div", { class: "muted small" }, `${str.ifDown}: ${str.egressPolicy[e.failurePolicy] ?? e.failurePolicy}${e.exitIp ? ` · ${str.exit(e.exitIp)}` : ""}`),
      e.direct?.length ? h("div", { class: "muted small", "data-egress-direct": "" }, str.egressDirect(e.direct.join(", "))) : null,
      e.error ? h("div", { class: "small danger-text" }, e.error) : null),
    e.state ? h("span", { class: `chip chip-sm chip-${tone}` }, str.egressState[e.state] ?? e.state) : null);
}

export function computerView(c: ComputerCard, str: Strings): HTMLElement {
  const person = c.control.holder === "person";
  const open = c.requests.filter((r) => OPEN.has(r.status));
  const recent = c.requests.filter((r) => !OPEN.has(r.status));
  const note = h("input", { class: "note-input", type: "text", maxlength: "2000", placeholder: str.notePlaceholder, "aria-label": str.notePlaceholder });
  const disabled = env.superseded || env.busy;
  const request = (r: ComputerCard["requests"][number]) => h("div", { class: "row", "data-request": r.id },
    h("div", { class: "row-main" },
      h("div", { class: "small req-reason" }, h("strong", {}, r.agent), `: ${r.reason}`),
      r.url ? h("div", { class: "muted small" }, `${str.page}: ${r.url}`) : null,
      r.whatToDo ? h("div", { class: "muted small" }, `${str.todo}: ${r.whatToDo}`) : null,
      OPEN.has(r.status) && r.parkedAt ? h("div", { class: "small warning-text", "data-parked": "true" }, str.parked) : null,
      OPEN.has(r.status) && !r.parkedAt ? h("div", { class: "muted small", "data-countdown": r.expiresAt },
        `${str.until(when(r.expiresAt, env.locale))} (${str.left(Math.ceil((Date.parse(r.expiresAt) - Date.now()) / 60_000))}), ${r.level === "hard" ? str.thenHard : str.thenSoft}`) : null,
      r.note ? h("div", { class: "muted small" }, `${str.lastNote}: ${r.note}`) : null),
    h("span", { class: "chips" },
      h("span", { class: `chip chip-sm chip-${r.level === "hard" ? "danger" : "neutral"}`, "data-level": r.level ?? "soft" }, str.level[r.level ?? "soft"] ?? r.level ?? "soft"),
      h("span", { class: `chip chip-sm chip-${tone(r.status)}`, "data-status": r.status }, str.status[r.status] ?? r.status)));
  return h("div", { class: env.full ? "full" : "card", "data-computer": c.computer.id },
    h("div", { class: "head" },
      h("div", { class: "who" }, h("div", { class: "name" }, c.computer.name), h("div", { class: "role" }, `${c.computer.kind} · ${c.computer.status}`)),
      h("span", { class: `chip ${c.desktop.state === "running" ? "chip-success" : ""}`, "data-live": c.desktop.state }, str.live[c.desktop.state] ?? c.desktop.state)),
    c.broken ? brokenView(c.broken, str) : null,
    c.concurrency ? concurrencyView(c.concurrency, str) : null,
    c.egress ? egressView(c.egress, str) : null,
    h("p", { class: person ? "prose" : "muted small", "data-holder": c.control.holder },
      person ? str.personHolds(c.control.person ?? "?", when(c.control.since, env.locale)) : str.agentHolds),
    !person && c.control.lastNote ? h("p", { class: "muted small" }, `${str.lastNote}: ${c.control.lastNote}`) : null,
    c.desktop.error ? h("p", { class: "small danger-text" }, c.desktop.error) : null,
    open.length ? h("section", {}, h("div", { class: "section-title" }, str.waiting), h("div", { class: "requests" }, ...open.map(request)))
      : h("p", { class: "muted small empty" }, str.none),
    recent.length && env.full ? h("section", {}, h("div", { class: "section-title" }, str.recent), h("div", { class: "requests" }, ...recent.map(request))) : null,
    c.disk ? diskView(c.disk, str) : null,
    person ? note : null,
    h("p", { class: "muted small" }, str.typeHere),
    h("div", { class: "actions" },
      c.link ? h("button", { class: "btn btn-primary", disabled: env.superseded, onclick: () => env.onLink?.(c.link!) }, str.openLive) : null,
      person
        ? h("button", { class: "btn", "data-action": "give", disabled, onclick: () => env.onGive?.(note.value.trim()) }, str.give)
        : h("button", { class: "btn", "data-action": "take", disabled, onclick: () => env.onTake?.() }, str.take),
      env.canFullscreen && !env.full ? h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onOpen?.() }, str.open) : null,
      h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onAsk?.() }, str.ask),
      h("button", { class: "btn", disabled, onclick: () => env.onRefresh?.() }, str.refresh)));
}

export function renderView(root: HTMLElement, next: ViewEnv): void {
  env = next;
  const str = stringsFor(next.locale);
  const body = next.error && !next.card
    ? h("div", { class: "card" }, h("p", { class: "danger" }, `${str.error}: ${next.error}`))
    : next.card
      ? computerView(next.card, str)
      : h("div", { class: "card" }, h("div", { class: "sk sk-line" }), h("div", { class: "sk sk-line" }));
  root.replaceChildren(
    ...(next.superseded ? [h("div", { class: "banner" }, str.superseded)] : []),
    ...(next.error && next.card ? [h("p", { class: "danger small" }, next.error)] : []),
    body,
  );
}
