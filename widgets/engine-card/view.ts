/**
 * The engines card's view: DOM from a card (src/server/mcp-engine-card.ts) with no host wiring, so
 * it can be tested in a DOM. main.ts connects it to the MCP host.
 *
 * Profiles: harness, gateway, model, effort, who uses it, unhealthy (the reason) or disabled (its paused tasks).
 * Gateways: kind, the key's vault status, this month's budget (a bar; held when a hold-new level is reached).
 */
import type { EngineCard } from "../../src/server/mcp-engine-card.js";

export const STRINGS = {
  en: {
    profiles: "Engine profiles", gateways: "Gateways", refresh: "Refresh", ask: "Ask about it", openDashboard: "Open in the dashboard", all: "Show all", open: "Open",
    def: "default", derived: "derived", unhealthy: "Unhealthy", disabled: "Disabled", paused: (n: number) => `${n} paused tasks`, agents: "Agents", missions: (n: number) => `${n} missions`, tasks: (n: number) => `${n} open tasks`,
    key: { present: "key in the vault", missing: "key missing", unchecked: "key: Polpo's section" } as Record<string, string>,
    budget: (s: string, m: string, p: number) => `${s} of ${m} this month (${p}%)`, held: "New runs wait", none: "No engine profiles yet.",
    error: "Could not load the card", superseded: "There is a newer card for this below",
    askText: "Which engine profiles and gateways do we have, and how are the gateway budgets going?",
  },
  it: {
    profiles: "Profili motore", gateways: "Gateway", refresh: "Aggiorna", ask: "Chiedi", openDashboard: "Apri nella dashboard", all: "Mostra tutti", open: "Apri",
    def: "predefinito", derived: "derivato", unhealthy: "Non sano", disabled: "Disattivato", paused: (n: number) => `${n} task in pausa`, agents: "Agenti", missions: (n: number) => `${n} missioni`, tasks: (n: number) => `${n} task aperti`,
    key: { present: "chiave nel vault", missing: "chiave mancante", unchecked: "chiave: sezione di Polpo" } as Record<string, string>,
    budget: (s: string, m: string, p: number) => `${s} di ${m} questo mese (${p}%)`, held: "I nuovi task aspettano", none: "Nessun profilo motore.",
    error: "Non riesco a caricare la scheda", superseded: "C'è una scheda più recente più sotto",
    askText: "Quali profili motore e gateway abbiamo, e come vanno i budget dei gateway?",
  },
};
export type Strings = typeof STRINGS.en;
export const stringsFor = (locale: string | undefined): Strings => ((locale ?? "en").toLowerCase().startsWith("it") ? STRINGS.it : STRINGS.en) as Strings;

export interface ViewEnv {
  card?: EngineCard;
  pending?: boolean;
  error?: string;
  locale?: string;
  full: boolean;
  canFullscreen: boolean;
  busy: boolean;
  superseded: boolean;
  onOpen?: () => void;
  onAsk?: () => void;
  onRefresh?: (all?: boolean) => void;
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

const HARNESS: Record<string, string> = { polpo: "Polpo", "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode", cli: "CLI" };
const usd = (n: number, locale?: string) => new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(n);

export function engineView(c: EngineCard, str: Strings): HTMLElement {
  const disabled = env.superseded || env.busy;
  return h("div", { class: env.full ? "full" : "card", "data-view": "engines" },
    h("div", { class: "section-title" }, str.profiles),
    c.profiles.length ? h("div", { class: "requests" }, ...c.profiles.map((p) => h("div", { class: "row", "data-profile": p.id, "data-disabled": p.disabled ? "yes" : undefined },
      h("div", { class: "row-main" },
        h("div", { class: "name" }, p.label ?? p.id, p.label ? h("span", { class: "muted mono small" }, ` ${p.id}`) : null),
        h("div", { class: "muted small" }, [HARNESS[p.harness] ?? p.harness, p.gateway, p.model, p.effort ? `effort ${p.effort}` : ""].filter(Boolean).join(" · ")),
        p.agents.length ? h("div", { class: "small" }, `${str.agents}: ${p.agents.join(", ")}`) : null,
        p.problem ? h("div", { class: "small danger-text" }, `${str.unhealthy} · ${p.problem}`) : null),
      h("span", { class: "chips" },
        p.disabled ? h("span", { class: "chip chip-sm chip-warning", "data-chip": "disabled" }, str.disabled) : null,
        p.pausedTasks ? h("span", { class: "chip chip-sm" }, str.paused(p.pausedTasks)) : null,
        p.isDefault ? h("span", { class: "chip chip-sm chip-info" }, str.def) : null,
        p.derived ? h("span", { class: "chip chip-sm" }, str.derived) : null,
        p.missions ? h("span", { class: "chip chip-sm" }, str.missions(p.missions)) : null,
        p.tasks ? h("span", { class: "chip chip-sm" }, str.tasks(p.tasks)) : null))))
      : h("p", { class: "muted small empty" }, str.none),
    h("div", { class: "section-title gap" }, str.gateways),
    h("div", { class: "requests" }, ...c.gateways.map((g) => h("div", { class: "row", "data-gateway": g.id },
      h("div", { class: "row-main" },
        h("div", { class: "name" }, g.label ?? g.id, g.label ? h("span", { class: "muted mono small" }, ` ${g.id}`) : null),
        h("div", { class: "muted small" }, [g.kind, g.provider, g.derived ? `${str.derived} (${g.source})` : ""].filter(Boolean).join(" · ")),
        g.budget ? h("div", { class: "budget", "data-held": g.budget.holdsNew ? "yes" : "no" },
          h("div", { class: "bar" }, h("div", { class: `bar-fill ${g.budget.holdsNew ? "fill-danger" : g.budget.percent >= 80 ? "fill-warning" : ""}`, style: `width: ${Math.min(100, g.budget.percent)}%` })),
          h("div", { class: "small" }, str.budget(usd(g.budget.spentUsd, env.locale), usd(g.budget.monthlyUsd, env.locale), g.budget.percent), g.budget.holdsNew ? h("strong", { class: "danger-text" }, ` · ${str.held}`) : null)) : null),
      h("span", { class: "chips" },
        g.credential ? h("span", { class: `chip chip-sm ${g.credential.status === "missing" ? "chip-danger" : g.credential.status === "present" ? "chip-success" : ""}`, "data-key": g.credential.status }, str.key[g.credential.status] ?? g.credential.status) : null)))),
    h("div", { class: "actions" },
      c.link ? h("button", { class: "btn btn-primary", disabled: env.superseded, onclick: () => env.onLink?.(c.link!) }, str.openDashboard) : null,
      env.canFullscreen && !env.full ? h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onOpen?.() }, str.open) : null,
      h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onAsk?.() }, str.ask),
      h("button", { class: "btn", disabled, onclick: () => env.onRefresh?.(true) }, str.all),
      h("button", { class: "btn", disabled, onclick: () => env.onRefresh?.() }, str.refresh)));
}

export function renderView(root: HTMLElement, next: ViewEnv): void {
  env = next;
  const str = stringsFor(next.locale);
  const body = next.error && !next.card
    ? h("div", { class: "card" }, h("p", { class: "danger" }, `${str.error}: ${next.error}`))
    : next.card
      ? engineView(next.card, str)
      : h("div", { class: "card" }, h("div", { class: "sk sk-line" }), h("div", { class: "sk sk-line" }));
  root.replaceChildren(
    ...(next.superseded ? [h("div", { class: "banner" }, str.superseded)] : []),
    ...(next.error && next.card ? [h("p", { class: "danger small" }, next.error)] : []),
    body,
  );
}
