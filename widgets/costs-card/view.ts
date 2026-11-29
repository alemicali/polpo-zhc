/**
 * The costs card's view: DOM from a card (src/server/mcp-costs-card.ts) with no host wiring, so it
 * can be tested in a DOM (ui/tests/mcp-costs-card.test.ts). main.ts connects it to the host.
 *
 *   totals    metered spend; subscriptions (estimated list price, not billed) and compute (estimate) apart
 *   trend     the daily metered spend as bars (compute estimate stacked, lighter)
 *   budget    the monthly budget's bar
 *   top       agents, missions, sources, engines and providers with their share (a plan reads
 *             "subscription", tokens without a price "unpriced": never $0)
 */
import type { CostsCard, CostsCardRow } from "../../src/server/mcp-costs-card.js";
import { costsPeriodLabel } from "../../src/server/mcp-costs-card.js";

export const STRINGS = {
  en: {
    open: "Open", refresh: "Refresh", ask: "Ask about it", title: "Costs", metered: "Metered spend", subscription: "Subscriptions (not billed)",
    compute: "Compute (estimate)", estimate: "est.", budget: "Monthly budget", over: "Over budget", agents: "Agents", missions: "Missions", sources: "Sources",
    engines: "Engines", providers: "Providers", subscriptionShort: "subscription", unpriced: "unpriced", unpricedTile: "Unpriced (cost unknown)",
    trend: "Daily spend", empty: "No spend in this period", error: "Could not load the card", superseded: "There is a newer card for this below",
    ranges: { today: "Today", "7d": "7 days", "30d": "30 days", month: "Month" } as Record<string, string>,
    of: (a: string, b: string) => `${a} of ${b}`, tokens: (n: string) => `${n} tokens`,
    askText: (period: string) => `Where is the money going in Polpo (${period})? What should we cut?`,
  },
  it: {
    open: "Apri", refresh: "Aggiorna", ask: "Chiedi", title: "Costi", metered: "Spesa a consumo", subscription: "Abbonamenti (non fatturati)",
    compute: "Calcolo (stima)", estimate: "stima", budget: "Budget mensile", over: "Budget superato", agents: "Agenti", missions: "Missioni", sources: "Fonti",
    engines: "Motori", providers: "Provider", subscriptionShort: "abbonamento", unpriced: "non prezzato", unpricedTile: "Non prezzato (costo ignoto)",
    trend: "Spesa giornaliera", empty: "Nessuna spesa nel periodo", error: "Non riesco a caricare la scheda", superseded: "C'è una scheda più recente più sotto",
    ranges: { today: "Oggi", "7d": "7 giorni", "30d": "30 giorni", month: "Mese" } as Record<string, string>,
    of: (a: string, b: string) => `${a} di ${b}`, tokens: (n: string) => `${n} token`,
    askText: (period: string) => `Dove vanno i soldi in Polpo (${period})? Cosa possiamo tagliare?`,
  },
};
export type Strings = typeof STRINGS.en;
export const stringsFor = (locale: string | undefined): Strings => ((locale ?? "en").toLowerCase().startsWith("it") ? STRINGS.it : STRINGS.en) as Strings;

export interface ViewEnv {
  card?: CostsCard;
  pending?: boolean;
  error?: string;
  locale?: string;
  full: boolean;
  canFullscreen: boolean;
  busy: boolean;
  superseded: boolean;
  onOpen?: () => void;
  onAsk?: () => void;
  onRefresh?: () => void;
  /** Another period. */
  onRange?: (range: string) => void;
}

let env: ViewEnv = { full: false, canFullscreen: false, busy: false, superseded: false };

type Child = Node | string | false | null | undefined;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false || v === null) continue;
    if (k === "class") el.className = String(v);
    else if (k === "style") el.setAttribute("style", String(v));
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== false && c !== null && c !== undefined) el.append(c);
  return el;
}

export const usd = (v: number): string => (v === 0 ? "$0" : Math.abs(v) < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`);
const pct = (v: number) => `${Math.round(v * 100)}%`;
/** A width or height in % for a bar (0..100). */
const size = (v: number, max: number) => (max > 0 ? Math.max(0, Math.min(100, (v / max) * 100)) : 0).toFixed(1);

function tile(label: string, value: string, sub?: string, cls = ""): HTMLElement {
  return h("div", { class: `tile ${cls}` }, h("div", { class: "muted small" }, label), h("div", { class: "tile-value" }, value), sub ? h("div", { class: "muted small" }, sub) : null);
}

/** A row's value: a plan reads "subscription" with its tokens, tokens without a price "unpriced" — never $0. */
function rowValue(r: CostsCardRow, str: Strings): string {
  const tok = (n: number) => str.tokens(n.toLocaleString(env.locale));
  if (r.billing === "subscription") return `${str.subscriptionShort}${r.subscriptionTokens ? ` · ${tok(r.subscriptionTokens)}` : ""}`;
  if (r.billing === "unpriced") return `${str.unpriced}${r.unpricedTokens ? ` · ${tok(r.unpricedTokens)}` : ""}`;
  return `${usd(r.usd)}${r.share ? ` · ${pct(r.share)}` : ""}`;
}

function rows(title: string, list: CostsCardRow[] | undefined, str: Strings): HTMLElement | null {
  if (!list?.length) return null;
  const max = Math.max(...list.map((r) => r.usd), 0);
  return h("section", {},
    h("div", { class: "section-title" }, title),
    ...list.map((r) => h("div", { class: "cost-row", "data-row": r.label },
      h("div", { class: "cost-row-head" }, h("span", { class: "cost-row-label" }, r.label), h("span", { class: `cost-row-value${r.billing === "subscription" || r.billing === "unpriced" ? " muted" : ""}`, "data-billing": r.billing ?? "metered" }, rowValue(r, str))),
      h("div", { class: "bar" }, h("div", { class: "bar-fill", style: `width:${size(r.usd, max)}%` })))));
}

function trend(c: CostsCard, str: Strings): HTMLElement | null {
  if (c.daily.length < 2) return null;
  const max = Math.max(...c.daily.map((d) => d.meteredUsd + d.computeUsd), 0);
  if (!(max > 0)) return null;
  return h("section", {},
    h("div", { class: "section-title" }, str.trend),
    h("div", { class: "spark", role: "img", "aria-label": `${str.trend}: ${c.daily.map((d) => `${d.date} ${usd(d.meteredUsd)}`).join(", ")}` },
      ...c.daily.map((d) => h("div", { class: "spark-col", title: `${d.date} · ${usd(d.meteredUsd)}${d.computeUsd ? ` + ${usd(d.computeUsd)} ${str.estimate}` : ""}` },
        h("div", { class: "spark-compute", style: `height:${size(d.computeUsd, max)}%` }),
        h("div", { class: "spark-metered", style: `height:${size(d.meteredUsd, max)}%` })))),
    h("div", { class: "spark-axis muted small" }, h("span", {}, c.daily[0]!.date.slice(5)), h("span", {}, c.daily[c.daily.length - 1]!.date.slice(5))));
}

function rangeChips(c: CostsCard, str: Strings): HTMLElement {
  return h("div", { class: "chips" }, ...["today", "7d", "30d", "month"].map((r) =>
    h("button", { class: `chip-btn${c.range === r ? " on" : ""}`, disabled: env.superseded || env.busy, "data-range": r, onclick: () => env.onRange?.(r) }, str.ranges[r] ?? r)));
}

export function costsView(c: CostsCard, str: Strings): HTMLElement {
  const t = c.totals;
  const b = c.budget;
  return h("div", { class: env.full ? "full" : "card", "data-range": c.range },
    h("div", { class: "head" }, h("div", { class: "who" }, h("div", { class: "name" }, str.title), h("div", { class: "role" }, costsPeriodLabel(c)))),
    rangeChips(c, str),
    h("div", { class: "tiles" },
      tile(str.metered, usd(t.meteredUsd), str.tokens(t.tokens.toLocaleString(env.locale))),
      t.subscriptionTokens ? tile(str.subscription, `≈ ${usd(t.subscriptionListUsd)}`, `${str.tokens(t.subscriptionTokens.toLocaleString(env.locale))} · ${str.estimate}`, "tile-muted") : null,
      t.unpricedTokens ? tile(str.unpricedTile, str.tokens(t.unpricedTokens.toLocaleString(env.locale)), undefined, "tile-muted") : null,
      c.computers.length ? tile(str.compute, `≈ ${usd(t.computeEstimateUsd)}`, c.computers.map((x) => `${x.name} ${x.hours} h`).join(", "), "tile-muted") : null),
    b ? h("section", { class: "budget", "data-budget": b.over ? "over" : "ok" },
      h("div", { class: "cost-row-head" }, h("span", { class: "section-title" }, `${str.budget}${b.period ? ` · ${b.period}` : ""}`),
        h("span", { class: b.over ? "danger small" : "small" }, `${str.of(usd(b.spentUsd), usd(b.budgetUsd))} · ${pct(b.used)}${b.over ? ` · ${str.over}` : ""}`)),
      h("div", { class: "bar" }, h("div", { class: `bar-fill${b.over ? " bar-over" : b.used >= (b.thresholds[0] ?? 0.8) ? " bar-warn" : ""}`, style: `width:${size(b.used, 1)}%` }))) : null,
    t.meteredUsd === 0 && !t.subscriptionTokens && !t.computeEstimateUsd ? h("p", { class: "muted empty" }, str.empty) : null,
    trend(c, str),
    rows(str.agents, c.agents, str),
    rows(str.missions, c.missions, str),
    rows(str.engines, c.engines, str),
    rows(str.providers, c.providers, str),
    rows(str.sources, c.sources, str),
    c.notes.length ? h("ul", { class: "notes muted small" }, ...c.notes.map((n) => h("li", {}, n))) : null,
    h("div", { class: "actions" },
      env.canFullscreen && !env.full ? h("button", { class: "btn btn-primary", disabled: env.superseded, onclick: () => env.onOpen?.() }, str.open) : null,
      h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onAsk?.() }, str.ask),
      h("button", { class: "btn", disabled: env.superseded || env.busy, onclick: () => env.onRefresh?.() }, str.refresh)));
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
    env.card?.kind === "costs" ? costsView(env.card, str) : "",
    env.card && env.error ? h("p", { class: "danger small" }, env.error) : "",
  );
}
