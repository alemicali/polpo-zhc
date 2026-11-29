/**
 * The computer image card's view: DOM from a card (src/server/mcp-computer-image-card.ts) with no
 * host wiring, so it can be tested in a DOM. main.ts connects it to the MCP host.
 *
 * List: each image with production, draft changes and production's builds; one opens.
 * Image: what it is for, the layers with why each item is there, the draft's changes, the versions,
 * production's build per provider with Build (where this instance can build and it is not ready).
 */
import type { ComputerImageCard, ComputerImageDetailCard, ComputerImageListCard } from "../../src/server/mcp-computer-image-card.js";

export const STRINGS = {
  en: {
    open: "Open", refresh: "Refresh", ask: "Ask about it", openDashboard: "Open in the dashboard", back: "All images", build: "Build", rebuild: "Rebuild",
    production: "Production", notPublished: "Not published yet", draftChanges: "Draft has changes", noDraft: "No draft changes", wouldPublish: (v: string) => `would publish ${v}`,
    stale: "Production was rolled back since the draft started", versions: "Versions", builds: (v: string) => `Builds of ${v}`, layers: "What it adds to the Polpo runner",
    base: "Always included: the Polpo runner (Chrome, desktop, rclone, Tailscale, node, pnpm)", none: "No computer images yet.", empty: "No extra layers",
    status: { none: "Not built", queued: "Queued", building: "Building", ready: "Ready", failed: "Failed" } as Record<string, string>,
    unavailable: "Not available on this instance", layer: { apt: "apt", pip: "pip", npm: "npm", rootSteps: "Steps (root)", userSteps: "Steps (user)" } as Record<string, string>,
    error: "Could not load the card", superseded: "There is a newer card for this below",
    askAbout: (name: string) => `What does the computer image "${name}" contain, and is it ready on our provider?`,
    askAll: "Which computer images do we have, and which are ready on our provider?",
  },
  it: {
    open: "Apri", refresh: "Aggiorna", ask: "Chiedi", openDashboard: "Apri nella dashboard", back: "Tutte le immagini", build: "Crea", rebuild: "Ricrea",
    production: "Produzione", notPublished: "Non ancora pubblicata", draftChanges: "Bozza con modifiche", noDraft: "Nessuna modifica in bozza", wouldPublish: (v: string) => `pubblicherebbe ${v}`,
    stale: "La produzione è tornata indietro dopo l'inizio della bozza", versions: "Versioni", builds: (v: string) => `Build della ${v}`, layers: "Cosa aggiunge al runner di Polpo",
    base: "Sempre incluso: il runner di Polpo (Chrome, desktop, rclone, Tailscale, node, pnpm)", none: "Nessuna immagine per i computer.", empty: "Nessun livello in più",
    status: { none: "Non creata", queued: "In coda", building: "In costruzione", ready: "Pronta", failed: "Fallita" } as Record<string, string>,
    unavailable: "Non disponibile su questa istanza", layer: { apt: "apt", pip: "pip", npm: "npm", rootSteps: "Passi (root)", userSteps: "Passi (utente)" } as Record<string, string>,
    error: "Non riesco a caricare la scheda", superseded: "C'è una scheda più recente più sotto",
    askAbout: (name: string) => `Cosa contiene l'immagine "${name}" e la build è pronta sul nostro provider?`,
    askAll: "Quali immagini per i computer abbiamo e quali sono pronte sul nostro provider?",
  },
};
export type Strings = typeof STRINGS.en;
export const stringsFor = (locale: string | undefined): Strings => ((locale ?? "en").toLowerCase().startsWith("it") ? STRINGS.it : STRINGS.en) as Strings;

export interface ViewEnv {
  card?: ComputerImageCard;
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
  onShow?: (id?: string) => void;
  onBuild?: (target: string) => void;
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

const when = (iso: string | undefined, locale: string | undefined) => (iso ? new Date(iso).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" }) : "");
const tone = (st: string) => (st === "ready" ? "success" : st === "failed" ? "danger" : st === "building" || st === "queued" ? "info" : "neutral");

function actions(str: Strings, link: string | undefined): HTMLElement {
  const disabled = env.superseded || env.busy;
  return h("div", { class: "actions" },
    link ? h("button", { class: "btn btn-primary", disabled: env.superseded, onclick: () => env.onLink?.(link) }, str.openDashboard) : null,
    env.canFullscreen && !env.full ? h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onOpen?.() }, str.open) : null,
    h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onAsk?.() }, str.ask),
    h("button", { class: "btn", disabled, onclick: () => env.onRefresh?.() }, str.refresh));
}

export function listView(c: ComputerImageListCard, str: Strings): HTMLElement {
  return h("div", { class: env.full ? "full" : "card", "data-view": "list" },
    c.images.length ? h("div", { class: "requests" }, ...c.images.map((x) => h("div", { class: "row", "data-image": x.id },
      h("div", { class: "row-main" },
        h("button", { class: "link-btn", disabled: env.superseded || env.busy, onclick: () => env.onShow?.(x.id) }, x.name),
        h("div", { class: "muted small" }, x.description)),
      h("span", { class: "chips" },
        h("span", { class: "chip chip-sm" }, x.production ?? str.notPublished),
        x.hasChanges ? h("span", { class: "chip chip-sm chip-warning" }, str.draftChanges) : null,
        ...Object.entries(x.builds).map(([t, s]) => h("span", { class: `chip chip-sm chip-${tone(s)}`, "data-build": t }, `${t} · ${str.status[s] ?? s}`))))))
      : h("p", { class: "muted small empty" }, str.none),
    actions(str, c.link));
}

export function detailView(c: ComputerImageDetailCard, str: Strings): HTMLElement {
  const x = c.image;
  const layers = (["apt", "pip", "npm"] as const).filter((l) => x.layers[l].length).map((l) => h("div", { class: "layer", "data-layer": l },
    h("div", { class: "section-title" }, str.layer[l] ?? l),
    ...x.layers[l].map((p) => h("div", { class: "small item" }, h("span", { class: "mono" }, p.name), h("span", { class: "muted" }, ` — ${p.why}`)))));
  const steps = (["rootSteps", "userSteps"] as const).filter((l) => x.layers[l].length).map((l) => h("div", { class: "layer", "data-layer": l },
    h("div", { class: "section-title" }, str.layer[l] ?? l),
    ...x.layers[l].map((s) => h("div", { class: "small item" }, h("pre", { class: "code" }, s.run), h("span", { class: "muted" }, s.why)))));
  return h("div", { class: env.full ? "full" : "card", "data-view": "image", "data-image": x.id },
    h("div", { class: "head" },
      h("div", { class: "who" }, h("div", { class: "name" }, x.name), h("div", { class: "role" }, x.id)),
      h("span", { class: `chip ${x.production ? "chip-success" : ""}`, "data-production": x.production ?? "" }, x.production ? `${str.production} ${x.production}` : str.notPublished)),
    h("p", { class: "prose" }, x.description),
    h("p", { class: "muted small", "data-draft": x.draft.hasChanges ? "changes" : "clean" },
      x.draft.hasChanges ? `${str.draftChanges}: ${x.draft.summary ?? ""}${x.draft.nextVersion ? ` (${str.wouldPublish(x.draft.nextVersion)})` : ""}` : str.noDraft),
    x.draft.stale ? h("p", { class: "small warning-text" }, str.stale) : null,
    x.production ? h("section", {}, h("div", { class: "section-title" }, str.builds(x.production)), h("div", { class: "requests" }, ...c.builds.map((b) => h("div", { class: "row", "data-target": b.target },
      h("div", { class: "row-main" },
        h("div", { class: "small" }, h("strong", {}, b.label), b.providerName ? h("span", { class: "muted mono" }, ` ${b.providerName}`) : null),
        b.error ? h("div", { class: "small danger-text" }, b.error) : null,
        !b.available ? h("div", { class: "muted small" }, `${str.unavailable}${b.reason ? `: ${b.reason}` : ""}`) : b.at ? h("div", { class: "muted small" }, when(b.at, env.locale)) : null),
      h("span", { class: "row-actions" },
        h("span", { class: `chip chip-sm chip-${tone(b.status)}`, "data-status": b.status }, str.status[b.status] ?? b.status),
        b.available && b.status !== "queued" && b.status !== "building"
          ? h("button", { class: "btn", "data-action": "build", disabled: env.superseded || env.busy, onclick: () => env.onBuild?.(b.target) }, b.status === "ready" ? str.rebuild : str.build)
          : null))))) : null,
    h("section", {}, h("div", { class: "section-title" }, str.layers), h("p", { class: "muted small" }, str.base),
      ...(layers.length || steps.length ? [...layers, ...steps] : [h("p", { class: "muted small" }, str.empty)])),
    c.versions.length && (env.full || c.versions.length <= 3) ? h("section", {}, h("div", { class: "section-title" }, str.versions),
      ...c.versions.map((v) => h("div", { class: "small", "data-version": v.semver }, h("strong", {}, v.semver), h("span", { class: "muted" }, ` · ${when(v.createdAt, env.locale)} · ${v.author}${v.note ? ` — ${v.note}` : ""}`)))) : null,
    h("div", { class: "actions" }, h("button", { class: "btn", disabled: env.superseded || env.busy, onclick: () => env.onShow?.(undefined) }, str.back)),
    actions(str, c.link));
}

export function renderView(root: HTMLElement, next: ViewEnv): void {
  env = next;
  const str = stringsFor(next.locale);
  const body = next.error && !next.card
    ? h("div", { class: "card" }, h("p", { class: "danger" }, `${str.error}: ${next.error}`))
    : next.card
      ? next.card.kind === "computer-image" ? detailView(next.card, str) : listView(next.card, str)
      : h("div", { class: "card" }, h("div", { class: "sk sk-line" }), h("div", { class: "sk sk-line" }));
  root.replaceChildren(
    ...(next.superseded ? [h("div", { class: "banner" }, str.superseded)] : []),
    ...(next.error && next.card ? [h("p", { class: "danger small" }, next.error)] : []),
    body,
  );
}
