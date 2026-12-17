/**
 * The connector-connect card's view: DOM from a card (src/server/mcp-connector-connect-card.ts) with
 * no host wiring, so it can be tested in a DOM. main.ts connects it to the MCP host.
 */
import type { ConnectorConnectCard } from "../../src/server/mcp-connector-connect-card.js";

export const STRINGS = {
  en: {
    connected: "Connected", signIn: "Sign in", setup: "Set up", perIdentity: "Per account", failed: "Not connected",
    tools: (n: number) => `${n} tools available`, signInHint: "Open the link, sign in and allow it; then check again.",
    setupHint: "It needs a token or an app: finish it in the dashboard.", perIdentityHint: "Each account signs in on its own, from the dashboard.",
    signInBtn: (name: string) => `Sign in to ${name}`, openSetup: "Open in the dashboard", check: "Check again",
    error: "Could not load the card", superseded: "There is a newer card for this below",
  },
  it: {
    connected: "Collegato", signIn: "Accedi", setup: "Da configurare", perIdentity: "Per account", failed: "Non collegato",
    tools: (n: number) => `${n} strumenti disponibili`, signInHint: "Apri il link, accedi e consenti; poi ricontrolla.",
    setupHint: "Serve un token o un'app: completa nella dashboard.", perIdentityHint: "Ogni account accede per conto suo, dalla dashboard.",
    signInBtn: (name: string) => `Accedi a ${name}`, openSetup: "Apri nella dashboard", check: "Ricontrolla",
    error: "Non riesco a caricare la scheda", superseded: "C'è una scheda più recente più sotto",
  },
};
export type Strings = typeof STRINGS.en;
export const stringsFor = (locale: string | undefined): Strings => ((locale ?? "en").toLowerCase().startsWith("it") ? STRINGS.it : STRINGS.en) as Strings;

export interface ViewEnv {
  card?: ConnectorConnectCard;
  error?: string;
  locale?: string;
  busy: boolean;
  superseded: boolean;
  onRefresh?: () => void;
  onLink?: (url: string) => void;
}

let env: ViewEnv = { busy: false, superseded: false };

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

export function connectView(c: ConnectorConnectCard, str: Strings): HTMLElement {
  const chip = c.state === "connected" ? ["chip-success", str.connected] : c.state === "sign_in" ? ["chip-warning", str.signIn]
    : c.state === "per_identity" ? ["chip-info", str.perIdentity] : c.state === "setup" ? ["chip-warning", str.setup] : ["chip-danger", str.failed];
  const hint = c.state === "connected" ? (c.toolCount !== undefined ? str.tools(c.toolCount) : null)
    : c.state === "sign_in" ? str.signInHint : c.state === "per_identity" ? str.perIdentityHint : str.setupHint;
  const off = env.superseded;
  return h("div", { class: "card", "data-view": "connector-connect", "data-state": c.state },
    h("div", { class: "head" },
      h("div", { class: "who" }, h("div", { class: "name" }, c.name), h("div", { class: "role" }, c.id)),
      h("span", { class: `chip ${chip[0]}` }, chip[1])),
    hint ? h("p", { class: "muted small", style: "margin:0" }, hint) : null,
    c.error ? h("p", { class: "small danger-text", style: "margin:0" }, c.error) : null,
    h("div", { class: "actions" },
      c.state === "sign_in" && c.authorizationUrl ? h("button", { class: "btn btn-primary", disabled: off, onclick: () => env.onLink?.(c.authorizationUrl!) }, str.signInBtn(c.name)) : null,
      c.state !== "connected" && c.state !== "sign_in" && c.setupUrl ? h("button", { class: "btn btn-primary", disabled: off, onclick: () => env.onLink?.(c.setupUrl!) }, str.openSetup) : null,
      h("button", { class: "btn", disabled: off || env.busy, onclick: () => env.onRefresh?.() }, str.check)));
}

export function renderView(root: HTMLElement, next: ViewEnv): void {
  env = next;
  const str = stringsFor(next.locale);
  const body = next.error && !next.card
    ? h("div", { class: "card" }, h("p", { class: "danger" }, `${str.error}: ${next.error}`))
    : next.card ? connectView(next.card, str)
      : h("div", { class: "card" }, h("div", { class: "sk sk-line" }), h("div", { class: "sk sk-line" }));
  root.replaceChildren(
    ...(next.superseded ? [h("div", { class: "banner" }, str.superseded)] : []),
    ...(next.error && next.card ? [h("p", { class: "danger small" }, next.error)] : []),
    body,
  );
}
