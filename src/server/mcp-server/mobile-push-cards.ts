/**
 * The native iOS push (APNs) card: an MCP App (interactive UI in Claude, ChatGPT…; text elsewhere)
 * shown by polpo_apns_show — APNs configured or what is missing, bundle ids, key and team ids, the
 * iOS devices by environment, Live Activity tokens and the Expo app's devices. Its UI calls the same
 * tool to read it again and polpo_apns_test to send a test push (the click is the person's
 * decision; it needs polpo:messages like the tool), then shows what Apple answered for each device.
 * polpo_apns_test points to this card too, so a test the model sends renders here.
 */
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { apnsCardText, buildApnsCard, type ApnsCard, type ApnsStatusView, type ExpoStatusView } from "../mcp-apns-card.js";
import { APNS_CARD_HTML } from "../mcp-widgets.generated.js";
import { cardAppearance } from "./card-appearance.js";
import { READ, dashboardLink, fail, looseObject, unwrap, type AppRegister, type McpDeps } from "./kit.js";

export const APNS_CARD_URI = "ui://polpo/apns-card.html";
let seq = 0;

export async function loadApnsCard(deps: McpDeps): Promise<{ ok: true; card: ApnsCard } | { ok: false; error: string }> {
  const [r, e] = await Promise.all([deps.api("GET", "/api/v1/apns/status"), deps.api("GET", "/api/v1/expo-push/status").catch(() => undefined)]);
  const status = unwrap(r);
  if (!status.ok) return { ok: false, error: `Reading the APNs status: ${status.error}` };
  const expo = e ? unwrap(e) : undefined;
  const card = buildApnsCard({
    status: status.data as ApnsStatusView,
    ...(expo?.ok ? { expo: expo.data as ExpoStatusView } : {}),
    key: { createdAt: Date.now(), seq: ++seq },
    link: dashboardLink(deps, "/config?section=channels"),
  });
  const appearance = await cardAppearance(deps);
  return { ok: true, card: appearance ? { ...card, appearance } : card };
}

const output = z.object({
  kind: z.literal("apns").optional(),
  key: z.object({ createdAt: z.number(), seq: z.number() }).passthrough().optional(),
  configured: z.boolean().optional().describe("whether the .p8 key, key id and team id are all set"),
  missing: z.array(z.string()).optional().describe("the settings still missing (only whether they are set, never the key)"),
  bundleId: z.string().optional().describe("the native iOS app's bundle id"),
  expoBundleId: z.string().optional().describe("the Expo app's bundle id"),
  devices: looseObject.optional().describe("registered native iOS devices: total, active, sandbox, production"),
  liveActivities: looseObject.optional().describe("Live Activity tokens: running activities, tasks followed, push-to-start tokens"),
  expo: looseObject.optional().describe("the Expo app's devices"),
  link: z.string().optional().describe("the dashboard page"),
}).passthrough();

export function registerMobilePushCards(app: AppRegister, deps: McpDeps): void {
  const card = app.gate("channels", READ, ["polpo_apns_show"]);

  registerAppResource(card, "Native iOS push card", APNS_CARD_URI, {
    description: "Native iOS push (APNs): configured or what is missing, the devices by environment, Live Activities, the Expo app's devices and a test push's per-device answer.",
  }, async () => ({
    contents: [{
      uri: APNS_CARD_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: APNS_CARD_HTML,
      _meta: { ui: { prefersBorder: false, csp: { resourceDomains: ["https://assets.claude.ai"] } } },
    }],
  }));

  registerAppTool(card, "polpo_apns_show", {
    title: "Show native iOS push",
    description: "Show native iOS push through APNs (the Mobile app channel) as a card: configured or which settings are missing "
      + "(only whether they are set, never the key), the bundle ids, key id and team id, the registered iOS devices by environment "
      + "(sandbox for development builds, production for TestFlight / App Store), the Live Activity tokens and the Expo app's devices; "
      + "the person can send a test push from it and see what Apple answered for each device. Use it when the person asks whether iPhone notifications work.",
    inputSchema: {},
    annotations: { title: "Show native iOS push", ...READ },
    outputSchema: output,
    _meta: { ui: { resourceUri: APNS_CARD_URI } },
  }, async () => {
    const r = await loadApnsCard(deps);
    return r.ok ? { content: [{ type: "text" as const, text: apnsCardText(r.card) }], structuredContent: r.card as unknown as Record<string, unknown> } : fail(r.error);
  });
}
