/**
 * WhatsApp Business (Meta Cloud API) channels (see notifications/whatsapp-business-service.ts).
 *
 * Public (no dashboard auth; Meta's verify token and signature are the authentication), mounted
 * before the global rate limit with a limit of its own per channel:
 *   GET  /api/v1/channels/whatsapp-business/webhooks/:name   Meta's subscription check (hub.challenge as text/plain)
 *   POST /api/v1/channels/whatsapp-business/webhooks/:name   a delivery (X-Hub-Signature-256 over the raw body, 1 MB at most)
 *   POST /api/v1/channels/whatsapp-business/webhooks/:name/flows/:flowId   a WhatsApp Flow's data endpoint (encrypted)
 *
 * Authenticated (/api/v1/whatsapp-business):
 *   GET    /                               every WhatsApp Business channel's status
 *   GET    /:name/status                   one channel: configured / receiving, secrets set (never their values), callback URL,
 *                                          the Funnel command, counts, quality rating and tier (after a test)
 *   PUT    /:name/secrets                  { accessToken?, appSecret?, verifyToken? } into the vault ($channels; the dashboard only)
 *   DELETE /:name/secrets/:kind            remove one
 *   POST   /:name/verify-token             generate a verify token: returned once, to paste in Meta's dashboard
 *   GET    /:name/events[/:id]             the webhook event log (no message text, contacts masked)
 *   GET    /:name/contacts                 contacts with their window and opt-in / opt-out
 *   GET    /:name/contacts/:waId           the conversation: messages, window, opt-out
 *   PUT    /:name/contacts/:waId/opt-in    { optIn: boolean, source? }
 *   DELETE /:name/contacts/:waId           erase the contact and its messages
 *   POST   /:name/send                     { to, text } free-form, inside the 24-hour window only
 *   POST   /:name/send-template            { to, template, language?, params[], queue?, optIn?, optInSource? } business-initiated
 *   GET    /:name/templates                ?refresh=true syncs from Meta
 *   POST   /:name/templates/sync
 *   GET    /:name/pending                  sends waiting for approval
 *   POST   /:name/pending/:id/approve      { by? }  /  POST /:name/pending/:id/reject { by?, reason? }
 *   POST   /:name/test                     the phone number at Meta (token, quality rating, tier)
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { WABIZ_SECRET_KINDS, type WaBizOutbound, type WaBizSecretKind, type WaBizTemplateInput } from "@polpo-ai/core/whatsapp-business";
import type { WaTemplateDefinition } from "../../notifications/channels/whatsapp-business.js";
import { WEBHOOK_EVENT_OUTCOMES, type WebhookEventOutcome } from "../../core/webhook-event-log.js";
import {
  WABIZ_EVENTS_MAX, WABIZ_WEBHOOK_MAX_BODY_BYTES, WaBizPolicyError, type WaBusinessService,
} from "../../notifications/whatsapp-business-service.js";

export interface WaBusinessRouteDeps {
  service: () => WaBusinessService | undefined;
}

export function waBusinessWebhookRoutes(deps: WaBusinessRouteDeps): Hono {
  const app = new Hono();
  app.get("/:name", async (c) => {
    const s = deps.service();
    if (!s) return c.text("Not ready", 503);
    const r = await s.verifyChallenge(c.req.param("name"), {
      mode: c.req.query("hub.mode"), token: c.req.query("hub.verify_token"), challenge: c.req.query("hub.challenge"),
    });
    return c.text(r.text, r.status, { "Content-Type": "text/plain; charset=utf-8" });
  });
  // a WhatsApp Flow's data endpoint (encrypted request in, encrypted text/plain out)
  app.post("/:name/flows/:flowId", async (c) => {
    const s = deps.service();
    if (!s) return c.text("Not ready", 503);
    const length = Number(c.req.header("content-length") ?? "0");
    if (length > WABIZ_WEBHOOK_MAX_BODY_BYTES) return c.text("Too large", 413);
    const raw = Buffer.from(await c.req.arrayBuffer());
    const r = await s.flowData(c.req.param("name"), c.req.param("flowId"), raw, c.req.header("x-hub-signature-256"));
    return c.text(r.body, r.status as 200, { "Content-Type": "text/plain; charset=utf-8" });
  });
  app.post("/:name", async (c) => {
    const s = deps.service();
    if (!s) return c.json({ ok: false, error: "Polpo is not initialized" }, 503);
    const name = c.req.param("name");
    const length = Number(c.req.header("content-length") ?? "0");
    if (length > WABIZ_WEBHOOK_MAX_BODY_BYTES) {
      const r = s.refuseTooLarge(name, length);
      return c.json(r.body, r.status);
    }
    // the signature is over the raw bytes: never re-serialize the JSON
    const raw = Buffer.from(await c.req.arrayBuffer());
    const r = await s.receive(name, raw, c.req.header("x-hub-signature-256"));
    return c.json(r.body, r.status);
  });
  return app;
}

// ── Admin ─────────────────────────────────────────────────────────────

const nameParam = z.string().openapi({ param: { name: "name", in: "path" }, example: "whatsapp-shop", description: "The channel's name (settings.notifications.channels)" });
const anyData = z.object({ ok: z.literal(true), data: z.any() });
const errorSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() });
const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const errors = {
  400: json(errorSchema, "Refused (a rule: window, opt-out, cap, template, or a bad request)"),
  404: json(errorSchema, "No such channel, contact or pending send"),
  502: json(errorSchema, "Meta refused the request"),
};

type Status = 400 | 404 | 502;

/** A refused rule is 400 (NOT_FOUND 404), Meta's refusal 502. */
function failure(err: unknown): { body: z.infer<typeof errorSchema>; status: Status } {
  if (err instanceof WaBizPolicyError) return { body: { ok: false, error: err.message, code: err.code }, status: err.code === "NOT_FOUND" ? 404 : 400 };
  const e = err as Error & { name?: string };
  if (e?.name === "WaGraphError") return { body: { ok: false, error: e.message, code: "PROVIDER_ERROR" }, status: 502 };
  return { body: { ok: false, error: e?.message ?? String(err), code: "VALIDATION_ERROR" }, status: 400 };
}

// ── Message shapes (whatsapp-business-messages.ts checks Meta's limits) ──

const mediaKind = z.enum(["image", "audio", "video", "document", "sticker"]);
const headerSchema = z.union([
  z.object({ type: z.literal("text"), text: z.string().min(1).max(60) }),
  z.object({ type: z.enum(["image", "video", "document"]), link: z.string().url().optional(), mediaId: z.string().optional(), filename: z.string().optional() }),
]);
const replyTo = { replyTo: z.string().optional().openapi({ description: "Quote this message (its wamid)" }) };
const orderItem = z.object({ retailerId: z.string().optional(), name: z.string().min(1), amount: z.number().min(0), quantity: z.number().int().min(1), saleAmount: z.number().min(0).optional() });

/** Every free-form message type (inside the 24-hour window). */
export const WaBizOutboundSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string().min(1).max(20_000), previewUrl: z.boolean().optional(), ...replyTo }),
  z.object({ type: z.literal("media"), kind: mediaKind, link: z.string().url().optional(), mediaId: z.string().optional(), caption: z.string().max(1024).optional(), filename: z.string().max(240).optional(), voice: z.boolean().optional(), ...replyTo }),
  z.object({ type: z.literal("location"), latitude: z.number(), longitude: z.number(), name: z.string().optional(), address: z.string().optional(), ...replyTo }),
  z.object({ type: z.literal("contacts"), contacts: z.array(z.object({
    name: z.string().min(1), firstName: z.string().optional(), lastName: z.string().optional(),
    phones: z.array(z.object({ phone: z.string(), type: z.string().optional(), waId: z.string().optional() })).optional(),
    emails: z.array(z.object({ email: z.string(), type: z.string().optional() })).optional(), company: z.string().optional(), title: z.string().optional(),
    urls: z.array(z.object({ url: z.string(), type: z.string().optional() })).optional(),
  })).min(1), ...replyTo }),
  z.object({ type: z.literal("reaction"), messageId: z.string().min(1), emoji: z.string() }),
  z.object({ type: z.literal("buttons"), body: z.string(), header: headerSchema.optional(), footer: z.string().optional(), buttons: z.array(z.object({ id: z.string(), title: z.string() })).min(1).max(3), ...replyTo }),
  z.object({ type: z.literal("list"), body: z.string(), header: z.string().optional(), footer: z.string().optional(), button: z.string(), sections: z.array(z.object({ title: z.string().optional(), rows: z.array(z.object({ id: z.string(), title: z.string(), description: z.string().optional() })) })).min(1).max(10), ...replyTo }),
  z.object({ type: z.literal("cta_url"), body: z.string(), header: headerSchema.optional(), footer: z.string().optional(), displayText: z.string(), url: z.string().url(), ...replyTo }),
  z.object({ type: z.literal("carousel"), body: z.string(), cards: z.array(z.object({
    header: z.object({ type: z.enum(["image", "video"]), link: z.string().url().optional(), mediaId: z.string().optional() }),
    body: z.string().max(160).optional(),
    url: z.object({ displayText: z.string().max(20), url: z.string().url() }).optional(),
    buttons: z.array(z.object({ id: z.string(), title: z.string().max(20) })).min(1).max(3).optional(),
  })).min(2).max(10).openapi({ description: "2–10 cards; every card a link button (url) or the same number of quick replies (buttons)" }), ...replyTo }),
  z.object({ type: z.literal("location_request"), body: z.string(), ...replyTo }),
  z.object({ type: z.literal("request_contact_info"), body: z.string(), ...replyTo }),
  z.object({
    type: z.literal("flow"), body: z.string(), header: headerSchema.optional(), footer: z.string().optional(), flowId: z.string().optional(), flowName: z.string().optional(), cta: z.string(),
    flowToken: z.string().optional(), mode: z.enum(["published", "draft"]).optional(), action: z.enum(["navigate", "data_exchange"]).optional(), screen: z.string().optional(),
    data: z.record(z.string(), z.unknown()).optional(), ...replyTo,
  }),
  z.object({ type: z.literal("product"), catalogId: z.string().optional(), productRetailerId: z.string(), body: z.string().optional(), footer: z.string().optional(), ...replyTo }),
  z.object({ type: z.literal("product_list"), catalogId: z.string().optional(), header: z.string(), body: z.string(), footer: z.string().optional(), sections: z.array(z.object({ title: z.string(), productRetailerIds: z.array(z.string()).min(1) })).min(1).max(10), ...replyTo }),
  z.object({ type: z.literal("catalog"), body: z.string(), footer: z.string().optional(), thumbnailProductRetailerId: z.string().optional(), ...replyTo }),
  z.object({ type: z.literal("voice_call"), body: z.string(), displayText: z.string().optional(), ttlMinutes: z.number().int().optional(), payload: z.string().optional(), ...replyTo }),
  z.object({ type: z.literal("call_permission_request"), body: z.string().optional(), ...replyTo }),
  z.object({ type: z.literal("address"), body: z.string(), country: z.literal("IN"), values: z.record(z.string(), z.string()).optional(), savedAddresses: z.array(z.record(z.string(), z.unknown())).optional(), validationErrors: z.record(z.string(), z.string()).optional(), ...replyTo }),
  z.object({
    type: z.literal("order_details"), body: z.string(), header: headerSchema.optional(), footer: z.string().optional(), referenceId: z.string(),
    goods: z.enum(["digital-goods", "physical-goods"]).optional(), items: z.array(orderItem).min(1), tax: z.number().optional(), shipping: z.number().optional(), discount: z.number().optional(),
    catalogId: z.string().optional(), expiresAt: z.string().optional(), expirationText: z.string().optional(), paymentSettings: z.array(z.record(z.string(), z.unknown())).optional(), ...replyTo,
  }),
  z.object({
    type: z.literal("order_status"), body: z.string(), referenceId: z.string(), status: z.enum(["pending", "processing", "partially-shipped", "shipped", "completed", "canceled"]),
    description: z.string().optional(), payment: z.object({ status: z.string(), timestamp: z.number().optional() }).optional(), ...replyTo,
  }),
]).openapi("WaBizOutbound");

const templateButtonInput = z.object({
  index: z.number().int().min(0), payload: z.string().optional(), text: z.string().optional(), couponCode: z.string().optional(), flowToken: z.string().optional(),
  flowActionData: z.record(z.string(), z.unknown()).optional(), action: z.record(z.string(), z.unknown()).optional(),
});
/** Every component of a template: header, body (positional or named), buttons, carousel cards, OTP. */
export const WaBizTemplateInputSchema = z.object({
  header: z.union([
    z.object({ type: z.literal("text"), text: z.string() }),
    z.object({ type: z.enum(["image", "video", "document"]), link: z.string().url().optional(), mediaId: z.string().optional(), filename: z.string().optional() }),
    z.object({ type: z.literal("location"), latitude: z.number(), longitude: z.number(), name: z.string().optional(), address: z.string().optional() }),
  ]).optional(),
  body: z.union([z.array(z.string()), z.record(z.string(), z.string())]).optional(),
  buttons: z.array(templateButtonInput).optional(),
  offerExpiresAt: z.string().optional(),
  carousel: z.array(z.object({
    header: z.object({ type: z.enum(["image", "video"]), link: z.string().url().optional(), mediaId: z.string().optional() }).optional(),
    body: z.union([z.array(z.string()), z.record(z.string(), z.string())]).optional(),
    buttons: z.array(z.object({ index: z.number().int().min(0), payload: z.string().optional(), text: z.string().optional() })).optional(),
  })).max(10).optional(),
  otp: z.string().max(15).optional(),
}).openapi("WaBizTemplateInput");

const fileSchema = z.object({
  data: z.string().min(1).openapi({ description: "The file, base64 (at most 20 MB; larger documents go by link)" }),
  mimeType: z.string().min(1), filename: z.string().min(1).max(240),
});
const decodeFile = (f: z.infer<typeof fileSchema> | undefined) => {
  if (!f) return undefined;
  const data = Buffer.from(f.data, "base64");
  if (data.length > 20 * 1024 * 1024) throw new WaBizPolicyError("The file is over 20 MB: send larger documents by link", "INVALID");
  return { data, mimeType: f.mimeType, filename: f.filename };
};

/** A request's largest body: a 20 MB file in base64 and its message. */
export const WABIZ_ADMIN_MAX_BODY_BYTES = 28 * 1024 * 1024;

export function waBusinessAdminRoutes(deps: WaBusinessRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  app.use("*", bodyLimit({
    maxSize: WABIZ_ADMIN_MAX_BODY_BYTES,
    onError: (c) => c.json({ ok: false, error: "The request is over 28 MB: send larger files by link", code: "VALIDATION_ERROR" }, 413),
  }));
  const need = () => {
    const s = deps.service();
    if (!s) throw new Error("Polpo is not initialized");
    return s;
  };
  const tags = ["WhatsApp Business"];
  const run = async (c: any, fn: (s: WaBusinessService) => Promise<unknown>) => {
    try {
      return c.json({ ok: true as const, data: await fn(need()) }, 200);
    } catch (err) {
      const f = failure(err);
      return c.json(f.body, f.status);
    }
  };

  app.openapi(createRoute({
    method: "get", path: "/", tags, summary: "Every WhatsApp Business channel's status",
    description: "Per channel: configured / receiving, which secrets are set (never their values), the callback URL Meta must call, the Tailscale Funnel command, event counts, pending approvals, business-initiated messages sent today.",
    responses: { 200: json(anyData, "Statuses") },
  }), async (c) => run(c, async (s) => ({ channels: await Promise.all(s.channelNames().map((n) => s.status(n))) })));

  app.openapi(createRoute({
    method: "get", path: "/{name}/status", tags, summary: "A WhatsApp Business channel's status",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "Status"), ...errors },
  }), async (c) => run(c, (s) => s.status(c.req.valid("param").name)));

  app.openapi(createRoute({
    method: "put", path: "/{name}/secrets", tags, summary: "Set the channel's secrets (dashboard)",
    description: "Access token (system user, whatsapp_business_messaging + whatsapp_business_management), app secret (webhook signatures), verify token. "
      + "They go to the vault (owner $channels) and are never returned. Only the fields given change.",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({ accessToken: z.string().optional(), appSecret: z.string().optional(), verifyToken: z.string().optional() }) } } },
    },
    responses: { 200: json(anyData, "Which secrets are set"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name } = c.req.valid("param");
    const body = c.req.valid("json");
    for (const kind of WABIZ_SECRET_KINDS) {
      const v = body[kind];
      if (typeof v === "string" && v.trim()) await s.setSecret(name, kind, v);
    }
    return { secrets: await s.secretsSet(name) };
  }));

  app.openapi(createRoute({
    method: "delete", path: "/{name}/secrets/{kind}", tags, summary: "Remove one of the channel's secrets",
    request: { params: z.object({ name: nameParam, kind: z.enum(["accessToken", "appSecret", "verifyToken"]).openapi({ param: { name: "kind", in: "path" } }) }) },
    responses: { 200: json(anyData, "Which secrets are set"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name, kind } = c.req.valid("param");
    await s.setSecret(name, kind as WaBizSecretKind, null);
    return { secrets: await s.secretsSet(name) };
  }));

  app.openapi(createRoute({
    method: "post", path: "/{name}/verify-token", tags, summary: "Generate the webhook verify token",
    description: "A fresh random token, stored in the vault and returned this once: paste it in Meta's dashboard (WhatsApp → Configuration → Webhook) with the callback URL.",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(z.object({ ok: z.literal(true), data: z.object({ verifyToken: z.string() }) }), "The token (shown once)"), ...errors },
  }), async (c) => run(c, async (s) => ({ verifyToken: await s.generateVerifyToken(c.req.valid("param").name) })));

  app.openapi(createRoute({
    method: "get", path: "/{name}/events", tags, summary: "The channel's webhook event log",
    description: `Every delivery from Meta (the last ${WABIZ_EVENTS_MAX}), newest first: accepted, ignored (another phone number, nothing to do), rejected (signature, size, rate, not configured) or error. No message text: types, lengths and masked contacts only.`,
    request: {
      params: z.object({ name: nameParam }),
      query: z.object({ limit: z.coerce.number().int().min(1).max(WABIZ_EVENTS_MAX).optional(), cursor: z.string().optional(), outcome: z.string().optional() }),
    },
    responses: { 200: json(anyData, "Events"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name } = c.req.valid("param");
    const { limit, cursor, outcome } = c.req.valid("query");
    const outcomes = (outcome ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const bad = outcomes.find((o) => !WEBHOOK_EVENT_OUTCOMES.includes(o as WebhookEventOutcome));
    if (bad) throw new Error(`Unknown outcome "${bad}" (accepted, ignored, rejected, error)`);
    return { channel: name, ...s.events(name, { ...(limit ? { limit } : {}), ...(cursor ? { cursor } : {}), outcomes: outcomes as WebhookEventOutcome[] }) };
  }));

  app.openapi(createRoute({
    method: "get", path: "/{name}/events/{id}", tags, summary: "One webhook delivery",
    request: { params: z.object({ name: nameParam, id: z.string().openapi({ param: { name: "id", in: "path" } }) }) },
    responses: { 200: json(anyData, "The delivery"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name, id } = c.req.valid("param");
    const ev = s.event(name, id);
    if (!ev) throw new WaBizPolicyError(`No delivery "${id}" (only the last ${WABIZ_EVENTS_MAX} are kept)`, "NOT_FOUND");
    return ev;
  }));

  app.openapi(createRoute({
    method: "get", path: "/{name}/contacts", tags, summary: "Contacts",
    description: "Contacts newest first, each with its 24-hour window (open, when it closes), opt-in and opt-out, and its latest message (lastMessage: direction, type, preview, media kind, status, sender, time).",
    request: { params: z.object({ name: nameParam }), query: z.object({ limit: z.coerce.number().int().min(1).max(500).optional() }) },
    responses: { 200: json(anyData, "Contacts"), ...errors },
  }), async (c) => run(c, async (s) => ({ contacts: await s.contacts(c.req.valid("param").name, c.req.valid("query").limit ?? 100) })));

  app.openapi(createRoute({
    method: "get", path: "/{name}/contacts/{waId}", tags, summary: "A contact's conversation",
    description: "The messages (newest first, within the retention), the window and whether the contact opted out.",
    request: { params: z.object({ name: nameParam, waId: z.string().openapi({ param: { name: "waId", in: "path" } }) }), query: z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }) },
    responses: { 200: json(anyData, "Conversation"), ...errors },
  }), async (c) => run(c, (s) => s.conversation(c.req.valid("param").name, c.req.valid("param").waId, c.req.valid("query").limit ?? 50)));

  app.openapi(createRoute({
    method: "put", path: "/{name}/contacts/{waId}/opt-in", tags, summary: "Record a contact's opt-in (or opt-out)",
    request: {
      params: z.object({ name: nameParam, waId: z.string().openapi({ param: { name: "waId", in: "path" } }) }),
      body: { content: { "application/json": { schema: z.object({ optIn: z.boolean(), source: z.string().max(200).optional() }) } } },
    },
    responses: { 200: json(anyData, "The contact"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name, waId } = c.req.valid("param");
    const b = c.req.valid("json");
    return s.setOptIn(name, waId, b.optIn, b.source ?? (b.optIn ? "operator" : "operator opt-out"));
  }));

  app.openapi(createRoute({
    method: "delete", path: "/{name}/contacts/{waId}", tags, summary: "Erase a contact and its messages (GDPR)",
    request: { params: z.object({ name: nameParam, waId: z.string().openapi({ param: { name: "waId", in: "path" } }) }) },
    responses: { 200: json(anyData, "Erased"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name, waId } = c.req.valid("param");
    if (!(await s.deleteContact(name, waId))) throw new WaBizPolicyError(`No contact ${waId}`, "NOT_FOUND");
    return { deleted: true };
  }));

  app.openapi(createRoute({
    method: "post", path: "/{name}/send", tags, summary: "Send a free-form message (inside the 24-hour window)",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({ to: z.string().min(1), text: z.string().min(1).max(20_000), by: z.string().max(80).optional(), replyTo: z.string().optional() }) } } },
    },
    responses: { 200: json(anyData, "Sent: the message ids"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name } = c.req.valid("param");
    const b = c.req.valid("json");
    return { status: "sent", ids: await s.sendText(name, b.to, b.text, { sentBy: b.by ?? "operator", ...(b.replyTo ? { replyTo: b.replyTo } : {}) }) };
  }));

  app.openapi(createRoute({
    method: "post", path: "/{name}/messages", tags, summary: "Send any message type (inside the 24-hour window)",
    description: "Text, media (image, audio, video, document, sticker: by Meta media id, public link, or a base64 file uploaded first), location, contact cards, "
      + "a reaction, reply buttons, a list, a CTA URL button, a location request, a flow, a product / product list / the catalog, a call button, a call "
      + "permission request, an address request (India), order details with payment (India, Brazil: business.payments) and order status. "
      + "Checked against Meta's limits (characters, counts, media types and sizes), the window and the block list.",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({ to: z.string().min(1), message: WaBizOutboundSchema, file: fileSchema.optional(), by: z.string().max(80).optional() }) } } },
    },
    responses: { 200: json(anyData, "Sent: the message id"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name } = c.req.valid("param");
    const b = c.req.valid("json");
    const file = decodeFile(b.file);
    return s.sendMessage(name, b.to, b.message as WaBizOutbound, { sentBy: b.by ?? "operator", ...(file ? { file } : {}) });
  }));

  app.openapi(createRoute({
    method: "post", path: "/{name}/react", tags, summary: "React to a message (an empty emoji removes the reaction)",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({ to: z.string().min(1), messageId: z.string().min(1), emoji: z.string().max(16), by: z.string().max(80).optional() }) } } },
    },
    responses: { 200: json(anyData, "Sent"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name } = c.req.valid("param");
    const b = c.req.valid("json");
    return s.sendMessage(name, b.to, { type: "reaction", messageId: b.messageId, emoji: b.emoji }, { sentBy: b.by ?? "operator" });
  }));

  app.openapi(createRoute({
    method: "post", path: "/{name}/read", tags, summary: "Mark a contact's message read (and show typing)",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({ messageId: z.string().min(1), typing: z.boolean().optional() }) } } },
    },
    responses: { 200: json(anyData, "Marked"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name } = c.req.valid("param");
    const b = c.req.valid("json");
    await s.markRead(name, b.messageId, { ...(b.typing ? { typing: true } : {}) });
    return { read: b.messageId };
  }));

  app.openapi(createRoute({
    method: "get", path: "/{name}/media/{messageId}", tags, summary: "A message's file (inbound downloads, outbound sends)",
    description: "The bytes of the media kept with a message (image, audio, voice note, video, document, sticker), with its type. Kept for the retention.",
    request: { params: z.object({ name: nameParam, messageId: z.string().openapi({ param: { name: "messageId", in: "path" } }) }) },
    responses: { 200: { description: "The file", content: { "application/octet-stream": { schema: z.any() } } }, ...errors },
  }), (async (c: any) => {
    try {
      const { name, messageId } = c.req.valid("param");
      const f = await need().mediaFile(name, messageId);
      return new Response(new Uint8Array(f.data), { status: 200, headers: {
        "Content-Type": f.mimeType, "Content-Length": String(f.data.length), "Cache-Control": "private, max-age=3600",
        "Content-Disposition": `inline; filename="${f.filename.replace(/[^\w.-]/g, "_")}"`, "X-Content-Type-Options": "nosniff",
      } });
    } catch (err) {
      const f = failure(err);
      return c.json(f.body, f.status);
    }
  }) as any);

  app.openapi(createRoute({
    method: "post", path: "/{name}/send-template", tags, summary: "Send an approved template (business-initiated)",
    description: "Checked: the contact did not opt out, the template is APPROVED with these body parameters, its category is allowed, the daily caps. "
      + "queue: true (agents, Polpo) waits for an operator's approval when business.approveTemplates is on; otherwise it is sent now. "
      + "`to` may be any number (international format, e.g. +39 333 123 4567): a new one becomes a contact. optIn: true records the person's "
      + "consent (opt-in, needed for marketing) with the send, once every rule passed — it never lifts an opt-out (PUT …/opt-in does).",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({
        to: z.string().min(1), template: z.string().min(1), language: z.string().optional(), params: z.array(z.string()).max(30).optional(),
        queue: z.boolean().optional(), by: z.string().max(80).optional(), reason: z.string().max(500).optional(),
        components: WaBizTemplateInputSchema.optional(),
        optIn: z.boolean().optional().openapi({ description: "Record the recipient's opt-in with this send (they agreed to receive messages)" }),
        optInSource: z.string().max(200).optional().openapi({ description: "Where the consent was given (a form, a call…); default: who sends" }),
      }) } } },
    },
    responses: { 200: json(anyData, "sent (ids) or pending_approval (id)"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name } = c.req.valid("param");
    const b = c.req.valid("json");
    const sentBy = b.by ?? (b.queue ? "polpo" : "operator");
    return s.sendTemplate(name, b.to, b.template, b.params ?? [], {
      ...(b.language ? { language: b.language } : {}), sentBy,
      approval: b.queue ? "queue" : "direct", ...(b.reason ? { reason: b.reason } : {}),
      ...(b.components ? { components: b.components as WaBizTemplateInput } : {}),
      ...(b.optIn ? { optIn: { source: b.optInSource?.trim() || sentBy } } : {}),
    });
  }));

  app.openapi(createRoute({
    method: "post", path: "/{name}/direct-send", tags, summary: "Direct Send: a utility message outside the window without a template (Meta makes the template)",
    description: "business.directSend must be on (Meta allows it from a messaging limit of 100,000). Same checks as a template: block, opt-out, allowed categories, daily caps; "
      + "queue: true (agents, Polpo) waits for approval when business.approveTemplates is on. Authentication is in Meta's alpha and needs the phone number.",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({
        to: z.string().min(1), category: z.enum(["utility", "authentication"]).default("utility"), text: z.string().min(1).max(1024),
        button: z.object({ text: z.string().min(1).max(20), url: z.string().url() }).optional(), templateName: z.string().regex(/^[a-z0-9_]{1,512}$/).optional(),
        queue: z.boolean().optional(), by: z.string().max(80).optional(), reason: z.string().max(500).optional(),
      }) } } },
    },
    responses: { 200: json(anyData, "sent (ids) or pending_approval (id)"), ...errors },
  }), async (c) => run(c, (s) => {
    const b = c.req.valid("json");
    return s.sendDirect(c.req.valid("param").name, b.to, { category: b.category, text: b.text, ...(b.button ? { button: b.button } : {}), ...(b.templateName ? { templateName: b.templateName } : {}) },
      { sentBy: b.by ?? (b.queue ? "polpo" : "operator"), approval: b.queue ? "queue" : "direct", ...(b.reason ? { reason: b.reason } : {}) });
  }));

  app.openapi(createRoute({
    method: "get", path: "/{name}/generated-templates", tags, summary: "The templates Meta generated from Direct Sends",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "The generated templates"), ...errors },
  }), async (c) => run(c, async (s) => ({ templates: await s.generatedTemplates(c.req.valid("param").name) })));

  app.openapi(createRoute({
    method: "get", path: "/{name}/commerce", tags, summary: "Cart and catalog in the chat",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "The commerce settings"), ...errors },
  }), async (c) => run(c, (s) => s.commerceSettings(c.req.valid("param").name)));

  app.openapi(createRoute({
    method: "put", path: "/{name}/commerce", tags, summary: "Show the catalog in the chat, turn the cart on or off",
    request: { params: z.object({ name: nameParam }), body: { content: { "application/json": { schema: z.object({ cartEnabled: z.boolean().optional(), catalogVisible: z.boolean().optional() }) } } } },
    responses: { 200: json(anyData, "The commerce settings now"), ...errors },
  }), async (c) => run(c, (s) => s.setCommerceSettings(c.req.valid("param").name, c.req.valid("json"))));

  const componentArray = z.array(z.record(z.string(), z.unknown())).min(1).openapi({ description: "Meta's template components (HEADER, BODY, FOOTER, BUTTONS, CAROUSEL…) with their examples" });
  const categoryEnum = z.enum(["UTILITY", "MARKETING", "AUTHENTICATION"]);

  app.openapi(createRoute({
    method: "post", path: "/{name}/templates", tags, summary: "Create a template (it goes to Meta's review)",
    description: "Meta's definition: name (lowercase, digits, underscores), language, category (UTILITY, MARKETING, AUTHENTICATION), components, parameterFormat. "
      + "Its status comes back through the message_template_status_update webhook and a sync.",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({
        name: z.string().min(1).max(512), language: z.string().min(2), category: categoryEnum,
        components: componentArray, parameterFormat: z.enum(["POSITIONAL", "NAMED"]).optional(), allowCategoryChange: z.boolean().optional(),
      }) } } },
    },
    responses: { 200: json(anyData, "Created: id, status, category"), ...errors },
  }), async (c) => run(c, (s) => s.createTemplate(c.req.valid("param").name, c.req.valid("json") as WaTemplateDefinition)));

  app.openapi(createRoute({
    method: "patch", path: "/{name}/templates/{id}", tags, summary: "Edit a template (it goes back to review)",
    request: {
      params: z.object({ name: nameParam, id: z.string().openapi({ param: { name: "id", in: "path" } }) }),
      body: { content: { "application/json": { schema: z.object({ components: componentArray.optional(), category: categoryEnum.optional() }) } } },
    },
    responses: { 200: json(anyData, "Edited"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name, id } = c.req.valid("param");
    await s.editTemplate(name, id, c.req.valid("json"));
    return { id, edited: true };
  }));

  app.openapi(createRoute({
    method: "delete", path: "/{name}/templates/{template}", tags, summary: "Delete a template (every language, or one by id)",
    request: {
      params: z.object({ name: nameParam, template: z.string().openapi({ param: { name: "template", in: "path" } }) }),
      query: z.object({ id: z.string().optional() }),
    },
    responses: { 200: json(anyData, "Deleted"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name, template } = c.req.valid("param");
    const { id } = c.req.valid("query");
    await s.deleteTemplate(name, template, id);
    return { template, deleted: true };
  }));

  app.openapi(createRoute({
    method: "get", path: "/{name}/profile", tags, summary: "The business profile (about, address, description, email, websites, vertical, photo)",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "The profile"), ...errors },
  }), async (c) => run(c, (s) => s.profile(c.req.valid("param").name)));

  app.openapi(createRoute({
    method: "put", path: "/{name}/profile", tags, summary: "Update the business profile (and its photo)",
    description: "about ≤ 139, description ≤ 512, address ≤ 256, email ≤ 128, up to 2 websites, vertical. The photo (JPEG or PNG ≤ 5 MB) needs business.appId (Resumable Upload).",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({
        about: z.string().optional(), address: z.string().optional(), description: z.string().optional(), email: z.string().optional(),
        websites: z.array(z.string()).max(2).optional(), vertical: z.string().optional(), photo: fileSchema.optional(),
      }) } } },
    },
    responses: { 200: json(anyData, "The profile"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { photo, ...p } = c.req.valid("json");
    return s.updateProfile(c.req.valid("param").name, p, decodeFile(photo));
  }));

  const automationSchema = z.object({
    welcomeMessage: z.boolean().optional().describe("Meta sends request_welcome when someone opens the chat for the first time: the agent greets them"),
    prompts: z.array(z.string()).max(4).describe("Ice breakers: up to 4, ≤ 80 characters, no emojis"),
    commands: z.array(z.object({ name: z.string().describe("Without the slash, ≤ 32"), description: z.string().describe("≤ 256") })).max(30).describe("The / commands: up to 30"),
  });

  app.openapi(createRoute({
    method: "get", path: "/{name}/automation", tags, summary: "What people see when they open the chat: ice breakers, / commands, welcome message",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "The conversational components"), ...errors },
  }), async (c) => run(c, (s) => s.automation(c.req.valid("param").name)));

  app.openapi(createRoute({
    method: "put", path: "/{name}/automation", tags, summary: "Set the ice breakers, / commands and welcome message",
    description: "Replaces them all. Up to 4 ice breakers (≤ 80 characters), up to 30 commands (name ≤ 32 without the slash, description ≤ 256), no emojis. "
      + "A tapped ice breaker or a typed command reaches the agent as text; the welcome message hands the agent a first-time greeting.",
    request: { params: z.object({ name: nameParam }), body: { content: { "application/json": { schema: automationSchema } } } },
    responses: { 200: json(anyData, "The conversational components"), ...errors },
  }), async (c) => run(c, (s) => s.setAutomation(c.req.valid("param").name, c.req.valid("json"))));

  app.openapi(createRoute({
    method: "get", path: "/{name}/username", tags, summary: "The number's WhatsApp username and its status (approved, reserved)",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "The username"), ...errors },
  }), async (c) => run(c, (s) => s.username(c.req.valid("param").name)));

  app.openapi(createRoute({
    method: "get", path: "/{name}/username/suggestions", tags, summary: "Usernames Meta reserved for the business",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "The suggestions"), ...errors },
  }), async (c) => run(c, async (s) => ({ suggestions: await s.usernameSuggestions(c.req.valid("param").name) })));

  app.openapi(createRoute({
    method: "put", path: "/{name}/username", tags, summary: "Set the number's WhatsApp username",
    description: "3–35 characters: a-z, 0-9, dots, underscores. At most 2 changes in 14 days. force: move it from another number of the same business.",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({ username: z.string().min(3).max(36), force: z.boolean().optional() }) } } },
    },
    responses: { 200: json(anyData, "The username"), ...errors },
  }), async (c) => run(c, (s) => { const b = c.req.valid("json"); return s.setUsername(c.req.valid("param").name, b.username, b.force); }));

  app.openapi(createRoute({
    method: "delete", path: "/{name}/username", tags, summary: "Delete the number's WhatsApp username",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "Deleted"), ...errors },
  }), async (c) => run(c, async (s) => { await s.deleteUsername(c.req.valid("param").name); return { deleted: true }; }));

  const groupParams = z.object({ name: nameParam, groupId: z.string().min(1).max(200).describe("The group's id") });

  app.openapi(createRoute({
    method: "get", path: "/{name}/groups", tags, summary: "WhatsApp groups the number created (Groups API)",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "The groups"), ...errors },
  }), async (c) => run(c, async (s) => ({ groups: await s.groups(c.req.valid("param").name) })));

  app.openapi(createRoute({
    method: "post", path: "/{name}/groups", tags, summary: "Create a group (people join by its invite link)",
    description: "Official Business Accounts only; up to 8 participants. Meta confirms it (id, invite link) by the group_lifecycle_update webhook.",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({ subject: z.string().min(1).max(128), description: z.string().max(2048).optional(), joinApprovalMode: z.enum(["approval_required", "auto_approve"]).optional() }) } } },
    },
    responses: { 200: json(anyData, "The group's id or Meta's request id"), ...errors },
  }), async (c) => run(c, (s) => s.createGroup(c.req.valid("param").name, c.req.valid("json"))));

  app.openapi(createRoute({
    method: "get", path: "/{name}/groups/{groupId}", tags, summary: "A group: subject, participants, invite link, join requests",
    request: { params: groupParams },
    responses: { 200: json(anyData, "The group"), ...errors },
  }), async (c) => run(c, (s) => { const p = c.req.valid("param"); return s.group(p.name, p.groupId); }));

  app.openapi(createRoute({
    method: "patch", path: "/{name}/groups/{groupId}", tags, summary: "Change a group's subject or description",
    request: { params: groupParams, body: { content: { "application/json": { schema: z.object({ subject: z.string().min(1).max(128).optional(), description: z.string().max(2048).optional() }) } } } },
    responses: { 200: json(anyData, "Updated"), ...errors },
  }), async (c) => run(c, async (s) => { const p = c.req.valid("param"); await s.updateGroup(p.name, p.groupId, c.req.valid("json")); return { updated: true }; }));

  app.openapi(createRoute({
    method: "delete", path: "/{name}/groups/{groupId}", tags, summary: "Delete a group (everyone is removed)",
    request: { params: groupParams },
    responses: { 200: json(anyData, "Deleted"), ...errors },
  }), async (c) => run(c, async (s) => { const p = c.req.valid("param"); await s.deleteGroup(p.name, p.groupId); return { deleted: true }; }));

  app.openapi(createRoute({
    method: "post", path: "/{name}/groups/{groupId}/invite-link", tags, summary: "Get the invite link, or reset it (the old ones stop working)",
    request: { params: groupParams, body: { content: { "application/json": { schema: z.object({ reset: z.boolean().optional() }) } } } },
    responses: { 200: json(anyData, "The invite link"), ...errors },
  }), async (c) => run(c, async (s) => { const p = c.req.valid("param"); return { inviteLink: await s.groupInviteLink(p.name, p.groupId, c.req.valid("json").reset === true) }; }));

  app.openapi(createRoute({
    method: "delete", path: "/{name}/groups/{groupId}/participants", tags, summary: "Remove participants (they cannot join again by the link)",
    request: { params: groupParams, body: { content: { "application/json": { schema: z.object({ participants: z.array(z.string().min(1)).min(1).max(8) }) } } } },
    responses: { 200: json(anyData, "Removed and failed"), ...errors },
  }), async (c) => run(c, (s) => { const p = c.req.valid("param"); return s.removeGroupParticipants(p.name, p.groupId, c.req.valid("json").participants); }));

  app.openapi(createRoute({
    method: "get", path: "/{name}/groups/{groupId}/join-requests", tags, summary: "Pending join requests (groups with approval)",
    request: { params: groupParams },
    responses: { 200: json(anyData, "The join requests"), ...errors },
  }), async (c) => run(c, async (s) => { const p = c.req.valid("param"); return { joinRequests: await s.groupJoinRequests(p.name, p.groupId) }; }));

  app.openapi(createRoute({
    method: "post", path: "/{name}/groups/{groupId}/join-requests", tags, summary: "Approve or reject join requests",
    request: { params: groupParams, body: { content: { "application/json": { schema: z.object({ requests: z.array(z.string().min(1)).min(1), approve: z.boolean() }) } } } },
    responses: { 200: json(anyData, "Done and failed"), ...errors },
  }), async (c) => run(c, (s) => { const p = c.req.valid("param"); const b = c.req.valid("json"); return s.answerGroupJoinRequests(p.name, p.groupId, b.requests, b.approve); }));

  app.openapi(createRoute({
    method: "post", path: "/{name}/groups/{groupId}/pin", tags, summary: "Pin (1–30 days) or unpin a message in the group",
    request: { params: groupParams, body: { content: { "application/json": { schema: z.object({ messageId: z.string().min(1), pin: z.boolean(), days: z.number().int().min(1).max(30).optional() }) } } } },
    responses: { 200: json(anyData, "Sent"), ...errors },
  }), async (c) => run(c, (s) => { const p = c.req.valid("param"); const b = c.req.valid("json"); return s.pinGroupMessage(p.name, p.groupId, b.messageId, b.pin, b.days); }));

  app.openapi(createRoute({
    method: "get", path: "/{name}/coexistence", tags, summary: "Whether the number is also on the WhatsApp Business app, and what its sync has done",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "Coexistence status and sync progress"), ...errors },
  }), async (c) => run(c, (s) => s.coexistence(c.req.valid("param").name)));

  app.openapi(createRoute({
    method: "post", path: "/{name}/coexistence/sync", tags, summary: "Ask Meta for the WhatsApp Business app's contacts or chat history",
    description: "Each once per onboarding, within 24 hours of it. The history (up to 6 months, no groups) arrives in chunks by the history webhook; the business may decline to share it.",
    request: { params: z.object({ name: nameParam }), body: { content: { "application/json": { schema: z.object({ what: z.enum(["contacts", "history"]) }) } } } },
    responses: { 200: json(anyData, "The sync state"), ...errors },
  }), async (c) => run(c, (s) => s.requestAppSync(c.req.valid("param").name, c.req.valid("json").what)));

  app.openapi(createRoute({
    method: "post", path: "/{name}/thread-control", tags, summary: "Pass a conversation to another app or role, take it, or release it",
    description: "Conversation routing (set up in Meta Business Suite). While another app answers, the agent stays quiet in that chat.",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({
        to: z.string().min(1).max(200), action: z.enum(["pass", "take", "release"]),
        targetRole: z.enum(["ai_agent", "ctwa", "customer_service", "escalation", "marketing", "utility"]).optional(),
        metadata: z.string().max(2000).optional(),
      }) } } },
    },
    responses: { 200: json(anyData, "Who answers now"), ...errors },
  }), async (c) => run(c, (s) => { const b = c.req.valid("json"); return s.threadControl(c.req.valid("param").name, b.to, b.action, { ...(b.targetRole ? { targetRole: b.targetRole } : {}), ...(b.metadata ? { metadata: b.metadata } : {}) }); }));

  const onOff = z.enum(["ENABLED", "DISABLED"]);
  const hhmm = z.string().regex(/^\d{4}$/);
  const callSettingsSchema = z.object({
    status: onOff.optional(),
    callIconVisibility: z.enum(["DEFAULT", "DISABLE_ALL"]).optional(),
    callbackPermissionStatus: onOff.optional(),
    callHours: z.object({
      status: onOff.optional(), timezoneId: z.string().max(64).optional(),
      weeklyOperatingHours: z.array(z.object({ dayOfWeek: z.string(), openTime: hhmm, closeTime: hhmm })).max(14).optional(),
      holidaySchedule: z.array(z.object({ date: z.string(), startTime: hhmm, endTime: hhmm })).max(20).optional(),
    }).optional(),
    sip: z.object({
      status: onOff.optional(),
      servers: z.array(z.object({ hostname: z.string().min(3).max(253), port: z.number().int().min(1).max(65535).optional(), requestUriUserParams: z.record(z.string(), z.string().max(128)).optional() })).max(1).optional(),
    }).optional(),
  });

  app.openapi(createRoute({
    method: "get", path: "/{name}/calling", tags, summary: "Voice calls: the number's calling settings (Meta) and what Polpo does with incoming calls",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "The calling settings"), ...errors },
  }), async (c) => run(c, (s) => s.callSettings(c.req.valid("param").name)));

  app.openapi(createRoute({
    method: "put", path: "/{name}/calling", tags, summary: "Change the calling settings at Meta (on/off, call button, hours, callback permission, SIP)",
    description: "Calling needs a messaging limit of 2,000 or more. WhatsApp apps can take up to 7 days to show changes. With SIP on, calls go to the SIP server and the call endpoints below are not used.",
    request: { params: z.object({ name: nameParam }), body: { content: { "application/json": { schema: callSettingsSchema } } } },
    responses: { 200: json(anyData, "The settings now"), ...errors },
  }), async (c) => run(c, (s) => s.setCallSettings(c.req.valid("param").name, c.req.valid("json"))));

  app.openapi(createRoute({
    method: "get", path: "/{name}/calling/permission", tags, summary: "Whether the business may call this person (their permission, calls and requests left)",
    request: { params: z.object({ name: nameParam }), query: z.object({ to: z.string().min(1).max(200) }) },
    responses: { 200: json(anyData, "The permission"), ...errors },
  }), async (c) => run(c, (s) => s.callPermission(c.req.valid("param").name, c.req.valid("query").to)));

  app.openapi(createRoute({
    method: "post", path: "/{name}/calls", tags, summary: "Call someone who gave their permission (the voice engine's offer SDP)",
    request: { params: z.object({ name: nameParam }), body: { content: { "application/json": { schema: z.object({ to: z.string().min(1).max(200), sdp: z.string().min(1).max(20_000), callbackData: z.string().max(512).optional() }) } } } },
    responses: { 200: json(anyData, "The call's id"), ...errors },
  }), async (c) => run(c, (s) => { const b = c.req.valid("json"); return s.startCall(c.req.valid("param").name, b.to, b.sdp, b.callbackData); }));

  app.openapi(createRoute({
    method: "post", path: "/{name}/calls/{callId}/{action}", tags, summary: "Answer (pre_accept / accept with the answer SDP), reject or end a call",
    request: {
      params: z.object({ name: nameParam, callId: z.string().min(1).max(200), action: z.enum(["pre_accept", "accept", "reject", "terminate"]) }),
      body: { content: { "application/json": { schema: z.object({ sdp: z.string().max(20_000).optional(), callbackData: z.string().max(512).optional() }) } } },
    },
    responses: { 200: json(anyData, "Done"), ...errors },
  }), async (c) => run(c, async (s) => { const p = c.req.valid("param"); await s.callAction(p.name, p.callId, p.action, c.req.valid("json")); return { ok: true }; }));

  const flowParams = z.object({ name: nameParam, flowId: z.string().regex(/^\d{5,30}$/).describe("The flow's id") });
  const flowCategories = z.array(z.enum(["SIGN_UP", "SIGN_IN", "APPOINTMENT_BOOKING", "LEAD_GENERATION", "CONTACT_US", "CUSTOMER_SUPPORT", "SURVEY", "OTHER"])).min(1);

  app.openapi(createRoute({
    method: "get", path: "/{name}/flows", tags, summary: "WhatsApp Flows (forms inside WhatsApp) of the account",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "The flows"), ...errors },
  }), async (c) => run(c, async (s) => ({ flows: await s.flows(c.req.valid("param").name) })));

  app.openapi(createRoute({
    method: "post", path: "/{name}/flows", tags, summary: "Create a flow (a draft, or published)",
    description: "endpoint: Meta sends the flow's data requests to this instance (business.flowEndpoints forwards them; without one, Polpo completes the flow with the data). Set up the encryption first.",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({
        name: z.string().min(1).max(200), categories: flowCategories, flowJson: z.string().max(10_000_000).optional().describe("The Flow JSON"),
        publish: z.boolean().optional(), cloneFlowId: z.string().optional(), endpoint: z.boolean().optional(),
      }) } } },
    },
    responses: { 200: json(anyData, "The new flow's id and Meta's validation errors"), ...errors },
  }), async (c) => run(c, (s) => s.createFlow(c.req.valid("param").name, c.req.valid("json"))));

  app.openapi(createRoute({
    method: "get", path: "/{name}/flows/encryption", tags, summary: "Whether the flows' data endpoint encryption is set up",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "The state"), ...errors },
  }), async (c) => run(c, (s) => s.flowEncryption(c.req.valid("param").name)));

  app.openapi(createRoute({
    method: "post", path: "/{name}/flows/encryption", tags, summary: "Set up the flows' data endpoint encryption (a new key pair)",
    description: "The private key is kept in the vault; the public key replaces the number's previous one at Meta.",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "The state"), ...errors },
  }), async (c) => run(c, (s) => s.setupFlowEncryption(c.req.valid("param").name)));

  app.openapi(createRoute({
    method: "get", path: "/{name}/flows/{flowId}", tags, summary: "A flow: state, validation errors, preview link, Flow JSON",
    request: { params: flowParams },
    responses: { 200: json(anyData, "The flow"), ...errors },
  }), async (c) => run(c, (s) => { const p = c.req.valid("param"); return s.flow(p.name, p.flowId); }));

  app.openapi(createRoute({
    method: "patch", path: "/{name}/flows/{flowId}", tags, summary: "Rename a flow, change its categories, turn its data endpoint on or off",
    request: { params: flowParams, body: { content: { "application/json": { schema: z.object({ name: z.string().min(1).max(200).optional(), categories: flowCategories.optional(), endpoint: z.boolean().optional() }) } } } },
    responses: { 200: json(anyData, "The flow"), ...errors },
  }), async (c) => run(c, (s) => { const p = c.req.valid("param"); return s.updateFlow(p.name, p.flowId, c.req.valid("json")); }));

  app.openapi(createRoute({
    method: "put", path: "/{name}/flows/{flowId}/json", tags, summary: "Upload a flow's Flow JSON",
    request: { params: flowParams, body: { content: { "application/json": { schema: z.object({ flowJson: z.string().min(2).max(10_000_000) }) } } } },
    responses: { 200: json(anyData, "Meta's validation errors (empty: valid)"), ...errors },
  }), async (c) => run(c, async (s) => { const p = c.req.valid("param"); return { validationErrors: await s.setFlowJson(p.name, p.flowId, c.req.valid("json").flowJson) }; }));

  for (const [action, summary] of [["publish", "Publish a flow (it can then be sent)"], ["deprecate", "Deprecate a published flow (it can no longer be sent)"], ["preview", "A new preview link (the old one stops working)"]] as const) {
    app.openapi(createRoute({
      method: "post", path: `/{name}/flows/{flowId}/${action}`, tags, summary,
      request: { params: flowParams },
      responses: { 200: json(anyData, "Done"), ...errors },
    }), async (c) => run(c, async (s) => {
      const p = c.req.valid("param");
      if (action === "preview") return { preview: await s.refreshFlowPreview(p.name, p.flowId) };
      if (action === "publish") await s.publishFlow(p.name, p.flowId); else await s.deprecateFlow(p.name, p.flowId);
      return { [action === "publish" ? "published" : "deprecated"]: true };
    }));
  }

  app.openapi(createRoute({
    method: "delete", path: "/{name}/flows/{flowId}", tags, summary: "Delete a draft flow",
    request: { params: flowParams },
    responses: { 200: json(anyData, "Deleted"), ...errors },
  }), async (c) => run(c, async (s) => { const p = c.req.valid("param"); await s.deleteFlow(p.name, p.flowId); return { deleted: true }; }));

  const qrParams = z.object({ name: nameParam, code: z.string().min(1).describe("The QR code's code") });
  const qrMessage = z.string().min(1).max(140).describe("The message already typed when the chat opens (≤ 140)");

  app.openapi(createRoute({
    method: "get", path: "/{name}/qr-codes", tags, summary: "QR codes and short links that open the chat with a message typed",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "The QR codes"), ...errors },
  }), async (c) => run(c, async (s) => ({ qrCodes: await s.qrCodes(c.req.valid("param").name) })));

  app.openapi(createRoute({
    method: "post", path: "/{name}/qr-codes", tags, summary: "Create a QR code / short link (wa.me/message/…)",
    description: "The image link (qrImageUrl) comes only now. Up to 2,000 per number; they do not expire.",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({ message: qrMessage, format: z.enum(["SVG", "PNG"]).optional().describe("The QR image (default SVG)") }) } } },
    },
    responses: { 200: json(anyData, "The QR code"), ...errors },
  }), async (c) => run(c, (s) => { const b = c.req.valid("json"); return s.createQrCode(c.req.valid("param").name, b.message, b.format); }));

  app.openapi(createRoute({
    method: "put", path: "/{name}/qr-codes/{code}", tags, summary: "Change a QR code's message (same code, same link)",
    request: { params: qrParams, body: { content: { "application/json": { schema: z.object({ message: qrMessage }) } } } },
    responses: { 200: json(anyData, "The QR code"), ...errors },
  }), async (c) => run(c, (s) => { const p = c.req.valid("param"); return s.updateQrCode(p.name, p.code, c.req.valid("json").message); }));

  app.openapi(createRoute({
    method: "delete", path: "/{name}/qr-codes/{code}", tags, summary: "Delete a QR code (its link stops working)",
    request: { params: qrParams },
    responses: { 200: json(anyData, "Deleted"), ...errors },
  }), async (c) => run(c, async (s) => { const p = c.req.valid("param"); await s.deleteQrCode(p.name, p.code); return { code: p.code, deleted: true }; }));

  app.openapi(createRoute({
    method: "post", path: "/{name}/block", tags, summary: "Block or unblock contacts",
    description: "Meta blocks only people who wrote in the last 24 hours; a blocked contact cannot write to the number and nothing is sent to them.",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({ users: z.array(z.string().min(1)).min(1).max(1000), block: z.boolean(), by: z.string().max(80).optional() }) } } },
    },
    responses: { 200: json(anyData, "Done and failed"), ...errors },
  }), async (c) => run(c, async (s) => {
    const b = c.req.valid("json");
    return s.block(c.req.valid("param").name, b.users, b.block, b.by ?? "operator");
  }));

  app.openapi(createRoute({
    method: "get", path: "/{name}/blocked", tags, summary: "Blocked contacts (at Meta)",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "Blocked"), ...errors },
  }), async (c) => run(c, async (s) => ({ blocked: await s.blocked(c.req.valid("param").name) })));

  app.openapi(createRoute({
    method: "get", path: "/{name}/analytics", tags, summary: "Analytics: messages, pricing, templates",
    description: "messages: sent and delivered (granularity HALF_HOUR, DAY, MONTH); pricing: cost and volume per category (DAILY, HALF_HOUR, MONTHLY; "
      + "dimensions COUNTRY, PHONE, PRICING_CATEGORY, PRICING_TYPE, TIER); templates: sent, delivered, read, clicked per template (DAILY, up to 10 ids, 90 days). "
      + "Conversation analytics are retired by Meta (November 2026).",
    request: {
      params: z.object({ name: nameParam }),
      query: z.object({
        kind: z.enum(["messages", "pricing", "templates"]), start: z.coerce.number().int(), end: z.coerce.number().int(),
        granularity: z.string().optional(), templateIds: z.string().optional(), dimensions: z.string().optional(),
      }),
    },
    responses: { 200: json(anyData, "Meta's data points"), ...errors },
  }), async (c) => run(c, async (s) => {
    const q = c.req.valid("query");
    const list = (v?: string) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    return s.analytics(c.req.valid("param").name, q.kind, {
      start: q.start, end: q.end, ...(q.granularity ? { granularity: q.granularity } : {}),
      ...(q.templateIds ? { templateIds: list(q.templateIds) } : {}), ...(q.dimensions ? { dimensions: list(q.dimensions) } : {}),
    });
  }));

  app.openapi(createRoute({
    method: "post", path: "/{name}/phone", tags, summary: "Phone number: register, deregister, two-step PIN, verification code, subscribe the app",
    request: {
      params: z.object({ name: nameParam }),
      body: { content: { "application/json": { schema: z.object({
        action: z.enum(["register", "deregister", "set_pin", "request_code", "verify_code", "subscribe_app"]),
        pin: z.string().regex(/^\d{6}$/).optional(), code: z.string().regex(/^\d{4,8}$/).optional(), method: z.enum(["SMS", "VOICE"]).optional(), language: z.string().optional(),
      }) } } },
    },
    responses: { 200: json(anyData, "Done"), ...errors },
  }), async (c) => run(c, async (s) => {
    const b = c.req.valid("json");
    await s.phoneAction(c.req.valid("param").name, b);
    return { action: b.action, done: true };
  }));

  app.openapi(createRoute({
    method: "get", path: "/{name}/webhook-override", tags, summary: "This number's callback at Meta (one app shared by several instances)",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "The callback URL here and Meta's configuration"), ...errors },
  }), async (c) => run(c, (s) => s.webhookOverride(c.req.valid("param").name)));

  app.openapi(createRoute({
    method: "put", path: "/{name}/webhook-override", tags, summary: "Point this number's deliveries at this instance (or back to the app's callback)",
    description: "set: true overrides the callback for this phone number with this instance's (POLPO_PUBLIC_URL) and its verify token; false removes the override.",
    request: { params: z.object({ name: nameParam }), body: { content: { "application/json": { schema: z.object({ set: z.boolean() }) } } } },
    responses: { 200: json(anyData, "The configuration"), ...errors },
  }), async (c) => run(c, (s) => s.webhookOverride(c.req.valid("param").name, c.req.valid("json").set)));

  app.openapi(createRoute({
    method: "get", path: "/{name}/account-events", tags, summary: "Account updates from Meta",
    description: "Quality rating and messaging limit changes, display name reviews, template status / quality / category changes, capabilities, alerts, newest first.",
    request: { params: z.object({ name: nameParam }), query: z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }) },
    responses: { 200: json(anyData, "Events"), ...errors },
  }), async (c) => run(c, async (s) => ({ events: s.accountEvents(c.req.valid("param").name, c.req.valid("query").limit ?? 50) })));


  app.openapi(createRoute({
    method: "get", path: "/{name}/templates", tags, summary: "The account's message templates",
    request: { params: z.object({ name: nameParam }), query: z.object({ refresh: z.enum(["true", "false"]).optional() }) },
    responses: { 200: json(anyData, "Templates (name, language, status, category, components)"), ...errors },
  }), async (c) => run(c, (s) => s.templates(c.req.valid("param").name, { refresh: c.req.valid("query").refresh === "true" })));

  app.openapi(createRoute({
    method: "post", path: "/{name}/templates/sync", tags, summary: "Sync the templates from Meta",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "Templates"), ...errors },
  }), async (c) => run(c, (s) => s.templates(c.req.valid("param").name, { refresh: true })));

  app.openapi(createRoute({
    method: "get", path: "/{name}/pending", tags, summary: "Sends waiting for approval",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "Pending sends, oldest first"), ...errors },
  }), async (c) => run(c, async (s) => ({ pending: await s.pending(c.req.valid("param").name) })));

  app.openapi(createRoute({
    method: "post", path: "/{name}/pending/{id}/approve", tags, summary: "Approve a queued template: it is sent now",
    description: "The rules are checked again (opt-out, caps, template).",
    request: {
      params: z.object({ name: nameParam, id: z.string().openapi({ param: { name: "id", in: "path" } }) }),
      body: { content: { "application/json": { schema: z.object({ by: z.string().max(120).optional() }) } }, required: false },
    },
    responses: { 200: json(anyData, "Sent"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name, id } = c.req.valid("param");
    const by = ((await c.req.json().catch(() => ({}))) as { by?: string }).by ?? "operator";
    return s.approve(name, id, by);
  }));

  app.openapi(createRoute({
    method: "post", path: "/{name}/pending/{id}/reject", tags, summary: "Reject a queued template",
    request: {
      params: z.object({ name: nameParam, id: z.string().openapi({ param: { name: "id", in: "path" } }) }),
      body: { content: { "application/json": { schema: z.object({ by: z.string().max(120).optional(), reason: z.string().max(500).optional() }) } }, required: false },
    },
    responses: { 200: json(anyData, "Rejected"), ...errors },
  }), async (c) => run(c, async (s) => {
    const { name, id } = c.req.valid("param");
    const b = (await c.req.json().catch(() => ({}))) as { by?: string; reason?: string };
    await s.reject(name, id, b.by ?? "operator", b.reason);
    return { id, status: "rejected" };
  }));

  app.openapi(createRoute({
    method: "post", path: "/{name}/test", tags, summary: "Test the channel at Meta",
    description: "Reads the phone number with the access token: display number, verified name, quality rating and messaging limit tier when Graph returns them.",
    request: { params: z.object({ name: nameParam }) },
    responses: { 200: json(anyData, "The phone number"), ...errors },
  }), async (c) => run(c, (s) => s.testDetails(c.req.valid("param").name)));

  return app;
}
