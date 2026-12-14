/**
 * The native iOS push (APNs) card (MCP App, widgets/apns-card): whether APNs is set up for the Mobile
 * app channel (expo-push) or which settings are missing (only whether they are set, never the key),
 * the bundle ids, key id and team id, the iOS devices by environment, the Live Activity tokens, the
 * Expo app's devices and, after a test push, what Apple answered for each device — built from
 * GET /api/v1/apns/status, GET /api/v1/expo-push/status and polpo_apns_test's result. The text form
 * is what hosts without apps (and the model) read. No dependencies: the widget imports it too.
 */
import type { CardAppearance } from "./mcp-server/card-appearance.js";

/** GET /api/v1/apns/status. */
export interface ApnsStatusView {
  configured: boolean;
  missing: string[];
  bundleId: string;
  expoBundleId: string;
  keyId?: string;
  teamId?: string;
  tokens: number;
  active: number;
  environments: { sandbox: number; production: number };
  liveActivities: { start: number; update: number; followedTasks: number };
}

/** POST /api/v1/apns/test. */
export interface ApnsTestReportView {
  sent: number;
  failed: number;
  removed: number;
  results: Array<{ token: string; deviceId: string; environment: string; status: number; ok: boolean; reason?: string }>;
}

/** GET /api/v1/expo-push/status. */
export interface ExpoStatusView { tokens: number; active: number; expoSdkAvailable: boolean }

/** polpo_apns_test's structured result: what APNs answered per device (masked tokens). */
export interface ApnsTestOutput {
  sent: number;
  failed: number;
  removed: number;
  results: Array<{ token: string; device_id: string; environment: string; status: number; ok: boolean; reason?: string }>;
}

export interface ApnsCard {
  kind: "apns";
  key: { createdAt: number; seq: number };
  generatedAt: string;
  configured: boolean;
  missing: string[];
  bundleId: string;
  expoBundleId: string;
  keyId?: string;
  teamId?: string;
  devices: { total: number; active: number; sandbox: number; production: number };
  liveActivities: { start: number; update: number; followedTasks: number };
  expo?: { total: number; active: number; sdkAvailable: boolean };
  /** The latest test push sent from the card (or by polpo_apns_test), with when it went out. */
  test?: ApnsTestOutput & { at?: string };
  link?: string;
  appearance?: CardAppearance;
}

export function buildApnsCard(s: { status: ApnsStatusView; expo?: ExpoStatusView; key: ApnsCard["key"]; link?: string; test?: ApnsCard["test"] }): ApnsCard {
  const st = s.status;
  return {
    kind: "apns", key: s.key, generatedAt: new Date().toISOString(),
    configured: st.configured, missing: st.missing, bundleId: st.bundleId, expoBundleId: st.expoBundleId,
    ...(st.keyId ? { keyId: st.keyId } : {}), ...(st.teamId ? { teamId: st.teamId } : {}),
    devices: { total: st.tokens, active: st.active, sandbox: st.environments.sandbox, production: st.environments.production },
    liveActivities: { ...st.liveActivities },
    ...(s.expo ? { expo: { total: s.expo.tokens, active: s.expo.active, sdkAvailable: s.expo.expoSdkAvailable } } : {}),
    ...(s.test ? { test: s.test } : {}),
    ...(s.link ? { link: s.link } : {}),
  };
}

/** polpo_apns_test's result as the card reads it, or undefined when it is something else. */
export function apnsTestFromOutput(v: unknown): ApnsTestOutput | undefined {
  const o = v as Partial<ApnsTestOutput> | null | undefined;
  if (!o || typeof o !== "object" || (o as { kind?: unknown }).kind !== undefined) return undefined;
  if (typeof o.sent !== "number" || typeof o.failed !== "number" || !Array.isArray(o.results)) return undefined;
  return { sent: o.sent, failed: o.failed, removed: typeof o.removed === "number" ? o.removed : 0, results: o.results };
}

/** A token APNs calls dead (removed from the registry): 410, or 400 BadDeviceToken / DeviceTokenNotForTopic. */
export const apnsDeadAnswer = (status: number, reason?: string): boolean =>
  status === 410 || (status === 400 && (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"));

export function apnsTestText(t: ApnsTestOutput): string {
  const lines = [`APNs test: ${t.sent} sent, ${t.failed} failed${t.removed ? `, ${t.removed} dead token${t.removed === 1 ? "" : "s"} removed` : ""}.`];
  for (const x of t.results) lines.push(`- ${x.device_id} (${x.environment}, ${x.token}): ${x.ok ? "delivered to APNs" : `${x.status}${x.reason ? ` ${x.reason}` : ""}`}`);
  return lines.join("\n");
}

/** The status in a few lines (also polpo_apns_status's text). */
export function apnsStatusText(s: ApnsStatusView, expo?: ExpoStatusView): string {
  const lines = [
    s.configured
      ? `APNs: configured (key ${s.keyId ?? "?"}, team ${s.teamId ?? "?"}); native app ${s.bundleId}, Expo app ${s.expoBundleId}.`
      : `APNs: not configured, missing ${s.missing.join(", ") || "the key"}; native app ${s.bundleId}, Expo app ${s.expoBundleId}.`,
    `Native iOS devices: ${s.active} active of ${s.tokens} (sandbox ${s.environments.sandbox}, production ${s.environments.production}).`,
    `Live Activities: ${s.liveActivities.update} running activit${s.liveActivities.update === 1 ? "y" : "ies"} on ${s.liveActivities.followedTasks} task${s.liveActivities.followedTasks === 1 ? "" : "s"}, ${s.liveActivities.start} push-to-start token${s.liveActivities.start === 1 ? "" : "s"}.`,
  ];
  if (expo) lines.push(`Expo app devices: ${expo.active} active of ${expo.tokens}${expo.expoSdkAvailable ? "" : " (the Expo SDK is not installed on the server: they get nothing)"}.`);
  if (!s.configured) lines.push("To turn APNs on, the server needs APNS_KEY_PATH (or APNS_KEY), APNS_KEY_ID and APNS_TEAM_ID in its environment (or settings.apns); see docs/mobile-push.md.");
  else if (s.active === 0) lines.push("No native iOS device yet: sign in to this instance from the iOS app and allow notifications.");
  return lines.join("\n");
}

export function apnsCardText(c: ApnsCard): string {
  const status: ApnsStatusView = {
    configured: c.configured, missing: c.missing, bundleId: c.bundleId, expoBundleId: c.expoBundleId,
    ...(c.keyId ? { keyId: c.keyId } : {}), ...(c.teamId ? { teamId: c.teamId } : {}),
    tokens: c.devices.total, active: c.devices.active, environments: { sandbox: c.devices.sandbox, production: c.devices.production },
    liveActivities: c.liveActivities,
  };
  const expo = c.expo ? { tokens: c.expo.total, active: c.expo.active, expoSdkAvailable: c.expo.sdkAvailable } : undefined;
  return [apnsStatusText(status, expo), ...(c.test ? [apnsTestText(c.test)] : []), ...(c.link ? [c.link] : [])].join("\n");
}
