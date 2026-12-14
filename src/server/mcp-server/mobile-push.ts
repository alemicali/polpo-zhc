/**
 * Mobile push: the "Mobile app" channel (type expo-push) reaches the Expo app through Expo and the
 * native iOS app (zhc.polpo.ios) through APNs. These tools show whether APNs is set up (the .p8 key,
 * key id, team id; only whether they are set, the key never passes through), the devices that
 * registered by environment, the Live Activity tokens and the Expo app's devices, and send a test
 * push through APNs with a per-device report.
 *
 * In the channels toolset: the status needs polpo:read, a test push polpo:messages (as
 * polpo_channel_test). Devices register themselves from the app (POST /api/v1/apns/register-token).
 */
import { z } from "zod";
import { READ, apiError, apiGet, apiSend, dashboardLink, fail, ok, type McpDeps, type Register } from "./kit.js";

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
interface ExpoStatusView { tokens: number; active: number; expoSdkAvailable: boolean }

const EVENT_NAME = /^[a-z][a-z-]*(?::[a-z][a-z-]*)+$/;

/** The status in a few lines (shared with tests). */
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

const statusOutput = {
  configured: z.boolean(),
  missing: z.array(z.string()),
  bundle_id: z.string(),
  expo_bundle_id: z.string(),
  key_id: z.string().optional(),
  team_id: z.string().optional(),
  devices: z.object({ total: z.number(), active: z.number(), sandbox: z.number(), production: z.number() }),
  live_activities: z.object({ start: z.number(), update: z.number(), followed_tasks: z.number() }),
  expo_app: z.object({ total: z.number(), active: z.number(), sdk_available: z.boolean() }).optional(),
  setup_url: z.string(),
};

const testOutput = {
  sent: z.number(),
  failed: z.number(),
  removed: z.number(),
  results: z.array(z.object({
    token: z.string(), device_id: z.string(), environment: z.string(), status: z.number(), ok: z.boolean(), reason: z.string().optional(),
  })),
};

export function registerMobilePushTools(tool: Register, deps: McpDeps): void {
  const setupUrl = () => dashboardLink(deps, "/config?section=channels");

  tool("channels", "polpo_apns_status", {
    title: "Native iOS push (APNs) status",
    description: "Whether native iOS push through APNs is set up for the Mobile app channel (expo-push): configured or which settings are missing "
      + "(APNS_KEY_PATH / APNS_KEY, APNS_KEY_ID, APNS_TEAM_ID — only whether they are set, never the key), the bundle ids (native app and Expo app), "
      + "key id and team id, the registered iOS devices by environment (sandbox for development builds, production for TestFlight / App Store), "
      + "the Live Activity tokens (running activities, tasks followed, push-to-start tokens) and the Expo app's devices. "
      + "Send a test push with polpo_apns_test.",
    inputSchema: {},
    outputSchema: statusOutput,
    annotations: READ,
  }, async () => {
    const [r, e] = await Promise.all([apiGet(deps, "/apns/status"), apiGet(deps, "/expo-push/status")]);
    if (!r.ok) return apiError(r, "Reading the APNs status");
    const s = r.data as ApnsStatusView;
    const expo = e.ok ? e.data as ExpoStatusView : undefined;
    return ok(apnsStatusText(s, expo), {
      configured: s.configured,
      missing: s.missing,
      bundle_id: s.bundleId,
      expo_bundle_id: s.expoBundleId,
      ...(s.keyId ? { key_id: s.keyId } : {}),
      ...(s.teamId ? { team_id: s.teamId } : {}),
      devices: { total: s.tokens, active: s.active, sandbox: s.environments.sandbox, production: s.environments.production },
      live_activities: { start: s.liveActivities.start, update: s.liveActivities.update, followed_tasks: s.liveActivities.followedTasks },
      ...(expo ? { expo_app: { total: expo.tokens, active: expo.active, sdk_available: expo.expoSdkAvailable } } : {}),
      setup_url: setupUrl(),
    });
  });

  tool("channels", "polpo_apns_test", {
    title: "Send a test push through APNs",
    description: "Send a test notification to the native iOS app through APNs: every active device, or one `device` (its APNs device token, from the app's settings). "
      + "With `event` (e.g. approval:requested with data { requestId }) it goes out as that event, with the instance's badge, category and "
      + "buttons, to try links and actions. Returns what APNs answered per device (masked tokens); tokens APNs calls dead are removed.",
    inputSchema: {
      device: z.string().min(1).max(1100).optional().describe("Only this registered device, by its APNs device token (hex, from the app's settings; not a secret); default: every active device"),
      title: z.string().max(200).optional().describe("The notification's title (default: Polpo test)"),
      body: z.string().max(2000).optional().describe("The notification's text"),
      event: z.string().max(100).regex(EVENT_NAME, "an event name like approval:requested").optional().describe("Send it as this event (approval:requested, decision:node, task:transition…)"),
      data: z.record(z.string(), z.unknown()).optional().describe("The event's payload, e.g. { requestId } for approval:requested"),
    },
    outputSchema: testOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    scope: "polpo:messages",
  }, async ({ device, title, body, event, data }) => {
    const r = await apiSend(deps, "POST", "/apns/test", {
      ...(device ? { token: device } : {}), ...(title ? { title } : {}), ...(body ? { body } : {}), ...(event ? { event } : {}), ...(data ? { data } : {}),
    });
    if (!r.ok) {
      if (r.status === 503) return fail(`${r.error}. The server needs the team's .p8 key: APNS_KEY_PATH (or APNS_KEY), APNS_KEY_ID and APNS_TEAM_ID (see docs/mobile-push.md); polpo_apns_status shows what is missing.`);
      if (r.status === 404) return fail(`${r.error}. The iOS app registers itself when it signs in to this instance with notifications allowed; polpo_apns_status counts the devices.`);
      return apiError(r, "Sending the APNs test");
    }
    const d = r.data as ApnsTestReportView;
    const lines = [`APNs test: ${d.sent} sent, ${d.failed} failed${d.removed ? `, ${d.removed} dead token${d.removed === 1 ? "" : "s"} removed` : ""}.`];
    for (const x of d.results) lines.push(`- ${x.deviceId} (${x.environment}, ${x.token}): ${x.ok ? "delivered to APNs" : `${x.status}${x.reason ? ` ${x.reason}` : ""}`}`);
    return ok(lines.join("\n"), {
      sent: d.sent,
      failed: d.failed,
      removed: d.removed,
      results: d.results.map((x) => ({ token: x.token, device_id: x.deviceId, environment: x.environment, status: x.status, ok: x.ok, ...(x.reason ? { reason: x.reason } : {}) })),
    });
  });
}
