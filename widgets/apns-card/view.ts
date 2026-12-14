/**
 * The native iOS push card's view: DOM from a card (src/server/mcp-apns-card.ts) and a test push's
 * result, with no host wiring, so it can be tested in a DOM. main.ts connects it to the MCP host.
 */
import { apnsDeadAnswer, type ApnsCard, type ApnsTestOutput } from "../../src/server/mcp-apns-card.js";

const HINTS_EN: Record<string, string> = {
  BadDeviceToken: "The token is for the other environment (sandbox / production) or no longer valid.",
  Unregistered: "The app was removed from the device or its notifications were turned off.",
  DeviceTokenNotForTopic: "The token belongs to another app (bundle id).",
  TopicDisallowed: "The key may not send to this bundle id.",
  InvalidProviderToken: "Apple refused the key: check APNS_KEY_ID and APNS_TEAM_ID.",
  ExpiredProviderToken: "Apple refused the key: check APNS_KEY_ID and APNS_TEAM_ID.",
  TooManyRequests: "Too many pushes to this device: try again later.",
};
const HINTS_IT: Record<string, string> = {
  BadDeviceToken: "Il token è dell'altro ambiente (sandbox / production) o non è più valido.",
  Unregistered: "L'app è stata rimossa dal dispositivo o le sue notifiche sono state disattivate.",
  DeviceTokenNotForTopic: "Il token è di un'altra app (bundle id).",
  TopicDisallowed: "La chiave non può inviare a questo bundle id.",
  InvalidProviderToken: "Apple ha rifiutato la chiave: controlla APNS_KEY_ID e APNS_TEAM_ID.",
  ExpiredProviderToken: "Apple ha rifiutato la chiave: controlla APNS_KEY_ID e APNS_TEAM_ID.",
  TooManyRequests: "Troppe notifiche a questo dispositivo: riprova più tardi.",
};

export const STRINGS = {
  en: {
    title: "Native iOS push", refresh: "Read again", ask: "Ask about it", openDashboard: "Open in the dashboard", open: "Open", sendTest: "Send a test push",
    configured: "Configured", notConfigured: "Not configured", expoApp: "Expo app", keyId: "Key id", teamId: "Team id", missing: "Missing",
    devices: "iOS devices", activeOf: (a: number, t: number) => `${a} active of ${t}`, sandbox: "Sandbox", production: "Production",
    liveActivities: "Live Activities", liveText: (u: number, f: number, s: number) => `${u} running on ${f} task${f === 1 ? "" : "s"} · ${s} push-to-start`,
    expoDevices: "Expo app devices", noExpoSdk: "Expo SDK missing on the server",
    setupHint: "The server needs APNS_KEY_PATH (or APNS_KEY), APNS_KEY_ID and APNS_TEAM_ID (see docs/mobile-push.md).",
    noDevices: "No iOS device yet: sign in to this instance from the iOS app and allow notifications.",
    test: "Test push", testSummary: (s: number, f: number, r: number) => `${s} sent · ${f} failed${r ? ` · ${r} removed` : ""}`,
    delivered: "Delivered to APNs", removed: "Removed", noResults: "No device answered.", testFailed: "The test push failed",
    error: "Could not load the card", superseded: "There is a newer card for this below",
    askText: "Do iPhone notifications work? Is APNs set up correctly?",
    askFailedText: "The APNs test push failed on some devices: why, and how do I fix it?",
    hints: HINTS_EN,
  },
  it: {
    title: "Notifiche iOS native", refresh: "Rileggi", ask: "Chiedi", openDashboard: "Apri nella dashboard", open: "Apri", sendTest: "Invia una notifica di prova",
    configured: "Configurato", notConfigured: "Non configurato", expoApp: "App Expo", keyId: "Key id", teamId: "Team id", missing: "Mancano",
    devices: "Dispositivi iOS", activeOf: (a: number, t: number) => `${a} attivi su ${t}`, sandbox: "Sandbox", production: "Production",
    liveActivities: "Live Activity", liveText: (u: number, f: number, s: number) => `${u} in corso su ${f} task · ${s} push-to-start`,
    expoDevices: "Dispositivi app Expo", noExpoSdk: "SDK Expo mancante sul server",
    setupHint: "Il server ha bisogno di APNS_KEY_PATH (o APNS_KEY), APNS_KEY_ID e APNS_TEAM_ID (vedi docs/mobile-push.md).",
    noDevices: "Ancora nessun dispositivo iOS: accedi a questa istanza dall'app iOS e consenti le notifiche.",
    test: "Notifica di prova", testSummary: (s: number, f: number, r: number) => `${s} inviate · ${f} fallite${r ? ` · ${r} rimossi` : ""}`,
    delivered: "Consegnata ad APNs", removed: "Rimosso", noResults: "Nessun dispositivo ha risposto.", testFailed: "La notifica di prova non è partita",
    error: "Non riesco a caricare la scheda", superseded: "C'è una scheda più recente più sotto",
    askText: "Le notifiche su iPhone funzionano? APNs è configurato bene?",
    askFailedText: "La notifica di prova APNs è fallita su alcuni dispositivi: perché, e come lo risolvo?",
    hints: HINTS_IT,
  },
};
export type Strings = typeof STRINGS.en;
export const stringsFor = (locale: string | undefined): Strings => ((locale ?? "en").toLowerCase().startsWith("it") ? STRINGS.it : STRINGS.en) as Strings;

export interface ViewEnv {
  card?: ApnsCard;
  /** The latest test push's result (from the card's button or polpo_apns_test). */
  test?: ApnsTestOutput & { at?: string };
  testError?: string;
  error?: string;
  locale?: string;
  full: boolean;
  canFullscreen: boolean;
  busy: boolean;
  superseded: boolean;
  onOpen?: () => void;
  onAsk?: () => void;
  onRefresh?: () => void;
  onTest?: () => void;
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
  return new Intl.DateTimeFormat(env.locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(d);
}

function kpi(label: string, value: string, attr: string): HTMLElement {
  return h("div", { class: "kpi", "data-kpi": attr }, h("div", { class: "kpi-n" }, value), h("div", { class: "muted small" }, label));
}

type TestRow = ApnsTestOutput["results"][number];

function resultView(r: TestRow, str: Strings): HTMLElement {
  const dead = !r.ok && apnsDeadAnswer(r.status, r.reason);
  const hint = r.reason ? str.hints[r.reason] : undefined;
  return h("div", { class: "row", "data-result": r.device_id },
    h("div", { class: "row-main" },
      h("div", { class: "small" }, r.device_id, " ", h("span", { class: "chip chip-sm" }, r.environment)),
      h("div", { class: "muted small mono" }, r.token),
      hint ? h("div", { class: "small danger-text", "data-hint": r.reason }, hint) : null),
    h("div", { class: "row-actions" },
      dead ? h("span", { class: "chip chip-sm chip-warning", "data-removed": "yes" }, str.removed) : null,
      h("span", { class: `chip chip-sm ${r.ok ? "chip-success" : "chip-danger"}`, "data-status": String(r.status) },
        r.ok ? str.delivered : `${r.status}${r.reason ? ` ${r.reason}` : ""}`)));
}

function testView(str: Strings): HTMLElement | null {
  const t = env.test;
  if (!t && !env.testError) return null;
  return h("div", { "data-test": "yes" },
    h("div", { class: "section-title" }, str.test, t?.at ? ` · ${when(t.at)}` : ""),
    env.testError ? h("div", { class: "small danger-text", "data-test-error": "yes" }, `${str.testFailed}: ${env.testError}`) : null,
    t ? h("div", { class: `small ${t.failed ? "danger-text" : ""}`, "data-test-summary": "yes" }, str.testSummary(t.sent, t.failed, t.removed)) : null,
    t ? (t.results.length ? h("div", { class: "results" }, ...t.results.map((r) => resultView(r, str))) : h("p", { class: "muted small" }, str.noResults)) : null);
}

function actions(c: ApnsCard | undefined, str: Strings): HTMLElement {
  const canTest = !!c && c.configured && c.devices.active > 0;
  return h("div", { class: "actions" },
    c?.link ? h("button", { class: "btn btn-primary", disabled: env.superseded, onclick: () => env.onLink?.(c.link!) }, str.openDashboard) : null,
    env.canFullscreen && !env.full ? h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onOpen?.() }, str.open) : null,
    h("button", { class: "btn", "data-action": "test", disabled: env.superseded || env.busy || !canTest, onclick: () => env.onTest?.() }, str.sendTest),
    h("button", { class: "btn", disabled: env.superseded, onclick: () => env.onAsk?.() }, str.ask),
    h("button", { class: "btn", disabled: env.superseded || env.busy, onclick: () => env.onRefresh?.() }, str.refresh));
}

export function apnsView(c: ApnsCard, str: Strings): HTMLElement {
  const hint = !c.configured ? str.setupHint : c.devices.active === 0 ? str.noDevices : undefined;
  return h("div", { class: env.full ? "full" : "card", "data-view": "apns" },
    h("div", { class: "head" },
      h("div", { class: "who" }, h("div", { class: "name" }, str.title), h("div", { class: "role mono" }, `${c.bundleId} · ${str.expoApp} ${c.expoBundleId}`)),
      h("span", { class: `chip ${c.configured ? "chip-success" : "chip-warning"}`, "data-chip": c.configured ? "configured" : "not-configured" },
        c.configured ? str.configured : str.notConfigured)),
    h("dl", { class: "facts" },
      ...(c.keyId ? [h("dt", {}, str.keyId), h("dd", { class: "mono" }, c.keyId)] : []),
      ...(c.teamId ? [h("dt", {}, str.teamId), h("dd", { class: "mono" }, c.teamId)] : []),
      ...(c.missing.length ? [h("dt", {}, str.missing), h("dd", { class: "danger-text mono", "data-missing": "yes" }, c.missing.join(", "))] : [])),
    h("div", {},
      h("div", { class: "section-title" }, str.devices),
      h("div", { class: "kpis" },
        kpi(str.activeOf(c.devices.active, c.devices.total), String(c.devices.active), "active"),
        kpi(str.sandbox, String(c.devices.sandbox), "sandbox"),
        kpi(str.production, String(c.devices.production), "production"))),
    h("dl", { class: "facts" },
      h("dt", {}, str.liveActivities),
      h("dd", { "data-live": "yes" }, str.liveText(c.liveActivities.update, c.liveActivities.followedTasks, c.liveActivities.start)),
      ...(c.expo ? [
        h("dt", {}, str.expoDevices),
        h("dd", { "data-expo": "yes" }, str.activeOf(c.expo.active, c.expo.total),
          c.expo.sdkAvailable ? null : h("span", { class: "chip chip-sm chip-warning" }, str.noExpoSdk)),
      ] : [])),
    hint ? h("div", { class: "small warning-text", "data-hint": "setup" }, hint) : null,
    testView(str),
    actions(c, str));
}

export function renderView(root: HTMLElement, next: ViewEnv): void {
  env = next;
  const str = stringsFor(next.locale);
  const body = next.card
    ? apnsView(next.card, str)
    : next.test || next.testError
      // polpo_apns_test's result before the status has loaded (or when it could not)
      ? h("div", { class: "card", "data-view": "apns" }, h("div", { class: "name" }, str.title), testView(str), actions(undefined, str))
      : next.error
        ? h("div", { class: "card" }, h("p", { class: "danger" }, `${str.error}: ${next.error}`))
        : h("div", { class: "card" }, h("div", { class: "sk sk-line" }), h("div", { class: "sk sk-line" }));
  root.replaceChildren(
    ...(next.superseded ? [h("div", { class: "banner" }, str.superseded)] : []),
    ...(next.error && (next.card || next.test) ? [h("p", { class: "danger small" }, next.error)] : []),
    body,
  );
}
