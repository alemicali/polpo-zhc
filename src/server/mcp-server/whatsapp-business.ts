/**
 * WhatsApp Business (Meta Cloud API) from an MCP client (and Polpo's chat, bridged): the channel's
 * status (configured / receiving, secrets set, callback URL, Funnel command), its webhook event
 * log, templates, a contact's conversation and window, sends and the approval of queued templates.
 *
 * Secrets never pass through here: the access token, app secret and verify token are entered in
 * the dashboard (setup_url / polpo_setup_wait with setup ids `wabiz:<channel>:<kind>`). Sends are
 * real and cost money: they need confirm: true after the person saw them. Polpo (in its chat) only
 * queues templates for an operator's approval when the channel asks for it.
 */
import { z } from "zod";
import {
  READ, apiError, apiGet, apiSend, confirmParam, enc, fail, looseObject, ok, qs, short,
  type McpDeps, type Register,
} from "./kit.js";
import { setupHandoffs } from "./setup.js";

const SEND = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;
const channelParam = z.string().min(1).optional().describe("The WhatsApp Business channel's name (default: the only one)");
const toParam = z.string().min(1).describe("The contact: phone number with country code (+39…) or wa_id");

interface ChannelStatus {
  channel: string; state: string; secrets: Record<string, boolean>; missing: string[]; callbackUrl?: string; funnelCommand: string;
  audience: string; agent?: string; inbound: boolean; counts: Record<string, number>; pendingApprovals: number; sentToday: number;
  limits: { businessInitiatedPerDay: number }; lastEventAt?: string; lastError?: string;
  phone?: { qualityRating?: string; messagingLimitTier?: string; displayPhoneNumber?: string };
}

async function pickChannel(deps: McpDeps, channel: string | undefined): Promise<{ ok: true; name: string; all: ChannelStatus[] } | { ok: false; res: ReturnType<typeof fail> }> {
  const r = await apiGet(deps, "/whatsapp-business");
  if (!r.ok) return { ok: false, res: apiError(r, "Reading the WhatsApp Business channels") };
  const all = ((r.data as { channels?: ChannelStatus[] })?.channels ?? []);
  if (channel) {
    if (!all.some((c) => c.channel === channel)) return { ok: false, res: fail(`No WhatsApp Business channel "${channel}" (${all.map((c) => c.channel).join(", ") || "none: create one with polpo_channel_save type whatsapp-business"}).`) };
    return { ok: true, name: channel, all };
  }
  if (all.length === 1) return { ok: true, name: all[0]!.channel, all };
  return { ok: false, res: fail(all.length ? `Say which channel: ${all.map((c) => c.channel).join(", ")}.` : "No WhatsApp Business channel: create one with polpo_channel_save (type whatsapp-business).") };
}

const SECRET_WHAT: Record<string, string> = {
  accessToken: "access token (a system user's, with whatsapp_business_messaging and whatsapp_business_management)",
  appSecret: "app secret (Meta app → Settings → Basic)",
  verifyToken: "verify token (or generate one in the dashboard)",
};

export function registerWaBusinessTools(tool: Register, deps: McpDeps): void {
  const isPolpo = () => deps.principal?.actor === "polpo";

  tool("channels", "polpo_wabiz_contact", {
    title: "Record a contact's opt-in or opt-out",
    description: "Record that a WhatsApp Business contact opted in to business-initiated messages (marketing templates need it) or opted out (nothing "
      + "is sent to them any more, templates included, until they opt in again). source: where it was given (a form, a call…). Needs the admin scope.",
    inputSchema: {
      channel: channelParam,
      contact: toParam,
      opt_in: z.boolean().describe("true: opted in; false: opted out"),
      source: z.string().max(200).optional().describe("Where it was given (default: operator)"),
    },
    outputSchema: { channel: z.string(), contact: looseObject },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ channel, contact, opt_in, source }) => {
    const p = await pickChannel(deps, channel);
    if (!p.ok) return p.res;
    const waId = contact.trim();
    const r = await apiSend(deps, "PUT", `/whatsapp-business/${enc(p.name)}/contacts/${enc(waId)}/opt-in`, { optIn: opt_in, ...(source ? { source } : {}) });
    if (!r.ok) return apiError(r, `Recording ${waId}'s ${opt_in ? "opt-in" : "opt-out"}`);
    return ok(opt_in ? `${waId} opted in on ${p.name}.` : `${waId} opted out on ${p.name}: nothing will be sent to them.`, { channel: p.name, contact: r.data as Record<string, unknown> });
  });

  tool("channels", "polpo_wabiz_contact_erase", {
    title: "Erase a contact (GDPR)",
    description: "Erase a WhatsApp Business contact and every message kept for them (a GDPR erasure request). It cannot be undone. Needs confirm: true "
      + "after the person agreed, and the admin scope.",
    inputSchema: { channel: channelParam, contact: toParam, confirm: confirmParam("erase the contact and its messages") },
    outputSchema: { channel: z.string(), contact: z.string(), erased: z.boolean() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ channel, contact, confirm }) => {
    const p = await pickChannel(deps, channel);
    if (!p.ok) return p.res;
    const waId = contact.trim();
    if (confirm !== true) return fail(`Erasing ${waId} deletes the contact and every message kept for them on ${p.name}, for good: ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "DELETE", `/whatsapp-business/${enc(p.name)}/contacts/${enc(waId)}`);
    if (!r.ok) return r.status === 404 ? fail(`No contact ${waId} on ${p.name}.`) : apiError(r, `Erasing ${waId}`);
    return ok(`Erased ${waId} and their messages from ${p.name}.`, { channel: p.name, contact: waId, erased: true });
  });

  tool("channels", "polpo_wabiz_status", {
    title: "WhatsApp Business status",
    description: "A WhatsApp Business (Meta Cloud API) channel: configured / receiving / not configured, what is missing (ids, secrets — only whether they "
      + "are set, never their values — gateway.agent), the callback URL Meta must call and the Tailscale Funnel command that exposes it, who it talks to "
      + "(customers → its agent, or operators), webhook counts, sends waiting for approval, business-initiated messages sent today against the cap, and "
      + "(after a test) the number's quality rating and messaging tier. test: true checks the token and the number at Meta.",
    inputSchema: { channel: channelParam, test: z.boolean().optional().describe("Check the access token and the phone number at Meta now") },
    outputSchema: { channel: z.string(), status: looseObject, test: looseObject.optional(), setup_url: z.string().optional(), setup_ids: z.array(z.string()).optional(), next_step: z.string().optional() },
    annotations: READ,
  }, async ({ channel, test }) => {
    const p = await pickChannel(deps, channel);
    if (!p.ok) return p.res;
    const r = await apiGet(deps, `/whatsapp-business/${enc(p.name)}/status`);
    if (!r.ok) return apiError(r, `Reading ${p.name}`);
    const s = r.data as ChannelStatus;
    let tested: Record<string, unknown> | undefined;
    if (test) {
      const t = await apiSend(deps, "POST", `/whatsapp-business/${enc(p.name)}/test`);
      tested = t.ok ? { ok: true, ...(t.data as object) } : { ok: false, error: t.error };
    }
    const secretsMissing = Object.entries(s.secrets).filter(([, set]) => !set).map(([k]) => k);
    const handoff = secretsMissing.length
      ? setupHandoffs(deps, secretsMissing.map((k) => ({ target: { kind: "wabiz" as const, item: p.name, field: k }, what: SECRET_WHAT[k] ?? k })))
      : {};
    const lines = [
      `${p.name}: ${s.state}${s.missing.length ? ` (missing: ${s.missing.join(", ")})` : ""}`,
      `audience: ${s.audience}${s.agent ? ` → ${s.agent}` : ""}; inbound ${s.inbound ? "on" : "off"}`,
      `callback URL: ${s.callbackUrl ?? "POLPO_PUBLIC_URL is not set"}; expose it with: ${s.funnelCommand}`,
      `webhooks: ${Object.entries(s.counts).map(([k, v]) => `${k} ${v}`).join(", ")}${s.lastEventAt ? `; last ${s.lastEventAt}` : ""}${s.lastError ? `; last problem: ${s.lastError}` : ""}`,
      `waiting for approval: ${s.pendingApprovals}; business-initiated today: ${s.sentToday}/${s.limits.businessInitiatedPerDay}`,
      ...(s.phone ? [`number: ${s.phone.displayPhoneNumber ?? "?"} quality ${s.phone.qualityRating ?? "?"} tier ${s.phone.messagingLimitTier ?? "?"}`] : []),
      ...(tested ? [`test: ${tested.ok ? "ok" : `failed: ${String(tested.error)}`}`] : []),
      ...(secretsMissing.length ? [(handoff as { next_step: string }).next_step] : []),
    ];
    return ok(lines.join("\n"), { channel: p.name, status: s as unknown as Record<string, unknown>, ...(tested ? { test: tested } : {}), ...handoff });
  });

  tool("channels", "polpo_wabiz_events", {
    title: "WhatsApp Business webhook events",
    description: "A WhatsApp Business channel's webhook deliveries, newest first: accepted, ignored (another number, nothing to do), rejected (signature, "
      + "size, rate, not configured) or error, with the reason. Never message text: types, lengths and masked contacts only. id: one delivery in full.",
    inputSchema: {
      channel: channelParam,
      outcome: z.array(z.enum(["accepted", "ignored", "rejected", "error"])).optional().describe("Only these outcomes"),
      limit: z.number().int().min(1).max(100).optional().describe("How many (default 20)"),
      cursor: z.string().optional().describe("next_cursor of the previous page"),
      id: z.string().optional().describe("One delivery in full"),
    },
    outputSchema: { channel: z.string(), events: z.array(looseObject).optional(), event: looseObject.optional(), next_cursor: z.string().nullable().optional(), counts: looseObject.optional() },
    annotations: READ,
  }, async ({ channel, outcome, limit, cursor, id }) => {
    const p = await pickChannel(deps, channel);
    if (!p.ok) return p.res;
    if (id) {
      const r = await apiGet(deps, `/whatsapp-business/${enc(p.name)}/events/${enc(id)}`);
      if (!r.ok) return apiError(r, `Reading delivery ${id}`);
      return ok(JSON.stringify(r.data, null, 1), { channel: p.name, event: r.data as Record<string, unknown> });
    }
    const r = await apiGet(deps, `/whatsapp-business/${enc(p.name)}/events${qs({ limit: limit ?? 20, cursor, outcome: outcome?.join(",") })}`);
    if (!r.ok) return apiError(r, `Reading ${p.name}'s events`);
    const d = r.data as { events: Array<Record<string, unknown>>; nextCursor?: string; counts: Record<string, number> };
    const lines = d.events.map((e) => `- ${String(e.receivedAt)} ${String(e.outcome)} ${String(e.httpStatus)} ${String(e.eventType ?? "")} ${short(e.reason ?? e.action ?? "", 140)} (${String(e.id)})`);
    return ok(`${p.name}: ${Object.entries(d.counts).map(([k, v]) => `${k} ${v}`).join(", ")}\n${lines.join("\n") || "no deliveries yet"}`,
      { channel: p.name, events: d.events, next_cursor: d.nextCursor ?? null, counts: d.counts });
  });

  tool("channels", "polpo_wabiz_templates", {
    title: "WhatsApp Business templates",
    description: "The account's message templates (name, language, status: only APPROVED can be sent, category, body with its {{parameters}}), and which "
      + "categories this channel allows. refresh: sync from Meta first.",
    inputSchema: { channel: channelParam, refresh: z.boolean().optional().describe("Sync from Meta first") },
    outputSchema: { channel: z.string(), templates: z.array(looseObject), synced_at: z.string().optional() },
    annotations: READ,
  }, async ({ channel, refresh }) => {
    const p = await pickChannel(deps, channel);
    if (!p.ok) return p.res;
    const r = await apiGet(deps, `/whatsapp-business/${enc(p.name)}/templates${qs({ refresh: refresh ? "true" : undefined })}`);
    if (!r.ok) return apiError(r, `Reading ${p.name}'s templates`);
    const d = r.data as { templates: Array<{ name: string; language: string; status: string; category: string; components: Array<{ type: string; text?: string }> }>; syncedAt?: string };
    const lines = d.templates.map((t) => `- ${t.name} (${t.language}) ${t.status} ${t.category}: ${short(t.components.find((c) => c.type.toUpperCase() === "BODY")?.text ?? "", 160)}`);
    return ok(lines.join("\n") || "No templates: create them in Meta's WhatsApp Manager, then refresh.",
      { channel: p.name, templates: d.templates as unknown as Array<Record<string, unknown>>, ...(d.syncedAt ? { synced_at: d.syncedAt } : {}) });
  });

  tool("channels", "polpo_wabiz_conversation", {
    title: "A WhatsApp Business conversation",
    description: "A contact's conversation on a WhatsApp Business channel: recent messages, whether the 24-hour window is open (free-form messages) or "
      + "closed (templates only), opt-in and opt-out. Without `to`: the contacts, newest first.",
    inputSchema: { channel: channelParam, to: toParam.optional(), limit: z.number().int().min(1).max(100).optional().describe("How many messages (or contacts)") },
    outputSchema: { channel: z.string(), conversation: looseObject.optional(), contacts: z.array(looseObject).optional() },
    annotations: READ,
  }, async ({ channel, to, limit }) => {
    const p = await pickChannel(deps, channel);
    if (!p.ok) return p.res;
    if (!to) {
      const r = await apiGet(deps, `/whatsapp-business/${enc(p.name)}/contacts${qs({ limit: limit ?? 50 })}`);
      if (!r.ok) return apiError(r, `Reading ${p.name}'s contacts`);
      const contacts = (r.data as { contacts: Array<Record<string, any>> }).contacts;
      return ok(contacts.map((c) => `- ${c.name ?? ""} ${c.waId} window ${c.window?.open ? "open" : "closed"}${c.optOut ? " opted out" : ""}`).join("\n") || "No contacts yet.",
        { channel: p.name, contacts });
    }
    const r = await apiGet(deps, `/whatsapp-business/${enc(p.name)}/contacts/${enc(to)}${qs({ limit: limit ?? 20 })}`);
    if (!r.ok) return apiError(r, `Reading the conversation with ${to}`);
    const c = r.data as { contact: Record<string, any>; window: { open: boolean; closesAt?: string }; optedOut: boolean; messages: Array<Record<string, any>> };
    const lines = c.messages.map((m) => `- ${m.createdAt} ${m.direction === "in" ? "←" : "→"} [${m.status}] ${short(m.text ?? `(${m.type})`, 300)}`);
    return ok(`window: ${c.window.open ? `open until ${c.window.closesAt}` : "closed (templates only)"}; opted out: ${c.optedOut ? "yes" : "no"}\n${lines.join("\n") || "no messages"}`,
      { channel: p.name, conversation: c as unknown as Record<string, unknown> });
  });

  tool("channels", "polpo_wabiz_send", {
    title: "Send a WhatsApp Business message",
    description: "Send a free-form message to a contact of a WhatsApp Business channel: only inside the 24-hour window (the contact wrote in the last "
      + "24 hours); outside it use polpo_wabiz_send_template. Real and cannot be undone: show the person the message, then call with confirm: true.",
    inputSchema: {
      channel: channelParam, to: toParam, text: z.string().min(1).max(20_000).describe("The message (Markdown becomes WhatsApp formatting)"),
      reply_to: z.string().optional().describe("Quote this message (its wamid, from polpo_wabiz_conversation)"),
      confirm: confirmParam("send it (after the person saw it and agreed)"),
    },
    outputSchema: { sent: z.boolean(), ids: z.array(z.string()).optional() },
    annotations: SEND,
    scope: "polpo:messages",
  }, async ({ channel, to, text, reply_to, confirm }) => {
    const p = await pickChannel(deps, channel);
    if (!p.ok) return p.res;
    if (confirm !== true) return fail(`Sending to ${to} on ${p.name} is real: show the person the message, then call again with confirm: true.`);
    const r = await apiSend(deps, "POST", `/whatsapp-business/${enc(p.name)}/send`, { to, text, ...(reply_to ? { replyTo: reply_to } : {}), by: isPolpo() ? "polpo" : (deps.principal?.actor ?? "mcp") });
    if (!r.ok) return apiError(r, `Sending to ${to}`, r.status === 400 ? "Outside the window send an approved template (polpo_wabiz_send_template)." : undefined);
    const ids = (r.data as { ids?: string[] }).ids ?? [];
    return ok(`Sent to ${to} (${ids.join(", ")}).`, { sent: true, ids });
  });

  tool("channels", "polpo_wabiz_send_template", {
    title: "Send a WhatsApp Business template",
    description: "Send an approved template (a business-initiated message, also outside the 24-hour window): checked against the template (APPROVED, "
      + "body parameters), the allowed categories, the contact's opt-out and the daily caps. Costs money per message. From Polpo's chat it waits for "
      + "an operator's approval when the channel asks for it (business.approveTemplates). `to` may be a number nobody wrote from yet (a new "
      + "conversation: a template is the only way to write first); opt_in: true records that the person agreed to receive messages (needed for "
      + "marketing) with the send — only when they really did, and it never lifts an opt-out. Show the person the message, then call with confirm: true.",
    inputSchema: {
      channel: channelParam, to: toParam, template: z.string().min(1).describe("The template's name (polpo_wabiz_templates)"),
      language: z.string().optional().describe("Its language code (it, en_US…)"), params: z.array(z.string()).max(30).optional().describe("Body parameters in order"),
      reason: z.string().max(500).optional().describe("Why: shown to whoever approves it"),
      components: looseObject.optional().describe("Every other component the template needs (polpo_wabiz_templates says which): { header: { type: text | image | video | document | location, "
        + "text | link | mediaId | latitude, longitude… }, body: { name: value } (named parameters), buttons: [{ index, text (a URL's suffix) | payload (quick reply) | "
        + "couponCode | flowToken }], carousel: [{ header: { type: image | video, link | mediaId }, body: [..], buttons: [..] }], otp: the one-time code (authentication) }"),
      opt_in: z.boolean().optional().describe("Record the recipient's opt-in with this send: they agreed to receive WhatsApp messages from the business (marketing templates need it)"),
      opt_in_source: z.string().max(200).optional().describe("Where the consent was given (a form, a call, in the shop…); default: who sends"),
      confirm: confirmParam("send it (after the person saw it and agreed)"),
    },
    outputSchema: { status: z.enum(["sent", "pending_approval"]), ids: z.array(z.string()).optional(), id: z.string().optional() },
    annotations: SEND,
    scope: "polpo:messages",
  }, async ({ channel, to, template, language, params, reason, components, opt_in, opt_in_source, confirm }) => {
    const p = await pickChannel(deps, channel);
    if (!p.ok) return p.res;
    if (confirm !== true) return fail(`Sending template ${template} to ${to} is real and costs money: show the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "POST", `/whatsapp-business/${enc(p.name)}/send-template`, {
      to, template, ...(language ? { language } : {}), params: params ?? [], ...(reason ? { reason } : {}), ...(components ? { components } : {}),
      ...(opt_in ? { optIn: true, ...(opt_in_source ? { optInSource: opt_in_source } : {}) } : {}),
      queue: isPolpo(), by: isPolpo() ? "polpo" : (deps.principal?.actor ?? "mcp"),
    });
    if (!r.ok) return apiError(r, `Sending template ${template}`);
    const d = r.data as { status: "sent" | "pending_approval"; ids?: string[]; id?: string; note?: string };
    return ok(d.status === "sent" ? `Template ${template} sent to ${to} (${(d.ids ?? []).join(", ")}).` : `Queued for approval: ${d.note}`,
      { status: d.status, ...(d.ids ? { ids: d.ids } : {}), ...(d.id ? { id: d.id } : {}) });
  });

  tool("whatsapp-business", "polpo_wabiz_send_direct", {
    title: "WhatsApp Direct Send (utility message without a template)",
    description: "Outside the 24-hour window, send a utility message (an order update, a reminder, a confirmation — never marketing) without an approved "
      + "template: Meta generates the template from it. Only when the channel has business.directSend on (Meta allows it from a messaging limit of 100,000). "
      + "Optional link button; templateName names the generated template. Same rules as templates (opt-out, caps); from Polpo it waits for approval when "
      + "business.approveTemplates is on. action generated lists the templates Meta made. Sending needs confirm: true.",
    inputSchema: {
      channel: channelParam,
      action: z.enum(["send", "generated"]).optional().describe("Default send"),
      to: z.string().optional().describe("send: phone number, BSUID or chat id"),
      text: z.string().max(1024).optional().describe("send: the message (utility content only)"),
      button: z.object({ text: z.string().max(20), url: z.string() }).optional().describe("send: a link button"),
      templateName: z.string().optional().describe("send: name for the template Meta generates (lowercase, digits, _)"),
      reason: z.string().max(500).optional().describe("send: why (shown to the approver)"),
      confirm: confirmParam("send it (after the person saw it and agreed)"),
    },
    outputSchema: { status: z.enum(["sent", "pending_approval", "listed"]), ids: z.array(z.string()).optional(), id: z.string().optional(), templates: z.array(looseObject).optional() },
    annotations: SEND,
    scope: "polpo:messages",
  }, async (a) => {
    const p = await pickChannel(deps, a.channel);
    if (!p.ok) return p.res;
    if (a.action === "generated") {
      const r = await apiGet(deps, `/whatsapp-business/${enc(p.name)}/generated-templates`);
      if (!r.ok) return apiError(r, "Listing the generated templates");
      const list = ((r.data as { templates?: Array<Record<string, any>> }).templates ?? []);
      return ok(list.length ? list.map((t) => `${t.name} (${t.language}): ${t.status} ${t.category}`).join("\n") : "Meta has not generated any template yet.", { status: "listed", templates: list });
    }
    if (!a.to || !a.text) return fail("Give to and text.");
    if (a.confirm !== true) return fail(`Sending "${a.text.slice(0, 80)}" to ${a.to} by Direct Send is real and billed as a utility message: show the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "POST", `/whatsapp-business/${enc(p.name)}/direct-send`, {
      to: a.to, category: "utility", text: a.text, ...(a.button ? { button: a.button } : {}), ...(a.templateName ? { templateName: a.templateName } : {}), ...(a.reason ? { reason: a.reason } : {}),
      queue: isPolpo(), by: isPolpo() ? "polpo" : (deps.principal?.actor ?? "mcp"),
    });
    if (!r.ok) return apiError(r, `Direct Send to ${a.to}`);
    const d = r.data as { status: "sent" | "pending_approval"; ids?: string[]; id?: string; note?: string };
    return ok(d.status === "sent" ? `Sent to ${a.to} (${(d.ids ?? []).join(", ")}).` : `Queued for approval: ${d.note}`, { status: d.status, ...(d.ids ? { ids: d.ids } : {}), ...(d.id ? { id: d.id } : {}) });
  });

  tool("channels", "polpo_wabiz_approval", {
    title: "Approve or reject a queued WhatsApp Business template",
    description: "Templates agents (or Polpo) asked to send wait for an operator. action list (default): the sends waiting; approve: send it now (the rules "
      + "are checked again); reject: drop it. approve and reject need confirm: true after the person decided.",
    inputSchema: {
      channel: channelParam, action: z.enum(["list", "approve", "reject"]).optional().describe("list (default), approve or reject"),
      id: z.string().optional().describe("The queued send (pending_…)"),
      reason: z.string().max(500).optional().describe("reject: why"), confirm: confirmParam("approve or reject it (the person decided)"),
    },
    outputSchema: { channel: z.string(), pending: z.array(looseObject).optional(), result: looseObject.optional() },
    annotations: SEND,
    scope: "polpo:messages",
  }, async ({ channel, action, id, reason, confirm }) => {
    const p = await pickChannel(deps, channel);
    if (!p.ok) return p.res;
    if (!action || action === "list") {
      const r = await apiGet(deps, `/whatsapp-business/${enc(p.name)}/pending`);
      if (!r.ok) return apiError(r, "Reading the queued sends");
      const pending = (r.data as { pending: Array<Record<string, any>> }).pending;
      return ok(pending.map((m) => `- ${m.id}: ${m.pending?.template} (${m.pending?.language}) to ${m.waId} by ${m.pending?.requestedBy} ${m.pending?.requestedAt}${m.pending?.reason ? ` — ${m.pending.reason}` : ""} params ${JSON.stringify(m.pending?.params ?? [])}`).join("\n") || "Nothing waiting.",
        { channel: p.name, pending });
    }
    if (!id) return fail("Give the id of the queued send (action list shows them).");
    if (confirm !== true) return fail(`${action === "approve" ? "Approving sends the template now (real, costs money)" : "Rejecting drops it"}: ask the person, then call again with confirm: true.`);
    const by = deps.principal?.actor ?? "mcp";
    const r = await apiSend(deps, "POST", `/whatsapp-business/${enc(p.name)}/pending/${enc(id)}/${action}`, { by, ...(reason ? { reason } : {}) });
    if (!r.ok) return apiError(r, `${action === "approve" ? "Approving" : "Rejecting"} ${id}`);
    return ok(action === "approve" ? `Approved and sent (${String((r.data as { sentAs?: string }).sentAs)}).` : `Rejected ${id}.`, { channel: p.name, result: r.data as Record<string, unknown> });
  });

  registerWaBusinessRichTools(tool, deps, pickChannel);
}

type Pick_ = typeof pickChannel;

const sentOut = { sent: z.boolean(), ids: z.array(z.string()).optional() };
const replyToParam = z.string().optional().describe("Quote this message (its wamid, from polpo_wabiz_conversation)");
const fileParam = z.object({
  data: z.string().min(1).describe("The file, base64 (at most 20 MB)"),
  mime_type: z.string().min(1).describe("Its type: image/jpeg, application/pdf…"),
  filename: z.string().min(1).describe("Its name"),
}).describe("A file to upload and send (or use link / media_id)");

/**
 * Everything beyond text and templates: media, interactive messages, flows, products, orders and
 * payments, reactions and read receipts, template management, the business profile, blocked
 * users, analytics, the phone number and the shared-app webhook override.
 */
function registerWaBusinessRichTools(tool: Register, deps: McpDeps, pickChannel: Pick_): void {
  const isPolpo = () => deps.principal?.actor === "polpo";
  const by = () => (isPolpo() ? "polpo" : (deps.principal?.actor ?? "mcp"));
  const sendMessage = async (channel: string | undefined, to: string, message: Record<string, unknown>, confirm: boolean | undefined, what: string, file?: { data: string; mime_type: string; filename: string }) => {
    const p = await pickChannel(deps, channel);
    if (!p.ok) return p.res;
    if (confirm !== true) return fail(`Sending ${what} to ${to} on ${p.name} is real: show the person what goes out, then call again with confirm: true.`);
    const r = await apiSend(deps, "POST", `/whatsapp-business/${enc(p.name)}/messages`, {
      to, message, by: by(), ...(file ? { file: { data: file.data, mimeType: file.mime_type, filename: file.filename } } : {}),
    });
    if (!r.ok) return apiError(r, `Sending ${what} to ${to}`, r.status === 400 ? "Outside the window only an approved template can be sent (polpo_wabiz_send_template)." : undefined);
    const ids = (r.data as { ids?: string[] }).ids ?? [];
    return ok(`Sent ${what} to ${to} (${ids.join(", ")}).`, { sent: true, ids });
  };

  tool("whatsapp-business", "polpo_wabiz_send_media", {
    title: "Send a WhatsApp Business file",
    description: "Send an image, audio, video, document or sticker to a contact of a WhatsApp Business channel, inside the 24-hour window: a file "
      + "(base64, uploaded to Meta first), a public https link or a Meta media id, with a caption (not for audio or stickers). Meta's limits: images "
      + "JPEG/PNG/WebP ≤ 5 MB, audio and video ≤ 16 MB, documents ≤ 100 MB (≤ 20 MB through here: larger by link), stickers WebP ≤ 500 KB. Needs confirm: true.",
    inputSchema: {
      channel: channelParam, to: toParam,
      kind: z.enum(["image", "audio", "video", "document", "sticker"]).describe("What it goes out as"),
      file: fileParam.optional(),
      link: z.string().url().optional().describe("Or a public https link to the file"),
      media_id: z.string().optional().describe("Or a Meta media id already uploaded"),
      caption: z.string().max(1024).optional().describe("A caption (images, videos, documents)"),
      filename: z.string().max(240).optional().describe("The name shown for a document"),
      voice: z.boolean().optional().describe("audio only: send it as a voice note (OGG/Opus mono up to 512 KB), with play bar and transcription"),
      reply_to: replyToParam,
      confirm: confirmParam("send it (after the person saw it and agreed)"),
    },
    outputSchema: sentOut,
    annotations: SEND,
    scope: "polpo:messages",
  }, async ({ channel, to, kind, file, link, media_id, caption, filename, voice, reply_to, confirm }) => {
    if (!file && !link && !media_id) return fail("Give file, link or media_id.");
    return sendMessage(channel, to, {
      type: "media", kind, ...(link ? { link } : {}), ...(media_id ? { mediaId: media_id } : {}), ...(caption ? { caption } : {}),
      ...(kind === "document" && (filename ?? file?.filename) ? { filename: filename ?? file?.filename } : {}), ...(reply_to ? { replyTo: reply_to } : {}),
      ...(voice && kind === "audio" ? { voice: true } : {}),
    }, confirm, voice ? "a voice note" : `a ${kind}`, file);
  });

  tool("whatsapp-business", "polpo_wabiz_send_interactive", {
    title: "Send WhatsApp Business buttons, a list, a link, a location…",
    description: "Send an interactive message inside the 24-hour window. message.type: buttons { body, buttons: [{ id, title ≤ 20 }] up to 3, header?, "
      + "footer? }; list { body, button ≤ 20, sections: [{ title?, rows: [{ id, title ≤ 24, description? ≤ 72 }] }] (10 rows in all) }; cta_url { body, "
      + "displayText ≤ 20, url }; carousel { body, cards: [{ header: { type: image | video, link | mediaId }, body? ≤ 160, url?: { displayText ≤ 20, url } "
      + "| buttons?: [{ id, title ≤ 20 }] up to 3 }] 2–10 cards, every card the same kind and number of buttons }; location_request { body }; request_contact_info { body } (asks the person to share their phone number: for someone known only by their username); location { latitude, longitude, name?, address? }; contacts { contacts: [{ name, phones: "
      + "[{ phone }], emails? }] }; voice_call { body, displayText?, ttlMinutes? }; call_permission_request { body? }; address { body, country: \"IN\" } "
      + "(India only). Replies (the tapped button's or row's id) come back to the channel's agent and as channel:wabiz-event. Needs confirm: true.",
    inputSchema: {
      channel: channelParam, to: toParam,
      message: looseObject.describe("The message: { type: buttons | list | cta_url | carousel | location_request | request_contact_info | location | contacts | voice_call | call_permission_request | address, … } as described"),
      reply_to: replyToParam,
      confirm: confirmParam("send it (after the person saw it and agreed)"),
    },
    outputSchema: sentOut,
    annotations: SEND,
    scope: "polpo:messages",
  }, async ({ channel, to, message, reply_to, confirm }) => {
    const type = String((message as { type?: unknown }).type ?? "");
    if (!["buttons", "list", "cta_url", "carousel", "location_request", "request_contact_info", "location", "contacts", "voice_call", "call_permission_request", "address"].includes(type)) {
      return fail("message.type: buttons, list, cta_url, carousel, location_request, request_contact_info, location, contacts, voice_call, call_permission_request or address.");
    }
    return sendMessage(channel, to, { ...message, ...(reply_to ? { replyTo: reply_to } : {}) }, confirm, `a ${type.replace(/_/g, " ")} message`);
  });

  tool("whatsapp-business", "polpo_wabiz_send_flow", {
    title: "Send a WhatsApp Flow",
    description: "Send a published WhatsApp Flow (a form made in WhatsApp Manager → Flows) inside the 24-hour window: its button opens it on a screen "
      + "with initial data. The answers come back as structured data (with your flow_ref) to the channel's agent and as channel:wabiz-event "
      + "kind flow, so a trigger can act on them. Needs confirm: true.",
    inputSchema: {
      channel: channelParam, to: toParam,
      flow_id: z.string().optional().describe("The published flow's id"), flow_name: z.string().optional().describe("Or its name"),
      body: z.string().min(1).describe("The message's text"), cta: z.string().min(1).max(30).describe("The button that opens it"),
      header: z.string().max(60).optional().describe("A text header"), footer: z.string().max(60).optional().describe("A footer"),
      screen: z.string().optional().describe("The screen it opens on"), data: looseObject.optional().describe("Initial data for that screen"),
      flow_ref: z.string().optional().describe("Your reference (Meta's flow_token): it comes back with the answers"),
      mode: z.enum(["published", "draft"]).optional().describe("draft: test an unpublished flow"),
      action: z.enum(["navigate", "data_exchange"]).optional().describe("navigate (default) or data_exchange (your flow endpoint answers)"),
      reply_to: replyToParam,
      confirm: confirmParam("send it (after the person saw it and agreed)"),
    },
    outputSchema: sentOut,
    annotations: SEND,
    scope: "polpo:messages",
  }, async (a) => {
    if (!a.flow_id && !a.flow_name) return fail("Give flow_id (or flow_name).");
    return sendMessage(a.channel, a.to, {
      type: "flow", body: a.body, cta: a.cta, ...(a.flow_id ? { flowId: a.flow_id } : {}), ...(a.flow_name ? { flowName: a.flow_name } : {}),
      ...(a.header ? { header: { type: "text", text: a.header } } : {}), ...(a.footer ? { footer: a.footer } : {}), ...(a.screen ? { screen: a.screen } : {}),
      ...(a.data ? { data: a.data } : {}), ...(a.flow_ref ? { flowToken: a.flow_ref } : {}), ...(a.mode ? { mode: a.mode } : {}), ...(a.action ? { action: a.action } : {}),
      ...(a.reply_to ? { replyTo: a.reply_to } : {}),
    }, a.confirm, "a flow");
  });

  tool("whatsapp-business", "polpo_wabiz_send_products", {
    title: "Send WhatsApp Business products",
    description: "Send products from the catalog connected to the WhatsApp Business account (business.catalogId, or catalog_id), inside the 24-hour "
      + "window: one product, a list of up to 30 in up to 10 sections, or the whole catalog. Orders come back as structured data (channel:wabiz-event "
      + "kind order). Needs confirm: true.",
    inputSchema: {
      channel: channelParam, to: toParam,
      kind: z.enum(["product", "product_list", "catalog"]).describe("product, product_list or catalog"),
      product: z.string().optional().describe("product: its retailer id (SKU)"),
      sections: z.array(z.object({ title: z.string().describe("The section's title"), products: z.array(z.string()).describe("Retailer ids") })).optional().describe("product_list: sections"),
      header: z.string().max(60).optional().describe("product_list: the header (required there)"),
      body: z.string().optional().describe("The message's text (required for product_list and catalog)"),
      footer: z.string().max(60).optional().describe("A footer"),
      catalog_id: z.string().optional().describe("Default: business.catalogId"),
      thumbnail: z.string().optional().describe("catalog: the product shown as thumbnail"),
      reply_to: replyToParam,
      confirm: confirmParam("send it (after the person saw it and agreed)"),
    },
    outputSchema: sentOut,
    annotations: SEND,
    scope: "polpo:messages",
  }, async (a) => sendMessage(a.channel, a.to, a.kind === "product"
    ? { type: "product", productRetailerId: a.product ?? "", ...(a.catalog_id ? { catalogId: a.catalog_id } : {}), ...(a.body ? { body: a.body } : {}), ...(a.footer ? { footer: a.footer } : {}), ...(a.reply_to ? { replyTo: a.reply_to } : {}) }
    : a.kind === "product_list"
      ? { type: "product_list", header: a.header ?? "", body: a.body ?? "", ...(a.footer ? { footer: a.footer } : {}), ...(a.catalog_id ? { catalogId: a.catalog_id } : {}), sections: (a.sections ?? []).map((x) => ({ title: x.title, productRetailerIds: x.products })), ...(a.reply_to ? { replyTo: a.reply_to } : {}) }
      : { type: "catalog", body: a.body ?? "", ...(a.footer ? { footer: a.footer } : {}), ...(a.thumbnail ? { thumbnailProductRetailerId: a.thumbnail } : {}), ...(a.reply_to ? { replyTo: a.reply_to } : {}) },
  a.confirm, a.kind === "catalog" ? "the catalog" : a.kind === "product" ? "a product" : "products"));

  tool("whatsapp-business", "polpo_wabiz_send_order", {
    title: "Send WhatsApp Business order details or status",
    description: "Payments inside WhatsApp exist only in India (payment gateway or UPI) and Brazil (Pix, boleto, payment link): the channel's "
      + "business.payments.market says which. order_details sends an order the person can pay (items, tax, shipping, discount; amounts in the "
      + "currency's units); order_status updates it (pending, processing, partially-shipped, shipped, completed, canceled). Payment results come "
      + "back as channel:wabiz-event kind payment (India). Needs confirm: true.",
    inputSchema: {
      channel: channelParam, to: toParam,
      kind: z.enum(["order_details", "order_status"]).describe("order_details or order_status"),
      reference_id: z.string().min(1).max(35).describe("Your order's reference"),
      body: z.string().min(1).describe("The message's text"),
      items: z.array(z.object({ name: z.string().describe("The item"), amount: z.number().describe("Unit price (12.5 = 12.50)"), quantity: z.number().int().describe("How many"), retailer_id: z.string().optional().describe("Its catalog id") })).optional().describe("order_details: the items"),
      tax: z.number().optional().describe("Tax"), shipping: z.number().optional().describe("Shipping"), discount: z.number().optional().describe("Discount"),
      goods: z.enum(["digital-goods", "physical-goods"]).optional().describe("What is sold"),
      payment_settings: z.array(looseObject).optional().describe("Meta's payment_settings (Brazil: pix_dynamic_code / boleto / payment_link; India: payment_gateway)"),
      status: z.enum(["pending", "processing", "partially-shipped", "shipped", "completed", "canceled"]).optional().describe("order_status: the new status"),
      description: z.string().max(120).optional().describe("order_status: why"),
      confirm: confirmParam("send it (after the person saw it and agreed)"),
    },
    outputSchema: sentOut,
    annotations: SEND,
    scope: "polpo:messages",
  }, async (a) => sendMessage(a.channel, a.to, a.kind === "order_details"
    ? {
      type: "order_details", body: a.body, referenceId: a.reference_id,
      items: (a.items ?? []).map((i) => ({ name: i.name, amount: i.amount, quantity: i.quantity, ...(i.retailer_id ? { retailerId: i.retailer_id } : {}) })),
      ...(a.tax !== undefined ? { tax: a.tax } : {}), ...(a.shipping !== undefined ? { shipping: a.shipping } : {}), ...(a.discount !== undefined ? { discount: a.discount } : {}),
      ...(a.goods ? { goods: a.goods } : {}), ...(a.payment_settings ? { paymentSettings: a.payment_settings } : {}),
    }
    : { type: "order_status", body: a.body, referenceId: a.reference_id, status: a.status ?? "processing", ...(a.description ? { description: a.description } : {}) },
  a.confirm, a.kind === "order_details" ? "order details" : "an order status"));

  tool("whatsapp-business", "polpo_wabiz_react", {
    title: "React to a WhatsApp Business message, or mark it read",
    description: "React to a message of a WhatsApp Business conversation with an emoji (an empty emoji removes the reaction), inside the 24-hour "
      + "window; or read: true marks the contact's message read (blue ticks), optionally with the typing indicator. Reactions need confirm: true.",
    inputSchema: {
      channel: channelParam, to: toParam,
      message_id: z.string().min(1).describe("The message (wamid, from polpo_wabiz_conversation)"),
      emoji: z.string().max(16).optional().describe("The emoji; empty removes the reaction"),
      read: z.boolean().optional().describe("Mark it read instead"),
      typing: z.boolean().optional().describe("read: show the typing indicator too"),
      confirm: confirmParam("react (after the person agreed)"),
    },
    outputSchema: { done: z.boolean(), ids: z.array(z.string()).optional() },
    annotations: SEND,
    scope: "polpo:messages",
  }, async ({ channel, to, message_id, emoji, read, typing, confirm }) => {
    const p = await pickChannel(deps, channel);
    if (!p.ok) return p.res;
    if (read) {
      const r = await apiSend(deps, "POST", `/whatsapp-business/${enc(p.name)}/read`, { messageId: message_id, ...(typing ? { typing: true } : {}) });
      if (!r.ok) return apiError(r, `Marking ${message_id} read`);
      return ok(`Marked ${message_id} read.`, { done: true });
    }
    if (confirm !== true) return fail(`Reacting on ${p.name} is visible to ${to}: call again with confirm: true.`);
    const r = await apiSend(deps, "POST", `/whatsapp-business/${enc(p.name)}/react`, { to, messageId: message_id, emoji: emoji ?? "", by: by() });
    if (!r.ok) return apiError(r, `Reacting to ${message_id}`);
    return ok(emoji ? `Reacted ${emoji} to ${message_id}.` : `Removed the reaction on ${message_id}.`, { done: true, ids: (r.data as { ids?: string[] }).ids ?? [] });
  });

  tool("whatsapp-business", "polpo_wabiz_template_manage", {
    title: "Create, edit or delete a WhatsApp Business template",
    description: "Manage the account's message templates. create: name (lowercase, digits, underscores), language, category (UTILITY, MARKETING, "
      + "AUTHENTICATION), components as Meta defines them (HEADER, BODY with {{1}} or {{name}} and examples, FOOTER, BUTTONS: QUICK_REPLY, URL, "
      + "PHONE_NUMBER, COPY_CODE, OTP with COPY_CODE / ONE_TAP / ZERO_TAP, FLOW, CATALOG, MPM; CAROUSEL; LIMITED_TIME_OFFER); it goes to Meta's "
      + "review and its status comes back by webhook. edit: id with new components (or category); delete: name (every language) or name and id. "
      + "Needs confirm: true and the admin scope.",
    inputSchema: {
      channel: channelParam,
      action: z.enum(["create", "edit", "delete"]).describe("create, edit or delete"),
      name: z.string().optional().describe("The template's name (create, delete)"),
      language: z.string().optional().describe("create: its language code"),
      category: z.enum(["UTILITY", "MARKETING", "AUTHENTICATION"]).optional().describe("create (or edit): its category"),
      components: z.array(looseObject).optional().describe("create / edit: Meta's components"),
      parameter_format: z.enum(["POSITIONAL", "NAMED"]).optional().describe("create: {{1}} or {{name}} variables"),
      id: z.string().optional().describe("edit: the template's id; delete: one language only"),
      confirm: confirmParam("change the templates (after the person agreed)"),
    },
    outputSchema: { channel: z.string(), result: looseObject },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (a) => {
    const p = await pickChannel(deps, a.channel);
    if (!p.ok) return p.res;
    if (a.confirm !== true) return fail(`${a.action === "delete" ? "Deleting a template cannot be undone" : "Templates go to Meta's review"}: ask the person, then call again with confirm: true.`);
    const base = `/whatsapp-business/${enc(p.name)}/templates`;
    let r;
    if (a.action === "create") {
      if (!a.name || !a.language || !a.category || !a.components?.length) return fail("create needs name, language, category and components.");
      r = await apiSend(deps, "POST", base, { name: a.name, language: a.language, category: a.category, components: a.components, ...(a.parameter_format ? { parameterFormat: a.parameter_format } : {}) });
    } else if (a.action === "edit") {
      if (!a.id) return fail("edit needs the template's id (polpo_wabiz_templates).");
      r = await apiSend(deps, "PATCH", `${base}/${enc(a.id)}`, { ...(a.components ? { components: a.components } : {}), ...(a.category ? { category: a.category } : {}) });
    } else {
      if (!a.name) return fail("delete needs the template's name.");
      r = await apiSend(deps, "DELETE", `${base}/${enc(a.name)}${qs({ id: a.id })}`);
    }
    if (!r.ok) return apiError(r, `${a.action} template ${a.name ?? a.id ?? ""}`);
    return ok(`Template ${a.action === "create" ? "created (in review)" : a.action === "edit" ? "edited (back in review)" : "deleted"}.`, { channel: p.name, result: r.data as Record<string, unknown> });
  });

  tool("whatsapp-business", "polpo_wabiz_profile", {
    title: "WhatsApp Business profile",
    description: "Read or update the number's business profile as customers see it: about (≤ 139), description (≤ 512), address, email, up to 2 "
      + "websites, vertical (RETAIL, RESTAURANT, PROF_SERVICES…) and the photo (JPEG/PNG ≤ 5 MB, base64; needs business.appId). Without changes it "
      + "reads. Updates need confirm: true and the admin scope.",
    inputSchema: {
      channel: channelParam,
      about: z.string().max(139).optional().describe("The short status line"), description: z.string().max(512).optional().describe("The description"),
      address: z.string().max(256).optional().describe("The address"), email: z.string().max(128).optional().describe("The email"),
      websites: z.array(z.string()).max(2).optional().describe("Up to 2 websites"), vertical: z.string().optional().describe("The industry"),
      photo: fileParam.optional(),
      confirm: confirmParam("update the profile (after the person agreed)"),
    },
    outputSchema: { channel: z.string(), profile: looseObject },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (a) => {
    const p = await pickChannel(deps, a.channel);
    if (!p.ok) return p.res;
    const changes = { ...(a.about !== undefined ? { about: a.about } : {}), ...(a.description !== undefined ? { description: a.description } : {}), ...(a.address !== undefined ? { address: a.address } : {}), ...(a.email !== undefined ? { email: a.email } : {}), ...(a.websites ? { websites: a.websites } : {}), ...(a.vertical ? { vertical: a.vertical } : {}) };
    if (!Object.keys(changes).length && !a.photo) {
      const r = await apiGet(deps, `/whatsapp-business/${enc(p.name)}/profile`);
      if (!r.ok) return apiError(r, "Reading the profile");
      const prof = r.data as Record<string, unknown>;
      return ok(Object.entries(prof).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : String(v)}`).join("\n") || "The profile is empty.", { channel: p.name, profile: prof });
    }
    if (a.confirm !== true) return fail("The profile is public: show the person the changes, then call again with confirm: true.");
    const r = await apiSend(deps, "PUT", `/whatsapp-business/${enc(p.name)}/profile`, { ...changes, ...(a.photo ? { photo: { data: a.photo.data, mimeType: a.photo.mime_type, filename: a.photo.filename } } : {}) });
    if (!r.ok) return apiError(r, "Updating the profile");
    return ok("Profile updated.", { channel: p.name, profile: r.data as Record<string, unknown> });
  });

  tool("whatsapp-business", "polpo_wabiz_automation", {
    title: "WhatsApp Business chat start: ice breakers, / commands, welcome",
    description: "Read or set what people see when they open the chat with the number: ice breakers (up to 4 tappable questions, ≤ 80 characters), "
      + "/ commands (up to 30: name ≤ 32 without the slash, description ≤ 256), no emojis, and the welcome message (on: the agent greets whoever "
      + "opens the chat for the first time). A tapped ice breaker or a command reaches the agent as text. Setting replaces them all; without "
      + "prompts, commands or welcome it reads. Setting needs confirm: true.",
    inputSchema: {
      channel: channelParam,
      prompts: z.array(z.string().max(80)).max(4).optional().describe("Ice breakers, in order (all of them: this replaces the list)"),
      commands: z.array(z.object({ name: z.string().max(33), description: z.string().max(256) })).max(30).optional().describe("The / commands (all of them)"),
      welcome: z.boolean().optional().describe("The welcome message: the agent greets first-time visitors"),
      confirm: confirmParam("change what people see when they open the chat (after the person agreed)"),
    },
    outputSchema: { channel: z.string(), automation: looseObject },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (a) => {
    const p = await pickChannel(deps, a.channel);
    if (!p.ok) return p.res;
    const path = `/whatsapp-business/${enc(p.name)}/automation`;
    const describe = (x: Record<string, any>) => [
      `Welcome message: ${x.welcomeMessage === undefined ? "not known (Meta does not say)" : x.welcomeMessage ? "on" : "off"}`,
      `Ice breakers: ${(x.prompts ?? []).length ? (x.prompts as string[]).map((t) => `"${t}"`).join(", ") : "none"}`,
      `Commands: ${(x.commands ?? []).length ? (x.commands as Array<{ name: string; description: string }>).map((c) => `/${c.name} (${c.description})`).join(", ") : "none"}`,
    ].join("\n");
    if (a.prompts === undefined && a.commands === undefined && a.welcome === undefined) {
      const r = await apiGet(deps, path);
      if (!r.ok) return apiError(r, "Reading the chat start");
      return ok(describe(r.data as Record<string, any>), { channel: p.name, automation: r.data as Record<string, unknown> });
    }
    if (a.confirm !== true) return fail("People see this when they open the chat: show the person the ice breakers and commands, then call again with confirm: true.");
    // what is not given stays as it is
    const cur = await apiGet(deps, path);
    if (!cur.ok) return apiError(cur, "Reading the chat start");
    const now = cur.data as { prompts?: string[]; commands?: Array<{ name: string; description: string }>; welcomeMessage?: boolean };
    const body = {
      prompts: a.prompts ?? now.prompts ?? [], commands: a.commands ?? now.commands ?? [],
      ...(a.welcome !== undefined ? { welcomeMessage: a.welcome } : now.welcomeMessage !== undefined ? { welcomeMessage: now.welcomeMessage } : {}),
    };
    const r = await apiSend(deps, "PUT", path, body);
    if (!r.ok) return apiError(r, "Setting the chat start");
    return ok(`Saved.\n${describe(r.data as Record<string, any>)}`, { channel: p.name, automation: r.data as Record<string, unknown> });
  });

  tool("whatsapp-business", "polpo_wabiz_username", {
    title: "WhatsApp Business username",
    description: "The number's WhatsApp username (people find and write to it without the phone number): read it (with Meta's suggestions), "
      + "set it (3–35 characters: a-z, 0-9, dots, underscores; status approved = live, reserved = kept, not live yet; at most 2 changes in 14 days; "
      + "force: take it from another number of the same business) or delete it. Set and delete need confirm: true.",
    inputSchema: {
      channel: channelParam,
      action: z.enum(["get", "set", "delete"]).optional().describe("Default get"),
      username: z.string().max(36).optional().describe("set: the username (without @)"),
      force: z.boolean().optional().describe("set: move it from another number of the business"),
      confirm: confirmParam("change the public username (after the person agreed)"),
    },
    outputSchema: { channel: z.string(), username: looseObject.optional(), suggestions: z.array(z.string()).optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async (a) => {
    const p = await pickChannel(deps, a.channel);
    if (!p.ok) return p.res;
    const path = `/whatsapp-business/${enc(p.name)}/username`;
    const action = a.action ?? "get";
    if (action === "get") {
      const r = await apiGet(deps, path);
      if (!r.ok) return apiError(r, "Reading the username");
      const u = r.data as { username?: string; status?: string };
      const sg = await apiGet(deps, `${path}/suggestions`);
      const suggestions = sg.ok ? ((sg.data as { suggestions?: string[] }).suggestions ?? []) : [];
      return ok(`${u.username ? `@${u.username} (${u.status ?? "?"})` : "No username yet."}${suggestions.length ? `\nSuggestions: ${suggestions.map((x) => `@${x}`).join(", ")}` : ""}`, { channel: p.name, username: u, suggestions });
    }
    if (action === "set" && !a.username?.trim()) return fail("Say the username.");
    if (a.confirm !== true) return fail(`The username is public: tell the person what you will ${action === "set" ? `set (@${a.username})` : "delete"}, then call again with confirm: true.`);
    const r = action === "set" ? await apiSend(deps, "PUT", path, { username: a.username, ...(a.force ? { force: true } : {}) }) : await apiSend(deps, "DELETE", path);
    if (!r.ok) return apiError(r, `${action} the username`);
    if (action === "delete") return ok("Username deleted.", { channel: p.name });
    const u = r.data as { username?: string; status?: string };
    return ok(`@${u.username} ${u.status ?? ""}`.trim(), { channel: p.name, username: u });
  });

  tool("whatsapp-business", "polpo_wabiz_qr", {
    title: "WhatsApp Business QR codes and short links",
    description: "QR codes / short links (wa.me/message/…) that open the chat with the number with a message already typed (≤ 140): list, "
      + "create (returns the link and the QR image's link, SVG or PNG), update (same code and link, new message), delete (the link stops working). "
      + "Up to 2,000 per number, they never expire. Create, update and delete need confirm: true.",
    inputSchema: {
      channel: channelParam,
      action: z.enum(["list", "create", "update", "delete"]).optional().describe("Default list"),
      code: z.string().optional().describe("update, delete: the QR code's code"),
      message: z.string().max(140).optional().describe("create, update: the message already typed"),
      format: z.enum(["SVG", "PNG"]).optional().describe("create: the QR image (default SVG)"),
      confirm: confirmParam("create, change or delete a public link (after the person agreed)"),
    },
    outputSchema: { channel: z.string(), qrCodes: z.array(looseObject).optional(), qrCode: looseObject.optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (a) => {
    const p = await pickChannel(deps, a.channel);
    if (!p.ok) return p.res;
    const base = `/whatsapp-business/${enc(p.name)}/qr-codes`;
    const action = a.action ?? "list";
    const line = (q: Record<string, any>) => `${q.code}: "${q.prefilledMessage}" → ${q.deepLinkUrl}${q.qrImageUrl ? ` (QR image: ${q.qrImageUrl})` : ""}`;
    if (action === "list") {
      const r = await apiGet(deps, base);
      if (!r.ok) return apiError(r, "Listing the QR codes");
      const list = ((r.data as { qrCodes?: Array<Record<string, any>> }).qrCodes ?? []);
      return ok(list.length ? list.map(line).join("\n") : "No QR codes yet.", { channel: p.name, qrCodes: list });
    }
    if ((action === "create" || action === "update") && !a.message?.trim()) return fail("Say the message (message) the chat opens with.");
    if ((action === "update" || action === "delete") && !a.code) return fail("Say which QR code (code): see action list.");
    if (a.confirm !== true) return fail(`A QR code is a public link: tell the person what you will ${action}, then call again with confirm: true.`);
    const r = action === "create" ? await apiSend(deps, "POST", base, { message: a.message, ...(a.format ? { format: a.format } : {}) })
      : action === "update" ? await apiSend(deps, "PUT", `${base}/${enc(a.code!)}`, { message: a.message })
        : await apiSend(deps, "DELETE", `${base}/${enc(a.code!)}`);
    if (!r.ok) return apiError(r, `${action} QR code`);
    if (action === "delete") return ok(`QR code ${a.code} deleted: its link no longer works.`, { channel: p.name });
    const q = r.data as Record<string, any>;
    return ok(`${action === "create" ? "Created" : "Updated"}: ${line(q)}`, { channel: p.name, qrCode: q });
  });

  tool("whatsapp-business", "polpo_wabiz_groups", {
    title: "WhatsApp groups (Groups API)",
    description: "WhatsApp groups the number creates (Official Business Accounts; up to 8 participants, who join only by the invite link): "
      + "list, get (subject, participants, invite link, join requests), create (subject, description, join approval), update (subject, description), "
      + "delete (everyone is removed), invite_link (reset: a new one), remove (participants, ≤ 8: they cannot rejoin by the link), "
      + "approve / reject (join requests), pin / unpin (a message, 1–30 days). A group is a conversation: send to it with polpo_wabiz_send "
      + "(to: the group id); its messages show who wrote them. Every change needs confirm: true.",
    inputSchema: {
      channel: channelParam,
      action: z.enum(["list", "get", "create", "update", "delete", "invite_link", "remove", "approve", "reject", "pin", "unpin"]).optional().describe("Default list"),
      groupId: z.string().optional().describe("The group (all but list and create)"),
      subject: z.string().max(128).optional().describe("create (required), update"),
      description: z.string().max(2048).optional().describe("create, update"),
      approval: z.boolean().optional().describe("create: join requests need approval"),
      reset: z.boolean().optional().describe("invite_link: a new link (the old ones stop working)"),
      participants: z.array(z.string()).max(8).optional().describe("remove: phone numbers or BSUIDs"),
      requests: z.array(z.string()).optional().describe("approve, reject: join request ids (see get)"),
      messageId: z.string().optional().describe("pin, unpin: the message"),
      days: z.number().int().min(1).max(30).optional().describe("pin: how long (default 7)"),
      confirm: confirmParam("change the group at Meta (after the person agreed)"),
    },
    outputSchema: { channel: z.string(), groups: z.array(looseObject).optional(), group: looseObject.optional(), result: looseObject.optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (a) => {
    const p = await pickChannel(deps, a.channel);
    if (!p.ok) return p.res;
    const base = `/whatsapp-business/${enc(p.name)}/groups`;
    const action = a.action ?? "list";
    if (action === "list") {
      const r = await apiGet(deps, base);
      if (!r.ok) return apiError(r, "Listing the groups");
      const list = ((r.data as { groups?: Array<Record<string, any>> }).groups ?? []);
      return ok(list.length ? list.map((g) => `${g.id}: ${g.subject ?? "(no subject)"}${g.suspended ? " — suspended" : ""}${g.inviteLink ? ` — ${g.inviteLink}` : ""}`).join("\n") : "No groups yet.", { channel: p.name, groups: list });
    }
    if (action !== "create" && !a.groupId) return fail("Say which group (groupId): see action list.");
    const one = `${base}/${enc(a.groupId ?? "")}`;
    if (action === "get") {
      const r = await apiGet(deps, one);
      if (!r.ok) return apiError(r, "Reading the group");
      const g = r.data as Record<string, any>;
      const people = (g.participants ?? []).map((x: any) => x.username ? `@${x.username}` : x.waId ?? x.userId).join(", ");
      return ok(`${g.id}: ${g.subject ?? ""}${g.description ? `\n${g.description}` : ""}\nParticipants (${g.participantCount ?? (g.participants ?? []).length}): ${people || "none yet"}${g.inviteLink ? `\nInvite link: ${g.inviteLink}` : ""}${g.joinRequests?.length ? `\nJoin requests: ${g.joinRequests.map((j: any) => `${j.id} (${j.username ? `@${j.username}` : j.waId ?? j.userId})`).join(", ")}` : ""}`, { channel: p.name, group: g });
    }
    if (action === "create" && !a.subject?.trim()) return fail("A new group needs a subject.");
    if (action === "remove" && !a.participants?.length) return fail("Say who to remove (participants).");
    if ((action === "approve" || action === "reject") && !a.requests?.length) return fail("Say which join requests (requests): see action get.");
    if ((action === "pin" || action === "unpin") && !a.messageId) return fail("Say which message (messageId).");
    if (action === "invite_link" && !a.reset) {
      const r = await apiSend(deps, "POST", `${one}/invite-link`, {});
      if (!r.ok) return apiError(r, "Reading the invite link");
      return ok(`Invite link: ${(r.data as any).inviteLink ?? "none"}`, { channel: p.name, result: r.data as Record<string, unknown> });
    }
    if (a.confirm !== true) return fail(`Tell the person what you will ${action.replace("_", " ")} for the group, then call again with confirm: true.`);
    const r = action === "create" ? await apiSend(deps, "POST", base, { subject: a.subject, ...(a.description ? { description: a.description } : {}), ...(a.approval !== undefined ? { joinApprovalMode: a.approval ? "approval_required" : "auto_approve" } : {}) })
      : action === "update" ? await apiSend(deps, "PATCH", one, { ...(a.subject ? { subject: a.subject } : {}), ...(a.description !== undefined ? { description: a.description } : {}) })
        : action === "delete" ? await apiSend(deps, "DELETE", one)
          : action === "invite_link" ? await apiSend(deps, "POST", `${one}/invite-link`, { reset: true })
            : action === "remove" ? await apiSend(deps, "DELETE", `${one}/participants`, { participants: a.participants })
              : action === "approve" || action === "reject" ? await apiSend(deps, "POST", `${one}/join-requests`, { requests: a.requests, approve: action === "approve" })
                : await apiSend(deps, "POST", `${one}/pin`, { messageId: a.messageId, pin: action === "pin", ...(a.days ? { days: a.days } : {}) });
    if (!r.ok) return apiError(r, `${action} group`);
    const d = r.data as Record<string, any>;
    const said = action === "create" ? `Group requested${d.id ? `: ${d.id}` : ""}${d.inviteLink ? ` — invite link ${d.inviteLink}` : " — Meta confirms it (with its invite link) in a moment"}.`
      : action === "invite_link" ? `New invite link: ${d.inviteLink}` : action === "remove" ? `Removed: ${(d.removed ?? []).join(", ") || "nobody"}${d.failed?.length ? `; failed: ${d.failed.join(", ")}` : ""}.`
        : action === "approve" || action === "reject" ? `${action === "approve" ? "Approved" : "Rejected"}: ${(d.done ?? []).join(", ") || "none"}${d.failed?.length ? `; failed: ${d.failed.join(", ")}` : ""}.`
          : `Group ${a.groupId}: ${action === "update" ? "updated" : action === "delete" ? "deleted" : `message ${action}ned`}.`;
    return ok(said, { channel: p.name, result: d });
  });

  tool("whatsapp-business", "polpo_wabiz_commerce", {
    title: "WhatsApp: cart and catalog in the chat",
    description: "The number's commerce settings: whether the catalog shows in the chat (the store button) and whether people can use the cart. "
      + "The catalog itself is linked in Commerce Manager (business.catalogId for sending products). set needs confirm: true.",
    inputSchema: {
      channel: channelParam,
      action: z.enum(["get", "set"]).optional().describe("Default get"),
      cart: z.boolean().optional().describe("set: the cart on or off"),
      catalog: z.boolean().optional().describe("set: show the catalog in the chat"),
      confirm: confirmParam("change the commerce settings"),
    },
    outputSchema: { channel: z.string(), settings: looseObject.optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (a) => {
    const p = await pickChannel(deps, a.channel);
    if (!p.ok) return p.res;
    const path = `/whatsapp-business/${enc(p.name)}/commerce`;
    const say = (d: Record<string, any>) => `Catalog in the chat: ${d.catalogVisible ? "shown" : "hidden"} · cart: ${d.cartEnabled ? "on" : "off"}`;
    if ((a.action ?? "get") === "get") {
      const r = await apiGet(deps, path);
      if (!r.ok) return apiError(r, "Reading the commerce settings");
      return ok(say(r.data as Record<string, any>), { channel: p.name, settings: r.data as Record<string, unknown> });
    }
    if (a.cart === undefined && a.catalog === undefined) return fail("Say what to change: cart and/or catalog.");
    if (a.confirm !== true) return fail("Tell the person what changes in the chat, then call again with confirm: true.");
    const r = await apiSend(deps, "PUT", path, { ...(a.cart !== undefined ? { cartEnabled: a.cart } : {}), ...(a.catalog !== undefined ? { catalogVisible: a.catalog } : {}) });
    if (!r.ok) return apiError(r, "Changing the commerce settings");
    return ok(say(r.data as Record<string, any>), { channel: p.name, settings: r.data as Record<string, unknown> });
  });

  tool("whatsapp-business", "polpo_wabiz_handover", {
    title: "WhatsApp: who answers a conversation (thread control)",
    description: "When the number is shared (conversation routing in Meta Business Suite): pass a conversation to another app or role "
      + "(customer_service, escalation — the default —, ai_agent, marketing, utility, ctwa) with a note for them, take it back, or release it. "
      + "While another app answers, the agent stays quiet in that chat. Needs confirm: true.",
    inputSchema: {
      channel: channelParam,
      to: z.string().describe("Phone number, BSUID or chat id"),
      action: z.enum(["pass", "take", "release"]),
      targetRole: z.enum(["ai_agent", "ctwa", "customer_service", "escalation", "marketing", "utility"]).optional().describe("pass: to whom (default escalation)"),
      note: z.string().max(2000).optional().describe("pass: what the next one should know"),
      confirm: confirmParam("change who answers the conversation"),
    },
    outputSchema: { channel: z.string(), result: looseObject.optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (a) => {
    const p = await pickChannel(deps, a.channel);
    if (!p.ok) return p.res;
    if (a.confirm !== true) return fail(`Tell the person you will ${a.action} the conversation${a.action === "pass" ? ` to ${a.targetRole ?? "escalation"}` : ""}, then call again with confirm: true.`);
    const r = await apiSend(deps, "POST", `/whatsapp-business/${enc(p.name)}/thread-control`, { to: a.to, action: a.action, ...(a.targetRole ? { targetRole: a.targetRole } : {}), ...(a.note ? { metadata: a.note } : {}) });
    if (!r.ok) return apiError(r, `${a.action} the conversation`);
    const d = r.data as Record<string, any>;
    return ok(a.action === "pass" ? `Passed to ${d.thread?.role ?? "escalation"}: the agent stays quiet in this chat until it comes back.` : a.action === "take" ? "Taken back: the agent answers this chat." : "Released: the chat goes back to the default responder.", { channel: p.name, result: d });
  });

  tool("whatsapp-business", "polpo_wabiz_coexistence", {
    title: "WhatsApp Business app on the same number (coexistence)",
    description: "When the business also uses the WhatsApp Business app on this number: status (is it on the app, contacts and history synced so far, "
      + "how long the agent stays quiet after someone writes from the app), sync_contacts / sync_history (ask Meta once, within 24 hours of onboarding; "
      + "history: up to 6 months, no groups, kept in the conversations and never answered). Messages written from the app show in the conversations. "
      + "sync_* need confirm: true.",
    inputSchema: {
      channel: channelParam,
      action: z.enum(["status", "sync_contacts", "sync_history"]).optional().describe("Default status"),
      confirm: confirmParam("ask Meta for the app's contacts or history (only once)"),
    },
    outputSchema: { channel: z.string(), result: looseObject.optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (a) => {
    const p = await pickChannel(deps, a.channel);
    if (!p.ok) return p.res;
    const base = `/whatsapp-business/${enc(p.name)}/coexistence`;
    const action = a.action ?? "status";
    const describe = (d: Record<string, any>) => {
      const c = d.sync?.contacts ?? d.contacts;
      const h = d.sync?.history ?? d.history;
      return `${c ? `Contacts: ${c.added ?? 0} synced${c.requestedAt && !c.lastAt ? " (requested, waiting)" : ""}` : "Contacts: not synced"} · ${h ? (h.declined ? "History: the business declined" : `History: ${h.messages ?? 0} messages, ${h.progress ?? 0}%`) : "History: not synced"}`;
    };
    if (action === "status") {
      const r = await apiGet(deps, base);
      if (!r.ok) return apiError(r, "Reading coexistence");
      const d = r.data as Record<string, any>;
      return ok(`${d.onBizApp ? "On the WhatsApp Business app too" : "Not on the WhatsApp Business app"} (${d.platformType ?? "?"}) · ${describe(d)} · the agent stays quiet ${d.pauseAgentMinutes} min after someone writes from the app`, { channel: p.name, result: d });
    }
    if (a.confirm !== true) return fail(`Meta sends the app's ${action === "sync_contacts" ? "contacts" : "chat history"} only once, within 24 hours of onboarding: tell the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "POST", `${base}/sync`, { what: action === "sync_contacts" ? "contacts" : "history" });
    if (!r.ok) return apiError(r, "Asking for the sync");
    return ok(`Requested: Meta sends it in a moment. ${describe(r.data as Record<string, any>)}`, { channel: p.name, result: r.data as Record<string, unknown> });
  });

  tool("whatsapp-business", "polpo_wabiz_calling", {
    title: "WhatsApp voice calls (Calling API)",
    description: "Voice calls on the WhatsApp Business number: settings (on/off, call button, call hours, callback permission, SIP server — what Meta keeps, "
      + "plus what Polpo does with incoming calls: ring / reject / forward to a voice engine), set (change them), permission (may the business call this "
      + "person: their permission and the calls / requests left), reject or end (a call by its id). Calls show in the conversation ([voice call …]). "
      + "Answering or placing a call needs a voice engine (WebRTC SDP) or a SIP server; ask permission to call with polpo_wabiz_send (call permission request). "
      + "set, reject and end need confirm: true.",
    inputSchema: {
      channel: channelParam,
      action: z.enum(["settings", "set", "permission", "reject", "end"]).optional().describe("Default settings"),
      status: z.enum(["ENABLED", "DISABLED"]).optional().describe("set: calling on or off"),
      callButton: z.boolean().optional().describe("set: show the call button in the chat"),
      callbackPermission: z.boolean().optional().describe("set: ask callers for permission to call them back"),
      hours: z.object({
        timezoneId: z.string().describe("e.g. Europe/Rome"),
        weekly: z.array(z.object({ day: z.string().describe("MONDAY … SUNDAY"), open: z.string().describe("HHMM"), close: z.string().describe("HHMM") })),
      }).optional().describe("set: call hours (outside them the call button says closed)"),
      hoursOff: z.boolean().optional().describe("set: turn call hours off"),
      sipHost: z.string().optional().describe("set: SIP server hostname (TLS, port 5061): calls go to it instead of the API"),
      sipOff: z.boolean().optional().describe("set: turn SIP off"),
      to: z.string().optional().describe("permission: phone number, BSUID or chat id"),
      callId: z.string().optional().describe("reject, end: the call's id (wacid…)"),
      confirm: confirmParam("change calling at Meta or act on a live call"),
    },
    outputSchema: { channel: z.string(), settings: looseObject.optional(), permission: looseObject.optional(), result: looseObject.optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (a) => {
    const p = await pickChannel(deps, a.channel);
    if (!p.ok) return p.res;
    const base = `/whatsapp-business/${enc(p.name)}`;
    const action = a.action ?? "settings";
    if (action === "settings") {
      const r = await apiGet(deps, `${base}/calling`);
      if (!r.ok) return apiError(r, "Reading the calling settings");
      const s = r.data as Record<string, any>;
      const hours = s.callHours?.status === "ENABLED" ? `${s.callHours.timezoneId}: ${(s.callHours.weeklyOperatingHours ?? []).map((w: any) => `${w.dayOfWeek.slice(0, 3)} ${w.openTime}-${w.closeTime}`).join(", ")}` : "always";
      return ok(`Calling: ${s.status ?? "DISABLED"} · call button: ${s.callIconVisibility ?? "DEFAULT"} · hours: ${hours} · callback permission: ${s.callbackPermissionStatus ?? "DISABLED"}`
        + `${s.sip?.status === "ENABLED" ? ` · SIP: ${(s.sip.servers ?? []).map((x: any) => x.hostname).join(", ")}` : ""} · incoming calls here: ${s.onIncoming}${s.forwardUrl ? ` → ${s.forwardUrl}` : ""}`, { channel: p.name, settings: s });
    }
    if (action === "permission") {
      if (!a.to) return fail("Say who (to).");
      const r = await apiGet(deps, `${base}/calling/permission?to=${enc(a.to)}`);
      if (!r.ok) return apiError(r, "Reading the call permission");
      const d = r.data as Record<string, any>;
      const start = (d.actions ?? []).find((x: any) => x.action === "start_call");
      return ok(`Permission: ${d.status}${d.expiresAt ? ` until ${d.expiresAt}` : ""}${start ? ` · can call now: ${start.canPerform ? "yes" : "no"}` : ""}`, { channel: p.name, permission: d });
    }
    if ((action === "reject" || action === "end") && !a.callId) return fail("Say which call (callId).");
    if (a.confirm !== true) return fail(`Tell the person what you will ${action === "set" ? "change in the calling settings" : `${action} the call`}, then call again with confirm: true.`);
    if (action === "set") {
      const body: Record<string, unknown> = {
        ...(a.status ? { status: a.status } : {}),
        ...(a.callButton !== undefined ? { callIconVisibility: a.callButton ? "DEFAULT" : "DISABLE_ALL" } : {}),
        ...(a.callbackPermission !== undefined ? { callbackPermissionStatus: a.callbackPermission ? "ENABLED" : "DISABLED" } : {}),
        ...(a.hoursOff ? { callHours: { status: "DISABLED" } } : a.hours ? { callHours: { status: "ENABLED", timezoneId: a.hours.timezoneId, weeklyOperatingHours: a.hours.weekly.map((w) => ({ dayOfWeek: w.day.toUpperCase(), openTime: w.open.replace(":", ""), closeTime: w.close.replace(":", "") })) } } : {}),
        ...(a.sipOff ? { sip: { status: "DISABLED" } } : a.sipHost ? { sip: { status: "ENABLED", servers: [{ hostname: a.sipHost, port: 5061 }] } } : {}),
      };
      if (!Object.keys(body).length) return fail("Nothing to change: give status, callButton, callbackPermission, hours, hoursOff, sipHost or sipOff.");
      const r = await apiSend(deps, "PUT", `${base}/calling`, body);
      if (!r.ok) return apiError(r, "Changing the calling settings");
      return ok("Calling settings changed (WhatsApp apps can take a few days to show it).", { channel: p.name, settings: r.data as Record<string, unknown> });
    }
    const r = await apiSend(deps, "POST", `${base}/calls/${enc(a.callId!)}/${action === "end" ? "terminate" : "reject"}`, {});
    if (!r.ok) return apiError(r, `${action} the call`);
    return ok(`Call ${a.callId}: ${action === "end" ? "ended" : "rejected"}.`, { channel: p.name, result: r.data as Record<string, unknown> });
  });

  tool("whatsapp-business", "polpo_wabiz_flows", {
    title: "WhatsApp Flows (forms inside WhatsApp)",
    description: "Manage the account's WhatsApp Flows — multi-screen forms people fill in inside WhatsApp (bookings, sign-ups, surveys): "
      + "list, get (state, Meta's validation errors, preview link, the Flow JSON), create (name, categories, optional Flow JSON, publish, "
      + "endpoint: Meta sends the flow's data requests to this instance), update (name, categories, endpoint on/off), set_json (upload the "
      + "Flow JSON: Meta's validation errors come back), publish, deprecate, delete (drafts only), preview (a new preview link), "
      + "encryption (whether the data endpoint's encryption is set up), setup_encryption (a new key pair: private key in the vault, public "
      + "key at Meta). Send a published flow with polpo_wabiz_send_interactive (kind flow); the answers arrive as the flow's reply message. "
      + "Every change needs confirm: true.",
    inputSchema: {
      channel: channelParam,
      action: z.enum(["list", "get", "create", "update", "set_json", "publish", "deprecate", "delete", "preview", "encryption", "setup_encryption"]).optional().describe("Default list"),
      flowId: z.string().optional().describe("The flow (all but list, create, encryption, setup_encryption)"),
      name: z.string().max(200).optional().describe("create, update: the flow's name"),
      categories: z.array(z.enum(["SIGN_UP", "SIGN_IN", "APPOINTMENT_BOOKING", "LEAD_GENERATION", "CONTACT_US", "CUSTOMER_SUPPORT", "SURVEY", "OTHER"])).optional().describe("create (required), update"),
      flowJson: z.string().optional().describe("create, set_json: the Flow JSON (version 7.3 recommended)"),
      publish: z.boolean().optional().describe("create: publish right away"),
      endpoint: z.boolean().optional().describe("create, update: this instance answers the flow's data requests"),
      confirm: confirmParam("change a flow at Meta (after the person agreed)"),
    },
    outputSchema: { channel: z.string(), flows: z.array(looseObject).optional(), flow: looseObject.optional(), validationErrors: z.array(looseObject).optional(), encryption: looseObject.optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (a) => {
    const p = await pickChannel(deps, a.channel);
    if (!p.ok) return p.res;
    const base = `/whatsapp-business/${enc(p.name)}/flows`;
    const action = a.action ?? "list";
    const errs = (v: Array<Record<string, any>> = []) => v.length ? `\nMeta's validation errors:\n${v.map((e) => `- ${e.error}: ${e.message}${e.line ? ` (line ${e.line})` : ""}`).join("\n")}` : "";
    if (action === "list") {
      const r = await apiGet(deps, base);
      if (!r.ok) return apiError(r, "Listing the flows");
      const list = ((r.data as { flows?: Array<Record<string, any>> }).flows ?? []);
      return ok(list.length ? list.map((f) => `${f.id}: ${f.name} — ${f.status} [${(f.categories ?? []).join(", ")}]${f.validationErrors?.length ? ` (${f.validationErrors.length} errors)` : ""}`).join("\n") : "No flows yet.", { channel: p.name, flows: list });
    }
    if (action === "encryption") {
      const r = await apiGet(deps, `${base}/encryption`);
      if (!r.ok) return apiError(r, "Reading the encryption");
      const e = r.data as Record<string, any>;
      return ok(`Private key here: ${e.privateKeyStored ? "yes" : "no"}; public key at Meta: ${e.publicKeyAtMeta ? `yes${e.signatureStatus ? ` (${e.signatureStatus})` : ""}` : "no"}${e.endpointBase ? `; endpoints under ${e.endpointBase}` : ""}.`, { channel: p.name, encryption: e });
    }
    if (action !== "create" && action !== "setup_encryption" && !a.flowId) return fail("Say which flow (flowId): see action list.");
    const one = `${base}/${enc(a.flowId ?? "")}`;
    if (action === "get") {
      const r = await apiGet(deps, one);
      if (!r.ok) return apiError(r, "Reading the flow");
      const f = r.data as Record<string, any>;
      return ok(`${f.id}: ${f.name} — ${f.status} [${(f.categories ?? []).join(", ")}]${f.endpointUri ? `\nData endpoint: ${f.endpointUri}` : ""}${f.preview?.url ? `\nPreview: ${f.preview.url}` : ""}${errs(f.validationErrors)}${f.flowJson ? `\nFlow JSON:\n${f.flowJson}` : ""}`, { channel: p.name, flow: f });
    }
    if (action === "create" && (!a.name?.trim() || !a.categories?.length)) return fail("A new flow needs a name and categories.");
    if (action === "set_json" && !a.flowJson) return fail("Pass the Flow JSON (flowJson).");
    if (a.confirm !== true) return fail(`Tell the person what you will ${action.replace("_", " ")} at Meta, then call again with confirm: true.`);
    const r = action === "create" ? await apiSend(deps, "POST", base, { name: a.name, categories: a.categories, ...(a.flowJson ? { flowJson: a.flowJson } : {}), ...(a.publish ? { publish: true } : {}), ...(a.endpoint !== undefined ? { endpoint: a.endpoint } : {}) })
      : action === "update" ? await apiSend(deps, "PATCH", one, { ...(a.name ? { name: a.name } : {}), ...(a.categories ? { categories: a.categories } : {}), ...(a.endpoint !== undefined ? { endpoint: a.endpoint } : {}) })
        : action === "set_json" ? await apiSend(deps, "PUT", `${one}/json`, { flowJson: a.flowJson })
          : action === "delete" ? await apiSend(deps, "DELETE", one)
            : action === "setup_encryption" ? await apiSend(deps, "POST", `${base}/encryption`)
              : await apiSend(deps, "POST", `${one}/${action}`);
    if (!r.ok) return apiError(r, `${action} flow`);
    const d = r.data as Record<string, any>;
    if (action === "create") return ok(`Flow created: ${d.id}.${errs(d.validationErrors)}`, { channel: p.name, flow: d, validationErrors: d.validationErrors });
    if (action === "set_json") return ok(d.validationErrors?.length ? `Uploaded.${errs(d.validationErrors)}` : "Uploaded: Meta found no errors.", { channel: p.name, validationErrors: d.validationErrors });
    if (action === "setup_encryption") return ok("Encryption set up: a new key pair (private key in the vault, public key at Meta).", { channel: p.name, encryption: d });
    if (action === "preview") return ok(d.preview?.url ? `New preview link: ${d.preview.url}` : "No preview link.", { channel: p.name, flow: d });
    return ok(`Flow ${a.flowId}: ${action === "update" ? "updated" : `${action}d`}.`, { channel: p.name, ...(action === "update" ? { flow: d } : {}) });
  });

  tool("whatsapp-business", "polpo_wabiz_block", {
    title: "Block or unblock WhatsApp Business contacts",
    description: "Block contacts (they can no longer write to the number; Meta allows it only for people who wrote in the last 24 hours) or unblock "
      + "them; list: who is blocked. Block and unblock need confirm: true and the admin scope.",
    inputSchema: {
      channel: channelParam,
      action: z.enum(["list", "block", "unblock"]).describe("list (default), block or unblock"),
      contacts: z.array(z.string()).max(1000).optional().describe("Phone numbers with country code"),
      confirm: confirmParam("block or unblock (after the person agreed)"),
    },
    outputSchema: { channel: z.string(), blocked: z.array(z.string()).optional(), result: looseObject.optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ channel, action, contacts, confirm }) => {
    const p = await pickChannel(deps, channel);
    if (!p.ok) return p.res;
    if (!action || action === "list") {
      const r = await apiGet(deps, `/whatsapp-business/${enc(p.name)}/blocked`);
      if (!r.ok) return apiError(r, "Reading the blocked contacts");
      const blocked = (r.data as { blocked: string[] }).blocked;
      return ok(blocked.join("\n") || "Nobody is blocked.", { channel: p.name, blocked });
    }
    if (!contacts?.length) return fail("Give the contacts.");
    if (confirm !== true) return fail(`${action === "block" ? "Blocking stops them writing to the number" : "Unblocking lets them write again"}: ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "POST", `/whatsapp-business/${enc(p.name)}/block`, { users: contacts, block: action === "block", by: by() });
    if (!r.ok) return apiError(r, `${action} ${contacts.join(", ")}`);
    const d = r.data as { done: string[]; failed: Array<{ user: string; error: string }> };
    return ok(`${action === "block" ? "Blocked" : "Unblocked"}: ${d.done.join(", ") || "none"}${d.failed.length ? `; refused: ${d.failed.map((f) => `${f.user} (${f.error})`).join(", ")}` : ""}.`, { channel: p.name, result: d as unknown as Record<string, unknown> });
  });

  tool("whatsapp-business", "polpo_wabiz_analytics", {
    title: "WhatsApp Business analytics",
    description: "Meta's analytics for the account: messages (sent and delivered per HALF_HOUR, DAY or MONTH), pricing (cost and volume per category, "
      + "DAILY / HALF_HOUR / MONTHLY, optional dimensions COUNTRY, PHONE, PRICING_CATEGORY, PRICING_TYPE, TIER), templates (sent, delivered, read, "
      + "clicked per template, daily, up to 10 template ids, last 90 days). Times are ISO dates or Unix seconds (default: the last 7 days).",
    inputSchema: {
      channel: channelParam,
      kind: z.enum(["messages", "pricing", "templates"]).describe("messages, pricing or templates"),
      start: z.string().optional().describe("From (ISO date or Unix seconds)"), end: z.string().optional().describe("To (default now)"),
      granularity: z.string().optional().describe("messages: HALF_HOUR, DAY, MONTH; pricing: DAILY, HALF_HOUR, MONTHLY"),
      template_ids: z.array(z.string()).max(10).optional().describe("templates: their ids (polpo_wabiz_templates)"),
      dimensions: z.array(z.string()).optional().describe("pricing: breakdowns"),
    },
    outputSchema: { channel: z.string(), data: z.unknown() },
    annotations: READ,
  }, async (a) => {
    const p = await pickChannel(deps, a.channel);
    if (!p.ok) return p.res;
    const secs = (v: string | undefined, def: number) => (v ? (/^\d+$/.test(v) ? Number(v) : Math.floor(Date.parse(v) / 1000)) : def);
    const now = Math.floor(Date.now() / 1000);
    const end = secs(a.end, now);
    const start = secs(a.start, end - 7 * 86_400);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return fail("start and end: ISO dates or Unix seconds.");
    const r = await apiGet(deps, `/whatsapp-business/${enc(p.name)}/analytics${qs({ kind: a.kind, start, end, granularity: a.granularity, templateIds: a.template_ids?.join(","), dimensions: a.dimensions?.join(",") })}`);
    if (!r.ok) return apiError(r, `Reading ${a.kind} analytics`);
    return ok(short(JSON.stringify(r.data), 8000), { channel: p.name, data: r.data });
  });

  tool("whatsapp-business", "polpo_wabiz_phone", {
    title: "WhatsApp Business phone number",
    description: "The phone number at Meta and its setup. status (default): name and its review, quality rating, messaging tier, mode, the account "
      + "updates Meta sent (quality, name, templates, capabilities), and the callback Meta uses for it. register (with the 6-digit two-step PIN), "
      + "deregister, set_pin, request_code (SMS or VOICE), verify_code, subscribe_app (subscribe the app to the account's webhooks), "
      + "override_webhook / clear_override (one Meta app shared by several instances: this number's deliveries go to this instance). Changes need "
      + "confirm: true and the admin scope.",
    inputSchema: {
      channel: channelParam,
      action: z.enum(["status", "register", "deregister", "set_pin", "request_code", "verify_code", "subscribe_app", "override_webhook", "clear_override"]).optional().describe("status (default) or a change"),
      pin: z.string().regex(/^\d{6}$/).optional().describe("register / set_pin: the 6-digit PIN"),
      code: z.string().regex(/^\d{4,8}$/).optional().describe("verify_code: the code received"),
      method: z.enum(["SMS", "VOICE"]).optional().describe("request_code: how"),
      language: z.string().optional().describe("request_code: the language (en_US…)"),
      confirm: confirmParam("change the number's setup (after the person agreed)"),
    },
    outputSchema: { channel: z.string(), phone: looseObject.optional(), webhook: looseObject.optional(), account_events: z.array(looseObject).optional(), done: z.string().optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (a) => {
    const p = await pickChannel(deps, a.channel);
    if (!p.ok) return p.res;
    const base = `/whatsapp-business/${enc(p.name)}`;
    if (!a.action || a.action === "status") {
      const [t, w, e] = await Promise.all([apiSend(deps, "POST", `${base}/test`), apiGet(deps, `${base}/webhook-override`), apiGet(deps, `${base}/account-events${qs({ limit: 10 })}`)]);
      const phone = t.ok ? (t.data as Record<string, unknown>) : undefined;
      const webhook = w.ok ? (w.data as Record<string, unknown>) : undefined;
      const events = e.ok ? (e.data as { events: Array<Record<string, unknown>> }).events : [];
      const lines = [
        phone ? `number: ${String(phone.displayPhoneNumber ?? "?")} "${String(phone.verifiedName ?? "")}" name ${String(phone.nameStatus ?? "?")}, quality ${String(phone.qualityRating ?? "?")}, tier ${String(phone.messagingLimitTier ?? "?")}, mode ${String(phone.accountMode ?? "?")}` : `number: ${t.ok ? "" : t.error}`,
        webhook ? `callback here: ${String(webhook.callbackUrl ?? "POLPO_PUBLIC_URL not set")}; Meta: ${JSON.stringify(webhook.current ?? {})}` : "",
        ...events.map((x) => `- ${String(x.at)} ${String(x.field)}: ${String(x.summary)}`),
      ].filter(Boolean);
      return ok(lines.join("\n"), { channel: p.name, ...(phone ? { phone } : {}), ...(webhook ? { webhook } : {}), account_events: events });
    }
    if (a.confirm !== true) return fail(`${a.action.replace(/_/g, " ")} changes the number's setup at Meta: ask the person, then call again with confirm: true.`);
    const r = a.action === "override_webhook" || a.action === "clear_override"
      ? await apiSend(deps, "PUT", `${base}/webhook-override`, { set: a.action === "override_webhook" })
      : await apiSend(deps, "POST", `${base}/phone`, { action: a.action, ...(a.pin ? { pin: a.pin } : {}), ...(a.code ? { code: a.code } : {}), ...(a.method ? { method: a.method } : {}), ...(a.language ? { language: a.language } : {}) });
    if (!r.ok) return apiError(r, a.action.replace(/_/g, " "));
    return ok(`${a.action.replace(/_/g, " ")}: done.`, { channel: p.name, done: a.action, ...(a.action.includes("override") ? { webhook: r.data as Record<string, unknown> } : {}) });
  });
}
