/**
 * The backup card's view: DOM from a card (src/server/mcp-backup-card.ts) with no host wiring, so it
 * can be tested in a DOM. main.ts connects it to the MCP host.
 */
import type { BackupCard, BackupCardRun } from "../../src/server/mcp-backup-card.js";

export const STRINGS = {
  en: {
    title: "Backups", refresh: "Read again", ask: "Ask about it", openDashboard: "Open in the dashboard", open: "Open",
    notSetUp: "Backups are not set up on this instance.", enabled: "Enabled", disabled: "Disabled", stale: "Stale",
    files: "Files", database: "Database", verify: "Verify", test: "Test", newest: (t: string, h: number) => `newest ${t} (${h} h ago)`, none: "no backup yet",
    missing: "Missing", keys: "Keys", alerts: "Alerts", next: "Next", running: "Running", runs: "Latest runs", failed: "failed", ok: "ok",
    error: "Could not load the card", superseded: "There is a newer card for this below",
    askText: "Are our backups fine? When was the last successful one?",
  },
  it: {
    title: "Backup", refresh: "Rileggi", ask: "Chiedi", openDashboard: "Apri nella dashboard", open: "Apri",
    notSetUp: "I backup non sono configurati su questa istanza.", enabled: "Attivi", disabled: "Disattivati", stale: "Vecchio",
    files: "File", database: "Database", verify: "Verifica", test: "Test", newest: (t: string, h: number) => `ultimo ${t} (${h} h fa)`, none: "nessun backup ancora",
    missing: "Mancano", keys: "Chiavi", alerts: "Avvisi", next: "Prossimi", running: "In corso", runs: "Ultime esecuzioni", failed: "fallito", ok: "ok",
    error: "Non riesco a caricare la scheda", superseded: "C'è una scheda più recente più sotto",
    askText: "I nostri backup sono a posto? Quando è stato fatto l'ultimo riuscito?",
  },
};
export type Strings = typeof STRINGS.en;
export const stringsFor = (locale: string | undefined): Strings => ((locale ?? "en").toLowerCase().startsWith("it") ? STRINGS.it : STRINGS.en) as Strings;

export interface ViewEnv {
  card?: BackupCard;
  error?: string;
  locale?: string;
  full: boolean;
  canFullscreen: boolean;
  busy: boolean;
  superseded: boolean;
  onOpen?: () => void;
  onAsk?: () => void;
  onRefresh?: () => void;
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

const kindLabel = (k: string, str: Strings) => (k === "files" ? str.files : k === "database" ? str.database : k === "verify" ? str.verify : k === "test" ? str.test : k);

function runView(r: BackupCardRun, str: Strings): HTMLElement {
  return h("div", { class: "row", "data-run": r.id },
    h("div", { class: "row-main" },
      h("div", { class: "small" }, `${kindLabel(r.kind, str)}${r.mode ? ` (${r.mode})` : ""} · ${when(r.startedAt)} · ${Math.round(r.durationMs / 1000)}s`),
      r.snapshotId || r.backupName ? h("div", { class: "muted small mono" }, r.snapshotId ? r.snapshotId.slice(0, 8) : r.backupName!) : null,
      r.error ? h("div", { class: "small danger-text" }, r.error) : null),
    h("span", { class: `chip chip-sm ${r.ok ? "chip-success" : "chip-danger"}` }, r.ok ? str.ok : str.failed));
}

export function backupView(c: BackupCard, str: Strings): HTMLElement {
  const disabled = env.superseded || env.busy;
  const actions = h("div", { class: "actions" },
    c.link ? h("button", { class: "btn btn-primary", disabled: env.superseded, onclick: () => env.onLink?.(c.link!) }, str.openDashboard) : null,
    env.canFullscreen && !env.full ? h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onOpen?.() }, str.open) : null,
    h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onAsk?.() }, str.ask),
    h("button", { class: "btn", disabled, onclick: () => env.onRefresh?.() }, str.refresh));
  if (!c.configured) return h("div", { class: env.full ? "full" : "card", "data-view": "backup" }, h("p", { class: "muted small empty" }, str.notSetUp), actions);
  const next = [c.nextRuns.files && `${str.files} ${when(c.nextRuns.files)}`, c.nextRuns.database && `${str.database} ${when(c.nextRuns.database)}`].filter(Boolean).join(" · ");
  return h("div", { class: env.full ? "full" : "card", "data-view": "backup" },
    h("div", { class: "head" },
      h("div", { class: "who" }, h("div", { class: "name" }, str.title), h("div", { class: "role" }, `${c.provider} · ${c.target} · ${str.database} ${c.databaseMode}`)),
      h("span", { class: `chip ${c.enabled ? "chip-success" : ""}`, "data-chip": c.enabled ? "enabled" : "disabled" }, c.enabled ? str.enabled : str.disabled)),
    h("dl", { class: "facts" },
      ...c.ages.flatMap((a) => [
        h("dt", {}, kindLabel(a.kind, str)),
        h("dd", { "data-age": a.kind }, a.lastOkAt ? str.newest(when(a.lastOkAt), a.ageHours ?? 0) : str.none,
          a.stale ? h("span", { class: "chip chip-sm chip-warning" }, str.stale) : null),
      ]),
      ...(next ? [h("dt", {}, str.next), h("dd", {}, next)] : []),
      ...(c.running.length ? [h("dt", {}, str.running), h("dd", {}, c.running.map((k) => kindLabel(k, str)).join(", "))] : []),
      ...(c.missing.length ? [h("dt", {}, str.missing), h("dd", { class: "danger-text", "data-missing": "yes" }, c.missing.join(", "))] : []),
      ...(c.keyProblems.length ? [h("dt", {}, str.keys), h("dd", { class: "danger-text" }, c.keyProblems.join("; "))] : [])),
    c.alerts.length || c.problems.length ? h("div", { class: "small warning-text", "data-alerts": "yes" }, [...c.alerts, ...c.problems].join(" · ")) : null,
    c.runs.length ? h("div", {}, h("div", { class: "section-title" }, str.runs), h("div", { class: "runs" }, ...c.runs.map((r) => runView(r, str)))) : null,
    actions);
}

export function renderView(root: HTMLElement, next: ViewEnv): void {
  env = next;
  const str = stringsFor(next.locale);
  const body = next.error && !next.card
    ? h("div", { class: "card" }, h("p", { class: "danger" }, `${str.error}: ${next.error}`))
    : next.card
      ? backupView(next.card, str)
      : h("div", { class: "card" }, h("div", { class: "sk sk-line" }), h("div", { class: "sk sk-line" }));
  root.replaceChildren(
    ...(next.superseded ? [h("div", { class: "banner" }, str.superseded)] : []),
    ...(next.error && next.card ? [h("p", { class: "danger small" }, next.error)] : []),
    body,
  );
}
