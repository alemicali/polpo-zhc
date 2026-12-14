/**
 * Native iOS push (APNs) — device registry, status, test sends and Live Activity tokens for the
 * native iOS app (bundle zhc.polpo.ios). Mounted at /api/v1/apns/*.
 *
 * `expoLiveActivityRoutes` serves the same Live Activity hand-off at /api/v1/expo-push/live-activity
 * for the Expo app (its tokens default to the Expo bundle and the production environment).
 *
 * Tokens live in the project's database, or in .polpo/apns-tokens.json and
 * .polpo/live-activity-tokens.json when the project runs on files. See docs/mobile-push.md.
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ApnsSettings } from "../../core/types.js";
import { apnsTokenStoreFor, liveActivityTokenStoreFor } from "../../stores/notification-device-stores.js";
import { apnsClientFor, resolveApnsConfig, type ApnsClient } from "../../notifications/apns/client.js";
import { ApnsPushChannel } from "../../notifications/channels/apns-push.js";
import type { PushHints } from "../../notifications/push-payload.js";

export interface ApnsRouteDeps {
  polpoDir: () => string;
  /** settings.apns (the environment wins, see notifications/apns/client.ts). */
  settings: () => ApnsSettings | undefined;
  /** Badge and options for a test sent as a real event (see push-payload.ts). */
  pushHints?: (event: string, data: unknown) => PushHints | undefined | Promise<PushHints | undefined>;
  /** A Live Activity update token was stored for this task (the pusher starts following it). */
  onLiveActivityToken?: (taskId: string) => void;
  /** The APNs client (tests); default: the shared one for the configuration. */
  client?: () => ApnsClient | undefined;
}

/** An event name as the router emits them ("approval:requested", "decision:node", "task:transition"). */
const EVENT_NAME = /^[a-z][a-z-]*(?::[a-z][a-z-]*)+$/;

/** APNs device and Live Activity tokens: hex (spaces and <> from older iOS descriptions are dropped). */
const hexToken = z.string().min(1).max(1100)
  .transform((s) => s.replace(/[\s<>]/g, "").toLowerCase())
  .refine((s) => /^[0-9a-f]{32,1024}$/.test(s), { message: "token must be the device token as hex" })
  .openapi({ type: "string", example: "a1b2c3d4e5f6…" });
const environment = z.enum(["sandbox", "production"])
  .openapi({ description: "APNs environment the token was issued for: sandbox for development builds, production for TestFlight / App Store." });
const deviceId = z.string().min(1).max(200);
const bundleId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,154}$/, "bundleId is not a valid bundle identifier");

const errorSchema = z.object({ ok: z.literal(false), error: z.string() });
const errorResponse = (description: string) => ({ description, content: { "application/json": { schema: errorSchema } } });

const deviceSchema = z.object({
  deviceId: z.string(),
  token: z.string(),
  environment,
  bundleId: z.string(),
  platform: z.literal("ios"),
  lastSeenAt: z.string(),
}).openapi("ApnsDevice");

const registerBody = z.object({
  token: hexToken,
  environment,
  deviceId,
  bundleId: bundleId.optional().openapi({ description: "The app's bundle id (the APNs topic). Default: the configured APNS_BUNDLE_ID (zhc.polpo.ios)." }),
  platform: z.literal("ios").optional(),
}).openapi("ApnsRegisterTokenRequest");

const unregisterBody = z.object({ token: hexToken }).openapi("ApnsUnregisterTokenRequest");

const statusSchema = z.object({
  configured: z.boolean().openapi({ description: "Key, key id and team id are set and the key is readable." }),
  missing: z.array(z.string()).openapi({ description: "What is missing (environment variable names), empty when configured." }),
  bundleId: z.string(),
  expoBundleId: z.string(),
  keyId: z.string().optional(),
  teamId: z.string().optional(),
  tokens: z.number(),
  active: z.number(),
  environments: z.object({ sandbox: z.number(), production: z.number() }),
  liveActivities: z.object({
    start: z.number().openapi({ description: "Devices that gave a push-to-start token." }),
    update: z.number().openapi({ description: "Live Activity tokens of running activities." }),
    followedTasks: z.number().openapi({ description: "Tasks with at least one activity token." }),
  }),
}).openapi("ApnsStatus");

const testBody = z.object({
  token: hexToken.optional().openapi({ description: "Send only to this registered token; default: every active device." }),
  title: z.string().max(200).optional(),
  body: z.string().max(2000).optional(),
  data: z.record(z.string(), z.unknown()).optional().openapi({ description: "The event payload (e.g. { requestId } with event approval:requested)." }),
  event: z.string().max(100).optional().openapi({ description: "Send the test as this event (e.g. approval:requested) to try links and buttons." }),
}).openapi("ApnsTestRequest");

const testReport = z.object({
  sent: z.number(),
  failed: z.number(),
  removed: z.number().openapi({ description: "Tokens APNs called dead, removed from the registry." }),
  results: z.array(z.object({
    token: z.string().openapi({ description: "Masked token." }),
    deviceId: z.string(),
    environment: z.string(),
    status: z.number(),
    ok: z.boolean(),
    reason: z.string().optional(),
  })),
}).openapi("ApnsTestReport");

const liveActivityBody = z.object({
  deviceId,
  kind: z.enum(["start", "update"]).openapi({ description: "update: the token of one running activity; start: the device's push-to-start token." }),
  token: hexToken,
  environment: environment.optional().openapi({ description: "Default: production (sandbox for development builds)." }),
  activityId: z.string().max(200).optional().openapi({ description: "kind update: the activity (a newer token for the same activity replaces the old one)." }),
  taskId: z.string().max(200).optional().openapi({ description: "kind update (required): the task the activity follows." }),
  bundleId: bundleId.optional().openapi({ description: "The app's bundle id. Default: the app the route belongs to." }),
  platform: z.literal("ios").optional(),
}).openapi("LiveActivityTokenRequest");

const liveActivityResult = z.object({
  kind: z.enum(["start", "update"]),
  deviceId: z.string(),
  environment,
  bundleId: z.string(),
  taskId: z.string().optional(),
  activityId: z.string().optional(),
}).openapi("LiveActivityToken");

const ok = <T extends z.ZodTypeAny>(schema: T, description: string) => ({
  description,
  content: { "application/json": { schema: z.object({ ok: z.literal(true), data: schema }) } },
});

const validationHook = (result: { success: boolean; error?: { issues: Array<{ message: string; path: PropertyKey[] }> } }, c: Context) => {
  if (!result.success) {
    const issue = result.error?.issues[0];
    const field = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    return c.json({ ok: false as const, error: `${field}${issue?.message ?? "Invalid request"}` }, 400);
  }
};

const liveActivityRoute = (tag: string, summary: string) => createRoute({
  method: "post", path: "/live-activity", tags: [tag], summary,
  description: "Stores a Live Activity push token. kind \"update\": one per running activity, by task; Polpo pushes the task's state to it (event update, at most every 15 s, and end when the task is over). kind \"start\": the device's push-to-start token.",
  request: { body: { required: true, content: { "application/json": { schema: liveActivityBody } } } },
  responses: { 200: ok(liveActivityResult, "Token stored"), 400: errorResponse("Invalid body") },
});

function liveActivityHandler(deps: ApnsRouteDeps, defaults: () => { bundleId: string; environment: "sandbox" | "production" }) {
  return async (c: Context) => {
    const body = (c.req as unknown as { valid(t: "json"): z.infer<typeof liveActivityBody> }).valid("json");
    if (body.kind === "update" && !body.taskId) return c.json({ ok: false as const, error: "taskId is required for kind update" }, 400);
    const d = defaults();
    const record = await liveActivityTokenStoreFor(deps.polpoDir()).save({
      kind: body.kind,
      token: body.token,
      deviceId: body.deviceId,
      bundleId: body.bundleId ?? d.bundleId,
      environment: body.environment ?? d.environment,
      ...(body.kind === "update" ? { taskId: body.taskId, activityId: body.activityId } : {}),
    });
    if (record.kind === "update" && record.taskId) deps.onLiveActivityToken?.(record.taskId);
    return c.json({
      ok: true as const,
      data: {
        kind: record.kind,
        deviceId: record.deviceId,
        environment: record.environment,
        bundleId: record.bundleId,
        ...(record.taskId ? { taskId: record.taskId } : {}),
        ...(record.activityId ? { activityId: record.activityId } : {}),
      },
    }, 200);
  };
}

export function apnsRoutes(deps: ApnsRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono({ defaultHook: validationHook as never });
  app.use("*", bodyLimit({ maxSize: 32 * 1024 }));
  const tokens = () => apnsTokenStoreFor(deps.polpoDir());
  const configStatus = () => resolveApnsConfig(deps.settings(), deps.polpoDir());
  const client = () => (deps.client ? deps.client() : apnsClientFor(deps.settings(), deps.polpoDir()));

  app.openapi(createRoute({
    method: "post", path: "/register-token", tags: ["Mobile push"],
    summary: "Register a native iOS device for APNs",
    description: "Stores the APNs device token of the native iOS app. One token per install (deviceId + bundleId): a new token replaces the previous one.",
    request: { body: { required: true, content: { "application/json": { schema: registerBody } } } },
    responses: { 200: ok(deviceSchema, "Registered device"), 400: errorResponse("Invalid body") },
  }), (async (c: Context) => {
    const body = (c.req as unknown as { valid(t: "json"): z.infer<typeof registerBody> }).valid("json");
    const record = await tokens().saveToken({
      token: body.token,
      environment: body.environment,
      deviceId: body.deviceId,
      bundleId: body.bundleId ?? configStatus().bundleId,
    });
    return c.json({ ok: true as const, data: {
      deviceId: record.deviceId, token: record.token, environment: record.environment,
      bundleId: record.bundleId, platform: "ios" as const, lastSeenAt: record.lastSeenAt,
    } }, 200);
  }) as never);

  app.openapi(createRoute({
    method: "post", path: "/unregister-token", tags: ["Mobile push"],
    summary: "Unregister a native iOS device",
    request: { body: { required: true, content: { "application/json": { schema: unregisterBody } } } },
    responses: { 200: ok(z.object({ removed: z.boolean() }), "Whether the token was registered"), 400: errorResponse("Invalid body") },
  }), (async (c: Context) => {
    const body = (c.req as unknown as { valid(t: "json"): z.infer<typeof unregisterBody> }).valid("json");
    return c.json({ ok: true as const, data: { removed: await tokens().removeToken(body.token) } }, 200);
  }) as never);

  app.openapi(createRoute({
    method: "get", path: "/status", tags: ["Mobile push"],
    summary: "APNs configuration and registered devices",
    responses: { 200: ok(statusSchema, "Status") },
  }), (async (c: Context) => {
    const cfg = configStatus();
    const all = await tokens().listAll();
    const activities = await liveActivityTokenStoreFor(deps.polpoDir()).listAll();
    const updates = activities.filter((t) => t.kind === "update");
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true as const, data: {
      configured: !!cfg.config,
      missing: cfg.missing,
      bundleId: cfg.bundleId,
      expoBundleId: cfg.expoBundleId,
      ...(cfg.keyId ? { keyId: cfg.keyId } : {}),
      ...(cfg.teamId ? { teamId: cfg.teamId } : {}),
      tokens: all.length,
      active: all.filter((t) => !t.disabled).length,
      environments: {
        sandbox: all.filter((t) => t.environment === "sandbox").length,
        production: all.filter((t) => t.environment === "production").length,
      },
      liveActivities: {
        start: activities.filter((t) => t.kind === "start").length,
        update: updates.length,
        followedTasks: new Set(updates.map((t) => t.taskId)).size,
      },
    } }, 200);
  }) as never);

  app.openapi(createRoute({
    method: "post", path: "/test", tags: ["Mobile push"],
    summary: "Send a test push through APNs",
    description: "Sends a test alert to every active native iOS device, or to one token. With `event` the test goes out as that event, with the instance's badge and options, to try links and buttons.",
    request: { body: { required: false, content: { "application/json": { schema: testBody } } } },
    responses: {
      200: ok(testReport, "What happened per device"),
      400: errorResponse("Invalid body"),
      404: errorResponse("No such token / no device registered"),
      503: errorResponse("APNs is not configured"),
    },
  }), (async (c: Context) => {
    let body: z.infer<typeof testBody> = {};
    try {
      body = (c.req as unknown as { valid(t: "json"): z.infer<typeof testBody> }).valid("json") ?? {};
    } catch {
      body = {};
    }
    if (!client()) {
      return c.json({ ok: false as const, error: `APNs is not configured (missing: ${configStatus().missing.join(", ")})` }, 503);
    }
    const store = tokens();
    const active = await store.listActive();
    if (body.token && !active.some((t) => t.token === body.token)) return c.json({ ok: false as const, error: "token not found among the active devices" }, 404);
    if (active.length === 0) return c.json({ ok: false as const, error: "No APNs device registered: POST /api/v1/apns/register-token first" }, 404);

    const event = body.event && EVENT_NAME.test(body.event) ? body.event : "notification:test";
    const hints = deps.pushHints;
    const channel = new ApnsPushChannel(store, client, hints ? { hints: (n) => hints(n.sourceEvent, n.sourceData) } : {});
    const report = await channel.deliver({
      id: "apns-test",
      channel: "apns",
      title: body.title || "Polpo test",
      body: body.body || "Hello from Polpo (APNs)",
      severity: "info",
      sourceEvent: event,
      sourceData: body.data ?? { test: true },
      ruleId: "apns-test",
      timestamp: new Date().toISOString(),
    }, body.token ? [body.token] : undefined);
    return c.json({ ok: true as const, data: report }, 200);
  }) as never);

  app.openapi(
    liveActivityRoute("Mobile push", "Store a Live Activity token (native iOS app)"),
    liveActivityHandler(deps, () => ({ bundleId: configStatus().bundleId, environment: "production" })) as never,
  );

  return app;
}

/** POST /api/v1/expo-push/live-activity: the Expo app's Live Activity tokens, same store. */
export function expoLiveActivityRoutes(deps: ApnsRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono({ defaultHook: validationHook as never });
  app.use("*", bodyLimit({ maxSize: 32 * 1024 }));
  app.openapi(
    liveActivityRoute("Mobile push", "Store a Live Activity token (Expo app)"),
    liveActivityHandler(deps, () => ({ bundleId: resolveApnsConfig(deps.settings(), deps.polpoDir()).expoBundleId, environment: "production" })) as never,
  );
  return app;
}
