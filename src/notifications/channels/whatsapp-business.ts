/**
 * WhatsApp Business (Meta Cloud API): the Graph API client and the notification channel.
 *
 * The client sends every message type (whatsapp-business-messages.ts builds and checks the
 * payloads), templates with all their components (checked against the template synced from Meta),
 * uploads and downloads media (the token only ever goes to Meta's hosts), marks messages read with
 * the typing indicator, manages templates, the business profile, blocked users, the phone number
 * (registration, two-step verification PIN, verification codes, webhook override) and reads the
 * analytics. Everything else — the 24-hour window, opt-out, caps, approval — is the service's
 * (whatsapp-business-service.ts): the notification channel only hands notifications to it.
 *
 * Graph API (v23.0):
 *   POST   /{phone-number-id}/messages              every message type; { status: "read", message_id, typing_indicator }
 *   POST   /{phone-number-id}/marketing_messages    marketing templates (Marketing Messages API, onboarded accounts)
 *   POST   /{phone-number-id}/media                 multipart: messaging_product, type, file → { id }
 *   GET    /{media-id}                               { url (5 minutes), mime_type, sha256, file_size }; the url is downloaded with the token
 *   DELETE /{media-id}
 *   GET    /{waba-id}/message_templates             (paged)   POST: create   DELETE ?name=&hsm_id=
 *   POST   /{template-id}                            edit (components, category)
 *   GET|POST /{phone-number-id}/whatsapp_business_profile
 *   POST   /{app-id}/uploads → POST /{upload-id}    Resumable Upload: the profile photo's handle
 *   GET|POST|DELETE /{phone-number-id}/block_users
 *   GET    /{waba-id}?fields=analytics… | pricing_analytics…;  GET /{waba-id}/template_analytics
 *   POST   /{phone-number-id}/register | deregister | request_code | verify_code;  POST /{phone-number-id} { pin } | { webhook_configuration }
 *   POST   /{waba-id}/subscribed_apps
 *   GET    /{phone-number-id}?fields=…
 */
import type { NotificationChannel, Notification } from "../types.js";
import {
  WABIZ_DEFAULT_GRAPH_VERSION, WABIZ_TEXT_MAX, isPhoneWaId, type WaBizTemplateInput,
} from "@polpo-ai/core/whatsapp-business";
import { markdownToWhatsApp } from "./whatsapp.js";
import { templateComponents, type WaTemplate, type WaTemplateButton, type WaTemplateComponent } from "./whatsapp-business-messages.js";

export { templateBodyParams, templateProblem, templateComponents, templateNeeds, templatePreview, type WaTemplate, type WaTemplateComponent } from "./whatsapp-business-messages.js";

export const GRAPH_BASE = "https://graph.facebook.com";

/** Hosts the access token may be sent to when downloading media (Meta's own). */
export const WA_MEDIA_HOSTS = ["graph.facebook.com", "lookaside.fbsbx.com"] as const;

/** True when a media URL is on one of Meta's hosts over https (the token never goes anywhere else). */
export function isMetaMediaUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (WA_MEDIA_HOSTS as readonly string[]).includes(u.hostname);
  } catch {
    return false;
  }
}

/** Meta's error for a free-form message outside the 24-hour window ("re-engagement message"). */
export const WA_ERROR_OUTSIDE_WINDOW = 131047;

export class WaGraphError extends Error {
  constructor(message: string, readonly status: number, readonly code?: number, readonly title?: string, readonly details?: string) {
    super(message);
    this.name = "WaGraphError";
  }
}

export interface WaPhoneInfo {
  id?: string;
  displayPhoneNumber?: string;
  verifiedName?: string;
  qualityRating?: string;
  messagingLimitTier?: string;
  nameStatus?: string;
  newNameStatus?: string;
  codeVerificationStatus?: string;
  throughput?: string;
  platformType?: string;
  accountMode?: string;
  officialBusinessAccount?: string;
}

export interface WaBusinessProfile {
  about?: string;
  address?: string;
  description?: string;
  email?: string;
  profilePictureUrl?: string;
  websites?: string[];
  vertical?: string;
}

/** What a person sees when they open the chat: ice breakers, the / commands, the welcome message. */
export interface WaConversationalAutomation {
  /** Meta sends request_welcome when someone opens the chat for the first time (not readable back from Meta). */
  welcomeMessage?: boolean;
  /** Ice breakers: up to 4 tappable questions, 80 characters each, no emojis. */
  prompts: string[];
  /** The / commands: up to 30, name ≤ 32 (no slash), description ≤ 256, no emojis. */
  commands: Array<{ name: string; description: string }>;
}

/** A QR code / short link that opens the chat with a message already typed. */
export interface WaQrCode {
  code: string;
  prefilledMessage: string;
  /** https://wa.me/message/<code> */
  deepLinkUrl: string;
  /** Only when created: Meta's image of the QR code (PNG or SVG). */
  qrImageUrl?: string;
}

/** A WhatsApp Flow (a form inside WhatsApp): its state at Meta. */
export interface WaFlow {
  id: string;
  name: string;
  status: "DRAFT" | "PUBLISHED" | "DEPRECATED" | "BLOCKED" | "THROTTLED" | string;
  categories: string[];
  validationErrors: WaFlowValidationError[];
  jsonVersion?: string;
  dataApiVersion?: string;
  endpointUri?: string;
  preview?: { url: string; expiresAt?: string };
  health?: string;
}

export interface WaFlowValidationError {
  error: string;
  message: string;
  line?: number;
  column?: number;
  pointers?: string[];
}

const flowErrorsOf = (v: unknown): WaFlowValidationError[] =>
  Array.isArray(v) ? v.map((e: any) => ({
    error: String(e?.error ?? e?.error_type ?? "ERROR"), message: String(e?.message ?? ""),
    ...(typeof e?.line_start === "number" ? { line: e.line_start } : {}), ...(typeof e?.column_start === "number" ? { column: e.column_start } : {}),
    ...(Array.isArray(e?.pointers) ? { pointers: e.pointers.map((p: any) => String(p?.path ?? p)) } : {}),
  })) : [];

const flowOf = (f: Record<string, any>): WaFlow => ({
  id: String(f.id ?? ""), name: String(f.name ?? ""), status: String(f.status ?? "DRAFT"),
  categories: Array.isArray(f.categories) ? f.categories.map(String) : [], validationErrors: flowErrorsOf(f.validation_errors),
  ...(f.json_version ? { jsonVersion: String(f.json_version) } : {}), ...(f.data_api_version ? { dataApiVersion: String(f.data_api_version) } : {}),
  ...(f.endpoint_uri ? { endpointUri: String(f.endpoint_uri) } : {}),
  ...(f.preview?.preview_url ? { preview: { url: String(f.preview.preview_url), ...(f.preview.expires_at ? { expiresAt: String(f.preview.expires_at) } : {}) } } : {}),
  ...(f.health_status?.can_send_message ? { health: String(f.health_status.can_send_message) } : {}),
});

/** The number's calling settings (Calling API), as Meta keeps them. */
export interface WaCallSettings {
  status?: "ENABLED" | "DISABLED";
  callIconVisibility?: "DEFAULT" | "DISABLE_ALL";
  callbackPermissionStatus?: "ENABLED" | "DISABLED";
  callHours?: {
    status?: "ENABLED" | "DISABLED";
    timezoneId?: string;
    weeklyOperatingHours?: Array<{ dayOfWeek: string; openTime: string; closeTime: string }>;
    holidaySchedule?: Array<{ date: string; startTime: string; endTime: string }>;
  };
  sip?: { status?: "ENABLED" | "DISABLED"; servers?: Array<{ hostname: string; port?: number; requestUriUserParams?: Record<string, string> }> };
}

export interface WaCallPermission {
  status: "no_permission" | "temporary" | "permanent" | string;
  expiresAt?: string;
  actions: Array<{ action: string; canPerform: boolean; limits: Array<{ period: string; max: number; used: number; resetsAt?: string }> }>;
}

const DAY = /^(MONDAY|TUESDAY|WEDNESDAY|THURSDAY|FRIDAY|SATURDAY|SUNDAY)$/;
const HHMM = /^([01]\d|2[0-3])[0-5]\d$/;

/** What is wrong with calling settings before Meta sees them. */
export function callSettingsProblem(s: WaCallSettings): string | undefined {
  const h = s.callHours;
  if (h?.status === "ENABLED") {
    if (!h.timezoneId) return "callHours.timezoneId: needed when the hours are on (e.g. Europe/Rome)";
    if (!h.weeklyOperatingHours?.length) return "callHours.weeklyOperatingHours: at least one day";
  }
  const perDay = new Map<string, number>();
  for (const w of h?.weeklyOperatingHours ?? []) {
    if (!DAY.test(w.dayOfWeek)) return `callHours: "${w.dayOfWeek}" is not a day (MONDAY … SUNDAY)`;
    if (!HHMM.test(w.openTime) || !HHMM.test(w.closeTime)) return `callHours ${w.dayOfWeek}: times as HHMM (e.g. 0900)`;
    if (w.openTime >= w.closeTime) return `callHours ${w.dayOfWeek}: opening before closing`;
    perDay.set(w.dayOfWeek, (perDay.get(w.dayOfWeek) ?? 0) + 1);
    if (perDay.get(w.dayOfWeek)! > 2) return `callHours ${w.dayOfWeek}: at most 2 ranges a day`;
  }
  for (const d of DAY.source.slice(2, -2).split("|")) {
    const r = (h?.weeklyOperatingHours ?? []).filter((w) => w.dayOfWeek === d).sort((a, b) => a.openTime.localeCompare(b.openTime));
    if (r.length === 2 && r[0]!.closeTime > r[1]!.openTime) return `callHours ${d}: the ranges overlap`;
  }
  if ((h?.holidaySchedule?.length ?? 0) > 20) return "callHours.holidaySchedule: at most 20";
  for (const x of h?.holidaySchedule ?? []) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(x.date) || !HHMM.test(x.startTime) || !HHMM.test(x.endTime)) return "callHours.holidaySchedule: date YYYY-MM-DD, times HHMM";
  }
  for (const sv of s.sip?.servers ?? []) {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(sv.hostname)) return `sip: "${sv.hostname}" is not a hostname`;
  }
  return undefined;
}

const callSettingsOf = (c: Record<string, any> | undefined): WaCallSettings => {
  if (!c) return {};
  const h = c.call_hours;
  return {
    ...(c.status ? { status: c.status } : {}), ...(c.call_icon_visibility ? { callIconVisibility: c.call_icon_visibility } : {}),
    ...(c.callback_permission_status ? { callbackPermissionStatus: c.callback_permission_status } : {}),
    ...(h ? { callHours: {
      ...(h.status ? { status: h.status } : {}), ...(h.timezone_id ? { timezoneId: h.timezone_id } : {}),
      ...(Array.isArray(h.weekly_operating_hours) ? { weeklyOperatingHours: h.weekly_operating_hours.map((w: any) => ({ dayOfWeek: String(w.day_of_week), openTime: String(w.open_time), closeTime: String(w.close_time) })) } : {}),
      ...(Array.isArray(h.holiday_schedule) ? { holidaySchedule: h.holiday_schedule.map((x: any) => ({ date: String(x.date), startTime: String(x.start_time), endTime: String(x.end_time) })) } : {}),
    } } : {}),
    ...(c.sip ? { sip: { ...(c.sip.status ? { status: c.sip.status } : {}), ...(Array.isArray(c.sip.servers) ? { servers: c.sip.servers.map((sv: any) => ({ hostname: String(sv.hostname), ...(sv.port ? { port: Number(sv.port) } : {}), ...(sv.request_uri_user_params ? { requestUriUserParams: sv.request_uri_user_params } : {}) })) } : {}) } } : {}),
  };
};

/** A WhatsApp group the business created (Groups API). */
export interface WaGroup {
  id: string;
  subject?: string;
  description?: string;
  createdAt?: string;
  suspended?: boolean;
  participantCount?: number;
  participants?: Array<{ waId?: string; userId?: string; username?: string }>;
  joinApprovalMode?: string;
}

export interface WaGroupJoinRequest { id: string; waId?: string; userId?: string; username?: string; createdAt?: string }

const tsIso = (v: unknown): string | undefined => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : typeof v === "string" && v ? v : undefined;
};

const groupOf = (g: Record<string, any>): WaGroup => ({
  id: String(g.id ?? g.group_id ?? ""),
  ...(g.subject ? { subject: String(g.subject) } : {}), ...(g.description ? { description: String(g.description) } : {}),
  ...(tsIso(g.creation_timestamp ?? g.created_at) ? { createdAt: tsIso(g.creation_timestamp ?? g.created_at)! } : {}),
  ...(typeof g.suspended === "boolean" ? { suspended: g.suspended } : {}),
  ...(typeof g.total_participant_count === "number" ? { participantCount: g.total_participant_count } : {}),
  ...(Array.isArray(g.participants) ? { participants: g.participants.map((p: any) => ({ ...(p.wa_id ? { waId: String(p.wa_id) } : {}), ...(p.user_id ? { userId: String(p.user_id) } : {}), ...(p.username ? { username: String(p.username) } : {}) })) } : {}),
  ...(g.join_approval_mode ? { joinApprovalMode: String(g.join_approval_mode) } : {}),
});

/** The business's WhatsApp username (people can find and write to it without the phone number). */
export interface WaBusinessUsername {
  username?: string;
  /** approved: live; reserved: kept for the business, not live yet. */
  status?: "approved" | "reserved" | string;
}

/** Meta's username rules: 3–35 characters, a-z 0-9 . _ */
export function usernameProblem(u: string): string | undefined {
  if (!/^[a-z0-9._]{3,35}$/.test(u)) return "A username is 3–35 characters: lowercase letters, digits, dots and underscores";
  return undefined;
}

export const WA_AUTOMATION_LIMITS = { prompts: 4, promptLength: 80, commands: 30, commandName: 32, commandDescription: 256, qrMessage: 140, qrCodes: 2000 } as const;

const EMOJI = /\p{Extended_Pictographic}/u;

/** Meta's rules for ice breakers and commands, checked before Meta is called. */
export function automationProblem(a: WaConversationalAutomation): string | undefined {
  const L = WA_AUTOMATION_LIMITS;
  if (a.prompts.length > L.prompts) return `Ice breakers: at most ${L.prompts}`;
  for (const p of a.prompts) {
    if (!p.trim()) return "Ice breakers: an empty one";
    if (p.length > L.promptLength) return `Ice breaker "${p.slice(0, 20)}…": at most ${L.promptLength} characters`;
    if (EMOJI.test(p)) return `Ice breaker "${p}": no emojis`;
  }
  if (a.commands.length > L.commands) return `Commands: at most ${L.commands}`;
  const seen = new Set<string>();
  for (const c of a.commands) {
    const name = c.name.replace(/^\//, "");
    if (!name) return "Commands: one has no name";
    if (name.length > L.commandName) return `Command /${name}: the name is at most ${L.commandName} characters`;
    if (/\s/.test(name)) return `Command /${name}: no spaces in the name`;
    if (!c.description.trim()) return `Command /${name}: it needs a description`;
    if (c.description.length > L.commandDescription) return `Command /${name}: the description is at most ${L.commandDescription} characters`;
    if (EMOJI.test(name) || EMOJI.test(c.description)) return `Command /${name}: no emojis`;
    if (seen.has(name.toLowerCase())) return `Command /${name}: twice`;
    seen.add(name.toLowerCase());
  }
  return undefined;
}

export function qrMessageProblem(message: string): string | undefined {
  if (!message.trim()) return "The message is empty";
  if (message.length > WA_AUTOMATION_LIMITS.qrMessage) return `The message is at most ${WA_AUTOMATION_LIMITS.qrMessage} characters`;
  return undefined;
}

const qrOf = (q: Record<string, unknown>): WaQrCode => ({
  code: String(q.code ?? ""), prefilledMessage: String(q.prefilled_message ?? ""), deepLinkUrl: String(q.deep_link_url ?? ""),
  ...(typeof q.qr_image_url === "string" && q.qr_image_url ? { qrImageUrl: q.qr_image_url } : {}),
});

export const WA_PROFILE_VERTICALS = [
  "UNDEFINED", "OTHER", "AUTO", "BEAUTY", "APPAREL", "EDU", "ENTERTAIN", "EVENT_PLAN", "FINANCE", "GROCERY", "GOVT", "HOTEL", "HEALTH",
  "NONPROFIT", "PROF_SERVICES", "RETAIL", "TRAVEL", "RESTAURANT", "NOT_A_BIZ",
] as const;

export interface WaGraphOptions {
  version?: string;
  phoneNumberId: string;
  wabaId: string;
  token: () => Promise<string | undefined>;
  fetch?: typeof fetch;
}

/** Split a text into WhatsApp messages (at paragraphs, then lines, then words). */
export function splitWhatsAppText(text: string, max = WABIZ_TEXT_MAX): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = Math.max(window.lastIndexOf("\n\n"), -1);
    if (cut < max * 0.5) cut = window.lastIndexOf("\n");
    if (cut < max * 0.5) cut = window.lastIndexOf(" ");
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

const TEMPLATE_FIELDS = "id,name,language,status,category,components,parameter_format,quality_score,rejected_reason";

function toButton(b: any): WaTemplateButton {
  const out: WaTemplateButton = {};
  for (const k of ["type", "text", "url", "phone_number", "otp_type", "flow_id"] as const) if (b?.[k] !== undefined) (out as Record<string, unknown>)[k] = String(b[k]);
  if (b?.example !== undefined) out.example = b.example;
  return out;
}

function toComponent(c: any): WaTemplateComponent {
  return {
    type: String(c?.type ?? ""), ...(c?.format ? { format: String(c.format) } : {}), ...(c?.text ? { text: String(c.text) } : {}),
    ...(Array.isArray(c?.buttons) ? { buttons: c.buttons.map(toButton) } : {}),
    ...(Array.isArray(c?.cards) ? { cards: c.cards.map((card: any) => ({ components: Array.isArray(card?.components) ? card.components.map(toComponent) : [] })) } : {}),
    ...(c?.example !== undefined ? { example: c.example } : {}),
    ...(c?.limited_time_offer ? { limited_time_offer: c.limited_time_offer } : {}),
    ...(c?.add_security_recommendation !== undefined ? { add_security_recommendation: !!c.add_security_recommendation } : {}),
    ...(c?.code_expiration_minutes !== undefined ? { code_expiration_minutes: Number(c.code_expiration_minutes) } : {}),
  };
}

export function toTemplate(t: any): WaTemplate {
  return {
    ...(t.id ? { id: String(t.id) } : {}), name: String(t.name), language: String(t.language), status: String(t.status ?? "UNKNOWN"),
    category: String(t.category ?? "UNKNOWN").toUpperCase(),
    ...(t.parameter_format ? { parameterFormat: String(t.parameter_format).toUpperCase() as WaTemplate["parameterFormat"] } : {}),
    components: Array.isArray(t.components) ? t.components.map(toComponent) : [],
    ...(t.quality_score?.score ? { quality: String(t.quality_score.score) } : {}),
    ...(t.rejected_reason && t.rejected_reason !== "NONE" ? { rejectedReason: String(t.rejected_reason) } : {}),
  };
}

/** A template definition to create or edit (Meta's shape: name, language, category, components, parameter_format). */
export interface WaTemplateDefinition {
  name: string;
  language: string;
  category: "UTILITY" | "MARKETING" | "AUTHENTICATION";
  components: Array<Record<string, unknown>>;
  parameterFormat?: "POSITIONAL" | "NAMED";
  /** Let Meta change the category when it does not match the content. */
  allowCategoryChange?: boolean;
}

export type WaAnalyticsKind = "messages" | "pricing" | "templates";

export class WaGraphClient {
  constructor(private readonly o: WaGraphOptions) {}

  private get version() { return this.o.version || WABIZ_DEFAULT_GRAPH_VERSION; }
  private get f() { return this.o.fetch ?? fetch; }

  private async token(): Promise<string> {
    const token = await this.o.token();
    if (!token) throw new WaGraphError("The access token is not set (Settings → Channels → WhatsApp Business)", 0);
    return token;
  }

  private async parse<T>(res: Response): Promise<T> {
    const text = await res.text();
    let json: any;
    try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
    if (!res.ok || json?.error) {
      const e = json?.error ?? {};
      const details = e.error_data?.details as string | undefined;
      // 131062: this message cannot go to a business-scoped user id (one-tap / zero-tap / copy-code authentication templates)
      const hint = e.code === 131062 ? " (this person is known only by their username: ask for their phone number with a request_contact_info message)" : "";
      throw new WaGraphError(
        `Meta refused the request (${res.status}${e.code ? `, code ${e.code}` : ""}): ${e.message ?? (text.slice(0, 200) || res.statusText)}${details ? ` — ${details}` : ""}${hint}`,
        res.status, typeof e.code === "number" ? e.code : undefined, e.error_user_title ?? e.type, details,
      );
    }
    return json as T;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.token();
    const res = await this.f(`${GRAPH_BASE}/${this.version}/${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    return this.parse<T>(res);
  }

  private recipient(to: string): Record<string, string> {
    // a group ("group:<id>") goes as recipient_type group; a phone number as `to`; a business-scoped user id as `recipient`
    if (to.startsWith("group:")) return { recipient_type: "group", to: to.slice(6) };
    return isPhoneWaId(to) ? { to } : { recipient: to };
  }

  /** Send any message body (whatsapp-business-messages.ts builds them); the wamid. */
  async sendPayload(to: string, payload: Record<string, unknown>, endpoint: "messages" | "marketing_messages" = "messages"): Promise<string> {
    const r = await this.request<{ messages?: Array<{ id: string }> }>("POST", `${this.o.phoneNumberId}/${endpoint}`, {
      messaging_product: "whatsapp", recipient_type: "individual", ...this.recipient(to), ...payload,
    });
    const id = r.messages?.[0]?.id;
    if (!id) throw new WaGraphError("Meta accepted the message but returned no id", 200);
    return id;
  }

  /** Send a text (split when longer than 4096); the wamids, in order. The first part may quote a message. */
  async sendText(to: string, text: string, o: { replyTo?: string; previewUrl?: boolean } = {}): Promise<string[]> {
    const ids: string[] = [];
    for (const [i, part] of splitWhatsAppText(markdownToWhatsApp(text)).entries()) {
      ids.push(await this.sendPayload(to, {
        ...(i === 0 && o.replyTo ? { context: { message_id: o.replyTo } } : {}),
        type: "text", text: { body: part, preview_url: o.previewUrl === true },
      }));
    }
    return ids;
  }

  /** Send a template with all its components (checked against its definition). */
  async sendTemplate(to: string, t: WaTemplate, input: WaBizTemplateInput | string[], o: { marketing?: boolean } = {}): Promise<string> {
    const components = templateComponents(t, Array.isArray(input) ? { body: input } : input);
    return this.sendPayload(to, {
      type: "template", template: { name: t.name, language: { code: t.language }, ...(components.length ? { components } : {}) },
    }, o.marketing ? "marketing_messages" : "messages");
  }

  /** Mark an inbound message read, with the typing indicator (it lasts until the reply, at most 25 s). */
  async markRead(wamid: string, typing: boolean): Promise<void> {
    await this.request("POST", `${this.o.phoneNumberId}/messages`, {
      messaging_product: "whatsapp", status: "read", message_id: wamid, ...(typing ? { typing_indicator: { type: "text" } } : {}),
    });
  }

  // ── Media ──

  /** Upload a file for sending (valid 30 days); its media id. */
  async uploadMedia(data: Buffer, mimeType: string, filename: string): Promise<string> {
    const token = await this.token();
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", mimeType);
    form.append("file", new Blob([new Uint8Array(data)], { type: mimeType }), filename);
    const res = await this.f(`${GRAPH_BASE}/${this.version}/${this.o.phoneNumberId}/media`, {
      method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(120_000),
    });
    const r = await this.parse<{ id?: string }>(res);
    if (!r.id) throw new WaGraphError("Meta accepted the upload but returned no media id", 200);
    return r.id;
  }

  /** A media's download URL (valid 5 minutes) and what Meta knows of it. */
  async mediaInfo(mediaId: string): Promise<{ url: string; mimeType?: string; sha256?: string; size?: number }> {
    const r = await this.request<{ url?: string; mime_type?: string; sha256?: string; file_size?: number | string }>("GET",
      `${encodeURIComponent(mediaId)}?phone_number_id=${encodeURIComponent(this.o.phoneNumberId)}`);
    if (!r.url) throw new WaGraphError("Meta returned no URL for the media", 200);
    return {
      url: r.url, ...(r.mime_type ? { mimeType: r.mime_type } : {}), ...(r.sha256 ? { sha256: r.sha256 } : {}),
      ...(r.file_size !== undefined && Number.isFinite(Number(r.file_size)) ? { size: Number(r.file_size) } : {}),
    };
  }

  /**
   * Download a media URL with the token: only https on Meta's hosts (the token never goes anywhere
   * else), at most maxBytes (checked on the header and while reading).
   */
  async downloadMedia(url: string, maxBytes: number): Promise<{ data: Buffer; mimeType?: string }> {
    if (!isMetaMediaUrl(url)) throw new WaGraphError(`Refused to download media from ${(() => { try { return new URL(url).hostname; } catch { return "an invalid URL"; } })()}: only Meta's hosts`, 0);
    const token = await this.token();
    const res = await this.f(url, { headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new WaGraphError(`Meta refused the media download (${res.status})`, res.status);
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > maxBytes) throw new WaGraphError(`The file is too large (${Math.ceil(declared / 1024)} KB; at most ${Math.floor(maxBytes / 1024)} KB)`, 413);
    const chunks: Buffer[] = [];
    let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new WaGraphError(`The file is too large (over ${Math.floor(maxBytes / 1024)} KB)`, 413);
        }
        chunks.push(Buffer.from(value));
      }
    }
    const type = res.headers.get("content-type") ?? undefined;
    return { data: Buffer.concat(chunks), ...(type ? { mimeType: type.split(";")[0]!.trim() } : {}) };
  }

  async deleteMedia(mediaId: string): Promise<void> {
    await this.request("DELETE", `${encodeURIComponent(mediaId)}?phone_number_id=${encodeURIComponent(this.o.phoneNumberId)}`);
  }

  // ── Templates ──

  /** Every template of the account (all pages, at most 2000). */
  async listTemplates(): Promise<WaTemplate[]> {
    const out: WaTemplate[] = [];
    let path: string | undefined = `${this.o.wabaId}/message_templates?fields=${TEMPLATE_FIELDS}&limit=100`;
    for (let i = 0; path && i < 20; i++) {
      const r: { data?: any[]; paging?: { cursors?: { after?: string }; next?: string } } = await this.request("GET", path);
      for (const t of r.data ?? []) out.push(toTemplate(t));
      const after = r.paging?.next ? r.paging.cursors?.after : undefined;
      path = after ? `${this.o.wabaId}/message_templates?fields=${TEMPLATE_FIELDS}&limit=100&after=${encodeURIComponent(after)}` : undefined;
    }
    return out;
  }

  /** Create a template (it goes to Meta's review); its id, status and category. */
  async createTemplate(d: WaTemplateDefinition): Promise<{ id: string; status: string; category: string }> {
    const r = await this.request<{ id?: string; status?: string; category?: string }>("POST", `${this.o.wabaId}/message_templates`, {
      name: d.name, language: d.language, category: d.category, components: d.components,
      ...(d.parameterFormat ? { parameter_format: d.parameterFormat } : {}),
      ...(d.allowCategoryChange ? { allow_category_change: true } : {}),
    });
    return { id: String(r.id ?? ""), status: String(r.status ?? "PENDING"), category: String(r.category ?? d.category) };
  }

  /** Edit a template's components (and category); it goes back to review. */
  async editTemplate(id: string, d: { components?: Array<Record<string, unknown>>; category?: string }): Promise<void> {
    await this.request("POST", encodeURIComponent(id), { ...(d.components ? { components: d.components } : {}), ...(d.category ? { category: d.category } : {}) });
  }

  /** Delete a template: every language by name, or one by its id. */
  async deleteTemplate(name: string, id?: string): Promise<void> {
    await this.request("DELETE", `${this.o.wabaId}/message_templates?name=${encodeURIComponent(name)}${id ? `&hsm_id=${encodeURIComponent(id)}` : ""}`);
  }

  // ── Business profile ──

  async businessProfile(): Promise<WaBusinessProfile> {
    const r = await this.request<{ data?: Array<Record<string, unknown>> }>("GET",
      `${this.o.phoneNumberId}/whatsapp_business_profile?fields=about,address,description,email,profile_picture_url,websites,vertical`);
    const p = r.data?.[0] ?? {};
    const sv = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    const out: WaBusinessProfile = {};
    if (sv(p.about)) out.about = sv(p.about); if (sv(p.address)) out.address = sv(p.address);
    if (sv(p.description)) out.description = sv(p.description); if (sv(p.email)) out.email = sv(p.email);
    if (sv(p.profile_picture_url)) out.profilePictureUrl = sv(p.profile_picture_url);
    if (Array.isArray(p.websites)) out.websites = p.websites.map(String);
    if (sv(p.vertical)) out.vertical = sv(p.vertical);
    return out;
  }

  async updateBusinessProfile(p: Omit<WaBusinessProfile, "profilePictureUrl"> & { profilePictureHandle?: string }): Promise<void> {
    await this.request("POST", `${this.o.phoneNumberId}/whatsapp_business_profile`, {
      messaging_product: "whatsapp",
      ...(p.about !== undefined ? { about: p.about } : {}), ...(p.address !== undefined ? { address: p.address } : {}),
      ...(p.description !== undefined ? { description: p.description } : {}), ...(p.email !== undefined ? { email: p.email } : {}),
      ...(p.websites !== undefined ? { websites: p.websites } : {}), ...(p.vertical !== undefined ? { vertical: p.vertical } : {}),
      ...(p.profilePictureHandle ? { profile_picture_handle: p.profilePictureHandle } : {}),
    });
  }

  // ── Conversational components, QR codes ──

  async conversationalAutomation(): Promise<WaConversationalAutomation> {
    const r = await this.request<{ conversational_automation?: Record<string, any> }>("GET", `${this.o.phoneNumberId}?fields=conversational_automation`);
    const a = r.conversational_automation ?? {};
    return {
      ...(typeof a.enable_welcome_message === "boolean" ? { welcomeMessage: a.enable_welcome_message } : {}),
      prompts: Array.isArray(a.prompts) ? a.prompts.map(String) : [],
      commands: Array.isArray(a.commands) ? a.commands.map((c: any) => ({ name: String(c?.command_name ?? ""), description: String(c?.command_description ?? "") })) : [],
    };
  }

  async setConversationalAutomation(a: WaConversationalAutomation): Promise<void> {
    await this.request("POST", `${this.o.phoneNumberId}/conversational_automation`, {
      ...(a.welcomeMessage !== undefined ? { enable_welcome_message: a.welcomeMessage } : {}),
      prompts: a.prompts,
      commands: a.commands.map((c) => ({ command_name: c.name.replace(/^\//, ""), command_description: c.description })),
    });
  }

  async username(): Promise<WaBusinessUsername> {
    const r = await this.request<Record<string, unknown>>("GET", `${this.o.phoneNumberId}/username`);
    return { ...(typeof r.username === "string" && r.username ? { username: r.username } : {}), ...(typeof r.status === "string" ? { status: r.status } : {}) };
  }

  async setUsername(username: string, force = false): Promise<WaBusinessUsername> {
    const r = await this.request<Record<string, unknown>>("POST", `${this.o.phoneNumberId}/username`, { username, ...(force ? { transfer_action: "force_transfer" } : {}) });
    return { username, ...(typeof r.status === "string" ? { status: r.status } : {}) };
  }

  async deleteUsername(): Promise<void> {
    await this.request("DELETE", `${this.o.phoneNumberId}/username`);
  }

  async usernameSuggestions(): Promise<string[]> {
    const r = await this.request<{ data?: Array<Record<string, unknown>> }>("GET", `${this.o.phoneNumberId}/username_suggestions`);
    return (r.data ?? []).flatMap((d) => (Array.isArray(d.username_suggestions) ? d.username_suggestions.map(String) : []));
  }

  /** Whether a BSUID is in Meta's contact book of the portfolio (its phone number is shared in webhooks). */
  async inContactBook(bsuid: string): Promise<boolean> {
    const r = await this.request<{ contacts?: Array<{ present?: boolean }> }>("GET", `${this.o.phoneNumberId}/contact_book?messaging_product=whatsapp&bsuid=${encodeURIComponent(bsuid)}`);
    return !!r.contacts?.[0]?.present;
  }

  async deleteFromContactBook(bsuid: string): Promise<void> {
    await this.request("DELETE", `${this.o.phoneNumberId}/contact_book?messaging_product=whatsapp&bsuid=${encodeURIComponent(bsuid)}`);
  }

  async qrCodes(): Promise<WaQrCode[]> {
    const r = await this.request<{ data?: Array<Record<string, unknown>> }>("GET", `${this.o.phoneNumberId}/message_qrdls`);
    return (r.data ?? []).map(qrOf);
  }

  async createQrCode(prefilledMessage: string, format: "PNG" | "SVG" = "SVG"): Promise<WaQrCode> {
    return qrOf(await this.request<Record<string, unknown>>("POST", `${this.o.phoneNumberId}/message_qrdls`, { prefilled_message: prefilledMessage, generate_qr_image: format }));
  }

  async updateQrCode(code: string, prefilledMessage: string): Promise<WaQrCode> {
    return qrOf(await this.request<Record<string, unknown>>("POST", `${this.o.phoneNumberId}/message_qrdls`, { code, prefilled_message: prefilledMessage }));
  }

  async deleteQrCode(code: string): Promise<void> {
    await this.request("DELETE", `${this.o.phoneNumberId}/message_qrdls/${encodeURIComponent(code)}`);
  }

  // ── Direct Send and commerce settings ──

  /** A utility / authentication message without a template (Direct Send); the wamid. */
  async sendDirect(to: string, d: { category: "utility" | "authentication"; text: string; button?: { text: string; url: string }; templateName?: string }): Promise<string> {
    const body = d.button
      ? { type: "interactive", interactive: { type: "cta_url", body: { text: d.text }, action: { name: "cta_url", parameters: { display_text: d.button.text, url: d.button.url } } } }
      : { type: "text", text: { body: d.text } };
    return this.sendPayload(to, { ...body, category: d.category, ...(d.templateName ? { direct_send_config: { template_name: d.templateName } } : {}) });
  }

  /** The templates Meta generated from Direct Sends. */
  async listGeneratedTemplates(): Promise<WaTemplate[]> {
    const r = await this.request<{ data?: any[] }>("GET", `${this.o.wabaId}/message_templates?source=AUTO_GENERATED&fields=${TEMPLATE_FIELDS}&limit=100`);
    return (r.data ?? []).map(toTemplate);
  }

  /** Cart and catalog in the chat. */
  async commerceSettings(): Promise<{ cartEnabled: boolean; catalogVisible: boolean }> {
    const r = await this.request<{ data?: Array<{ is_cart_enabled?: boolean; is_catalog_visible?: boolean }> }>("GET", `${this.o.phoneNumberId}/whatsapp_commerce_settings`);
    const d = r.data?.[0] ?? {};
    return { cartEnabled: d.is_cart_enabled !== false, catalogVisible: d.is_catalog_visible === true };
  }

  async setCommerceSettings(o: { cartEnabled?: boolean; catalogVisible?: boolean }): Promise<void> {
    if (o.cartEnabled !== undefined) await this.request("POST", `${this.o.phoneNumberId}/whatsapp_commerce_settings?is_cart_enabled=${o.cartEnabled}`);
    if (o.catalogVisible !== undefined) await this.request("POST", `${this.o.phoneNumberId}/whatsapp_commerce_settings?is_catalog_visible=${o.catalogVisible}`);
  }

  // ── Coexistence (WhatsApp Business app on the same number) and thread control ──

  /** Whether the number is also on the WhatsApp Business app. */
  async coexistence(): Promise<{ onBizApp: boolean; platformType?: string }> {
    const r = await this.request<{ is_on_biz_app?: boolean; platform_type?: string }>("GET", `${this.o.phoneNumberId}?fields=is_on_biz_app,platform_type`);
    return { onBizApp: r.is_on_biz_app === true, ...(r.platform_type ? { platformType: r.platform_type } : {}) };
  }

  /** Ask Meta to send the app's contacts or chat history (once per onboarding, within 24 hours of it). */
  async requestAppSync(type: "smb_app_state_sync" | "history"): Promise<string | undefined> {
    const r = await this.request<{ request_id?: string }>("POST", `${this.o.phoneNumberId}/smb_app_data`, { messaging_product: "whatsapp", sync_type: type });
    return r.request_id;
  }

  /** Pass, take or release who answers a conversation (conversation routing). */
  async threadControl(to: string, action: "pass" | "take" | "release", o: { targetRole?: string; metadata?: string } = {}): Promise<string | undefined> {
    const r = await this.request<{ request_id?: string }>("POST", `${this.o.phoneNumberId}/thread_control`, {
      messaging_product: "whatsapp", ...this.recipient(to), action,
      ...(o.metadata ? { metadata: o.metadata } : {}), ...(action === "pass" && o.targetRole ? { control_pass: { target_role: o.targetRole } } : {}),
    });
    return r.request_id;
  }

  // ── Calling ──

  async callSettings(): Promise<WaCallSettings> {
    const r = await this.request<{ calling?: Record<string, unknown> }>("GET", `${this.o.phoneNumberId}/settings`);
    return callSettingsOf(r.calling);
  }

  /** Change the calling settings (only the fields given). */
  async setCallSettings(s: WaCallSettings): Promise<void> {
    const h = s.callHours;
    await this.request("POST", `${this.o.phoneNumberId}/settings`, { calling: {
      ...(s.status ? { status: s.status } : {}), ...(s.callIconVisibility ? { call_icon_visibility: s.callIconVisibility } : {}),
      ...(s.callbackPermissionStatus ? { callback_permission_status: s.callbackPermissionStatus } : {}),
      ...(h ? { call_hours: {
        ...(h.status ? { status: h.status } : {}), ...(h.timezoneId ? { timezone_id: h.timezoneId } : {}),
        ...(h.weeklyOperatingHours ? { weekly_operating_hours: h.weeklyOperatingHours.map((w) => ({ day_of_week: w.dayOfWeek, open_time: w.openTime, close_time: w.closeTime })) } : {}),
        ...(h.holidaySchedule ? { holiday_schedule: h.holidaySchedule.map((x) => ({ date: x.date, start_time: x.startTime, end_time: x.endTime })) } : {}),
      } } : {}),
      ...(s.sip ? { sip: {
        ...(s.sip.status ? { status: s.sip.status } : {}),
        ...(s.sip.servers ? { servers: s.sip.servers.map((sv) => ({ hostname: sv.hostname, port: sv.port ?? 5061, ...(sv.requestUriUserParams ? { request_uri_user_params: sv.requestUriUserParams } : {}) })) } : {}),
      } } : {}),
    } });
  }

  /** Whether the business may call this person (their permission, and how many calls / requests are left). */
  async callPermission(user: string): Promise<WaCallPermission> {
    const q = isPhoneWaId(user) ? `user_wa_id=${encodeURIComponent(user)}` : `recipient=${encodeURIComponent(user)}`;
    const r = await this.request<Record<string, any>>("GET", `${this.o.phoneNumberId}/call_permissions?${q}`);
    const exp = r.permission?.expiration_time ?? r.permission?.expiration;
    return {
      status: String(r.permission?.status ?? "no_permission"),
      ...(exp ? { expiresAt: new Date(Number(exp) * 1000).toISOString() } : {}),
      actions: (Array.isArray(r.actions) ? r.actions : []).map((a: any) => ({
        action: String(a.action_name ?? ""), canPerform: a.can_perform_action === true,
        limits: (Array.isArray(a.limits) ? a.limits : []).map((l: any) => ({ period: String(l.time_period ?? ""), max: Number(l.max_allowed ?? 0), used: Number(l.current_usage ?? 0), ...(l.limit_expiration_time ? { resetsAt: new Date(Number(l.limit_expiration_time) * 1000).toISOString() } : {}) })),
      })),
    };
  }

  /** pre_accept / accept (with the answer SDP), reject, terminate a call. */
  async callAction(callId: string, action: "pre_accept" | "accept" | "reject" | "terminate", o: { sdp?: string; callbackData?: string } = {}): Promise<void> {
    await this.request("POST", `${this.o.phoneNumberId}/calls`, {
      messaging_product: "whatsapp", call_id: callId, action,
      ...(o.sdp ? { session: { sdp_type: "answer", sdp: o.sdp } } : {}), ...(o.callbackData ? { biz_opaque_callback_data: o.callbackData } : {}),
    });
  }

  /** Call someone (their permission is needed): the offer SDP; the wacid. */
  async startCall(to: string, sdp: string, callbackData?: string): Promise<string> {
    const r = await this.request<{ calls?: Array<{ id?: string }> }>("POST", `${this.o.phoneNumberId}/calls`, {
      messaging_product: "whatsapp", action: "connect", ...this.recipient(to), session: { sdp_type: "offer", sdp }, ...(callbackData ? { biz_opaque_callback_data: callbackData } : {}),
    });
    const id = r.calls?.[0]?.id;
    if (!id) throw new WaGraphError("Meta started no call", 200);
    return id;
  }

  // ── Groups ──

  async groups(): Promise<WaGroup[]> {
    const out: WaGroup[] = [];
    let path: string | undefined = `${this.o.phoneNumberId}/groups?limit=200`;
    for (let i = 0; path && i < 10; i++) {
      const r: { data?: { groups?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>; paging?: { cursors?: { after?: string }; next?: string } } = await this.request("GET", path);
      const list = Array.isArray(r.data) ? r.data : r.data?.groups ?? [];
      out.push(...list.map(groupOf));
      const after = r.paging?.next ? r.paging.cursors?.after : undefined;
      path = after ? `${this.o.phoneNumberId}/groups?limit=200&after=${encodeURIComponent(after)}` : undefined;
    }
    return out;
  }

  async group(id: string): Promise<WaGroup> {
    return groupOf({ id, ...(await this.request<Record<string, unknown>>("GET", `${encodeURIComponent(id)}?fields=subject,description,creation_timestamp,suspended,participants,total_participant_count,join_approval_mode`)) });
  }

  /** Create a group (Meta confirms it, with its id and invite link, by the group_lifecycle_update webhook). */
  async createGroup(o: { subject: string; description?: string; joinApprovalMode?: "approval_required" | "auto_approve" }): Promise<Record<string, unknown>> {
    return this.request("POST", `${this.o.phoneNumberId}/groups`, {
      messaging_product: "whatsapp", subject: o.subject, ...(o.description ? { description: o.description } : {}), ...(o.joinApprovalMode ? { join_approval_mode: o.joinApprovalMode } : {}),
    });
  }

  async updateGroup(id: string, o: { subject?: string; description?: string; profilePictureFile?: string }): Promise<void> {
    await this.request("POST", encodeURIComponent(id), {
      messaging_product: "whatsapp", ...(o.subject ? { subject: o.subject } : {}), ...(o.description !== undefined ? { description: o.description } : {}),
      ...(o.profilePictureFile ? { profile_picture_file: o.profilePictureFile } : {}),
    });
  }

  async deleteGroup(id: string): Promise<void> {
    await this.request("DELETE", encodeURIComponent(id));
  }

  async groupInviteLink(id: string, reset = false): Promise<string | undefined> {
    const r = await this.request<{ invite_link?: string }>(reset ? "POST" : "GET", `${encodeURIComponent(id)}/invite_link`, reset ? { messaging_product: "whatsapp" } : undefined);
    return r.invite_link;
  }

  /** Remove participants (phone numbers or BSUIDs, at most 8): they cannot join again by the link. */
  async removeGroupParticipants(id: string, users: string[]): Promise<{ removed: string[]; failed: string[] }> {
    const r = await this.request<Record<string, any>>("DELETE", `${encodeURIComponent(id)}/participants`, {
      messaging_product: "whatsapp", participants: users.map((u) => (isPhoneWaId(u.replace(/^\+/, "")) ? { user: u.replace(/^\+/, "") } : { user_id: u })),
    });
    const ids = (v: unknown) => (Array.isArray(v) ? v.map((x: any) => String(x?.user ?? x?.user_id ?? x?.wa_id ?? x)) : []);
    const failed = ids(r.failed_participants);
    return { removed: r.removed_participants ? ids(r.removed_participants) : users.filter((u) => !failed.includes(u)), failed };
  }

  async groupJoinRequests(id: string): Promise<WaGroupJoinRequest[]> {
    const r = await this.request<{ data?: Array<Record<string, unknown>> }>("GET", `${encodeURIComponent(id)}/join_requests`);
    return (r.data ?? []).map((j) => ({
      id: String(j.join_request_id ?? ""), ...(j.wa_id ? { waId: String(j.wa_id) } : {}), ...(j.user_id ? { userId: String(j.user_id) } : {}),
      ...(j.username ? { username: String(j.username) } : {}), ...(tsIso(j.creation_timestamp) ? { createdAt: tsIso(j.creation_timestamp)! } : {}),
    }));
  }

  async answerGroupJoinRequests(id: string, requestIds: string[], approve: boolean): Promise<{ done: string[]; failed: string[] }> {
    const r = await this.request<Record<string, any>>(approve ? "POST" : "DELETE", `${encodeURIComponent(id)}/join_requests`, { messaging_product: "whatsapp", join_requests: requestIds });
    const ids = (v: unknown) => (Array.isArray(v) ? v.map((x: any) => String(x?.join_request_id ?? x)) : []);
    return { done: ids(approve ? r.approved_join_requests : r.rejected_join_requests), failed: ids(r.failed_join_requests) };
  }

  /** Pin (1–30 days) or unpin a message in a group (at most 3 pinned). */
  async pinGroupMessage(id: string, messageId: string, pin: boolean, days?: number): Promise<string> {
    return this.sendPayload(`group:${id}`, { type: "pin", pin: { type: pin ? "pin" : "unpin", message_id: messageId, ...(pin ? { expiration_days: days ?? 7 } : {}) } });
  }

  // ── Flows ──

  async flows(): Promise<WaFlow[]> {
    const r = await this.request<{ data?: Array<Record<string, unknown>> }>("GET", `${this.o.wabaId}/flows?fields=id,name,status,categories,validation_errors&limit=100`);
    return (r.data ?? []).map(flowOf);
  }

  async flow(id: string): Promise<WaFlow> {
    return flowOf(await this.request<Record<string, unknown>>("GET", `${encodeURIComponent(id)}?fields=id,name,status,categories,validation_errors,json_version,data_api_version,endpoint_uri,preview.invalidate(false),health_status`));
  }

  async createFlow(o: { name: string; categories: string[]; flowJson?: string; publish?: boolean; cloneFlowId?: string; endpointUri?: string }): Promise<{ id: string; validationErrors: WaFlowValidationError[] }> {
    const r = await this.request<Record<string, unknown>>("POST", `${this.o.wabaId}/flows`, {
      name: o.name, categories: o.categories, ...(o.flowJson ? { flow_json: o.flowJson } : {}), ...(o.publish ? { publish: true } : {}),
      ...(o.cloneFlowId ? { clone_flow_id: o.cloneFlowId } : {}), ...(o.endpointUri ? { endpoint_uri: o.endpointUri } : {}),
    });
    if (!r.id) throw new WaGraphError("Meta created no flow", 200);
    return { id: String(r.id), validationErrors: flowErrorsOf(r.validation_errors) };
  }

  async updateFlow(id: string, o: { name?: string; categories?: string[]; endpointUri?: string }): Promise<void> {
    await this.request("POST", encodeURIComponent(id), {
      ...(o.name ? { name: o.name } : {}), ...(o.categories ? { categories: o.categories } : {}), ...(o.endpointUri !== undefined ? { endpoint_uri: o.endpointUri } : {}),
    });
  }

  /** Upload the Flow JSON (a draft's); Meta's validation errors. */
  async uploadFlowJson(id: string, json: string): Promise<WaFlowValidationError[]> {
    const token = await this.token();
    const form = new FormData();
    form.append("name", "flow.json");
    form.append("asset_type", "FLOW_JSON");
    form.append("file", new Blob([json], { type: "application/json" }), "flow.json");
    const res = await this.f(`${GRAPH_BASE}/${this.version}/${encodeURIComponent(id)}/assets`, {
      method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(60_000),
    });
    return flowErrorsOf((await this.parse<Record<string, unknown>>(res)).validation_errors);
  }

  /** The Flow JSON as Meta keeps it. */
  async flowJson(id: string): Promise<string | undefined> {
    const r = await this.request<{ data?: Array<{ asset_type?: string; download_url?: string }> }>("GET", `${encodeURIComponent(id)}/assets`);
    const url = r.data?.find((a) => a.asset_type === "FLOW_JSON")?.download_url;
    if (!url || !/^https:\/\//.test(url)) return undefined;
    const res = await this.f(url, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new WaGraphError(`The Flow JSON could not be downloaded (${res.status})`, res.status);
    return res.text();
  }

  async publishFlow(id: string): Promise<void> {
    await this.request("POST", `${encodeURIComponent(id)}/publish`);
  }

  async deprecateFlow(id: string): Promise<void> {
    await this.request("POST", `${encodeURIComponent(id)}/deprecate`);
  }

  async deleteFlow(id: string): Promise<void> {
    await this.request("DELETE", encodeURIComponent(id));
  }

  /** A new preview link (the old one stops working). */
  async refreshFlowPreview(id: string): Promise<{ url: string; expiresAt?: string } | undefined> {
    const r = await this.request<Record<string, any>>("GET", `${encodeURIComponent(id)}?fields=preview.invalidate(true)`);
    return r.preview?.preview_url ? { url: String(r.preview.preview_url), ...(r.preview.expires_at ? { expiresAt: String(r.preview.expires_at) } : {}) } : undefined;
  }

  /** The public key flows' data endpoint requests are encrypted with, and whether its signature is valid. */
  async flowEncryptionKey(): Promise<{ publicKey?: string; signatureStatus?: string }> {
    const r = await this.request<{ data?: Array<Record<string, unknown>> } & Record<string, unknown>>("GET", `${this.o.phoneNumberId}/whatsapp_business_encryption`);
    const d = (r.data?.[0] ?? r) as Record<string, unknown>;
    return { ...(typeof d.business_public_key === "string" ? { publicKey: d.business_public_key } : {}), ...(typeof d.business_public_key_signature_status === "string" ? { signatureStatus: d.business_public_key_signature_status } : {}) };
  }

  async setFlowEncryptionKey(publicKeyPem: string): Promise<void> {
    const token = await this.token();
    const res = await this.f(`${GRAPH_BASE}/${this.version}/${this.o.phoneNumberId}/whatsapp_business_encryption`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ business_public_key: publicKeyPem }).toString(), signal: AbortSignal.timeout(20_000),
    });
    await this.parse(res);
  }

  /** Resumable Upload (the profile photo): a handle to give the business profile. */
  async resumableUpload(appId: string, data: Buffer, mimeType: string): Promise<string> {
    const session = await this.request<{ id?: string }>("POST", `${encodeURIComponent(appId)}/uploads?file_length=${data.length}&file_type=${encodeURIComponent(mimeType)}`);
    if (!session.id) throw new WaGraphError("Meta opened no upload session", 200);
    const token = await this.token();
    const res = await this.f(`${GRAPH_BASE}/${this.version}/${session.id}`, {
      method: "POST", headers: { Authorization: `OAuth ${token}`, file_offset: "0" }, body: new Uint8Array(data), signal: AbortSignal.timeout(120_000),
    });
    const r = await this.parse<{ h?: string }>(res);
    if (!r.h) throw new WaGraphError("Meta returned no file handle", 200);
    return r.h;
  }

  // ── Blocked users ──

  async blockUsers(users: string[], block: boolean): Promise<{ done: string[]; failed: Array<{ user: string; error: string }> }> {
    const r = await this.request<{ block_users?: { added_users?: any[]; removed_users?: any[]; failed_users?: any[] } }>(block ? "POST" : "DELETE", `${this.o.phoneNumberId}/block_users`, {
      messaging_product: "whatsapp", block_users: users.map((u) => (isPhoneWaId(u) ? { user: `+${u}` } : { user_id: u })),
    });
    const b = r.block_users ?? {};
    const list = (block ? b.added_users : b.removed_users) ?? [];
    return {
      done: list.map((u: any) => String(u.wa_id ?? u.input ?? u.user_id ?? "")),
      failed: (b.failed_users ?? []).map((u: any) => ({ user: String(u.wa_id ?? u.input ?? u.user_id ?? ""), error: String(u.errors?.[0]?.message ?? u.errors?.[0]?.title ?? "refused") })),
    };
  }

  async blockedUsers(limit = 100): Promise<string[]> {
    const r = await this.request<{ data?: Array<{ wa_id?: string; messaging_product?: string; user_id?: string }> }>("GET", `${this.o.phoneNumberId}/block_users?limit=${limit}`);
    return (r.data ?? []).map((u) => String(u.wa_id ?? u.user_id ?? "")).filter(Boolean);
  }

  // ── Analytics ──

  /**
   * messages: sent / delivered per window (analytics); pricing: cost and volume per category
   * (pricing_analytics); templates: sent, delivered, read, clicked per template (template_analytics, 90 days).
   */
  async analytics(kind: WaAnalyticsKind, o: { start: number; end: number; granularity?: string; templateIds?: string[]; dimensions?: string[] }): Promise<unknown> {
    if (kind === "templates") {
      if (!o.templateIds?.length) throw new WaGraphError("Template analytics need template ids (at most 10)", 0);
      const q = new URLSearchParams({
        start: String(o.start), end: String(o.end), granularity: "DAILY", template_ids: JSON.stringify(o.templateIds.slice(0, 10)),
        metric_types: JSON.stringify(["SENT", "DELIVERED", "READ", "CLICKED"]),
      });
      return this.request("GET", `${this.o.wabaId}/template_analytics?${q.toString()}`);
    }
    // the whole account (Meta filters by display numbers, not ids: every number of the account is counted)
    const phones = "";
    const field = kind === "messages"
      ? `analytics.start(${o.start}).end(${o.end}).granularity(${o.granularity ?? "DAY"})${phones}`
      : `pricing_analytics.start(${o.start}).end(${o.end}).granularity(${o.granularity ?? "DAILY"})${phones}${o.dimensions?.length ? `.dimensions(${JSON.stringify(o.dimensions)})` : ""}`;
    return this.request("GET", `${this.o.wabaId}?fields=${encodeURIComponent(field)}`);
  }

  // ── Phone number ──

  /** The phone number as Meta knows it: name and its review, quality rating, messaging limit tier, mode. */
  async phoneInfo(): Promise<WaPhoneInfo> {
    const r = await this.request<Record<string, unknown>>("GET",
      `${this.o.phoneNumberId}?fields=id,display_phone_number,verified_name,quality_rating,messaging_limit_tier,name_status,new_name_status,code_verification_status,throughput,platform_type,account_mode,is_official_business_account`);
    const s = (v: unknown) => (typeof v === "string" && v ? v : typeof v === "boolean" ? String(v) : undefined);
    const throughput = (r.throughput as { level?: unknown } | undefined)?.level;
    const out: WaPhoneInfo = {};
    const set = (k: keyof WaPhoneInfo, v: unknown) => { const x = s(v); if (x) out[k] = x; };
    set("id", r.id); set("displayPhoneNumber", r.display_phone_number); set("verifiedName", r.verified_name);
    set("qualityRating", r.quality_rating); set("messagingLimitTier", r.messaging_limit_tier); set("nameStatus", r.name_status);
    set("newNameStatus", r.new_name_status); set("codeVerificationStatus", r.code_verification_status); set("throughput", throughput);
    set("platformType", r.platform_type); set("accountMode", r.account_mode); set("officialBusinessAccount", r.is_official_business_account);
    return out;
  }

  /** Register the number for the Cloud API with its two-step verification PIN (6 digits). */
  async register(pin: string): Promise<void> {
    await this.request("POST", `${this.o.phoneNumberId}/register`, { messaging_product: "whatsapp", pin });
  }

  async deregister(): Promise<void> {
    await this.request("POST", `${this.o.phoneNumberId}/deregister`, {});
  }

  /** Set (or change) the two-step verification PIN. */
  async setTwoStepPin(pin: string): Promise<void> {
    await this.request("POST", this.o.phoneNumberId, { pin });
  }

  async requestCode(method: "SMS" | "VOICE", language: string): Promise<void> {
    await this.request("POST", `${this.o.phoneNumberId}/request_code`, { code_method: method, language });
  }

  async verifyCode(code: string): Promise<void> {
    await this.request("POST", `${this.o.phoneNumberId}/verify_code`, { code });
  }

  /** The callback Meta calls for this number (an override of the app's), if any. */
  async webhookConfiguration(): Promise<{ application?: string; phoneNumber?: string; whatsappBusinessAccount?: string }> {
    const r = await this.request<{ webhook_configuration?: Record<string, unknown> }>("GET", `${this.o.phoneNumberId}?fields=webhook_configuration`);
    const w = r.webhook_configuration ?? {};
    const sv = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    return {
      ...(sv(w.application) ? { application: sv(w.application) } : {}), ...(sv(w.phone_number) ? { phoneNumber: sv(w.phone_number) } : {}),
      ...(sv(w.whatsapp_business_account) ? { whatsappBusinessAccount: sv(w.whatsapp_business_account) } : {}),
    };
  }

  /** Point this number's deliveries at a callback of its own (one app shared by several instances); "" removes the override. */
  async setWebhookOverride(callbackUrl: string, verifyToken: string): Promise<void> {
    await this.request("POST", this.o.phoneNumberId, { webhook_configuration: { override_callback_uri: callbackUrl, verify_token: verifyToken } });
  }

  /** Subscribe the app to the account's webhooks (without it no message reaches the webhook). */
  async subscribeApp(): Promise<void> {
    await this.request("POST", `${this.o.wabaId}/subscribed_apps`, {});
  }
}

/** What the notification channel needs from the service (whatsapp-business-service.ts). */
export interface WaBusinessNotifier {
  notify(channel: string, notification: Notification): Promise<void>;
  test(channel: string): Promise<boolean>;
}

/**
 * The notification channel: notification rules and conversation pipes hand their notifications to
 * the service, which applies the window, opt-out and caps (free-form inside the window; outside it
 * the configured notification template, or a failure).
 */
export class WaBusinessChannel implements NotificationChannel {
  readonly type = "whatsapp-business";
  constructor(private readonly name: string, private readonly notifier: () => WaBusinessNotifier | undefined) {}

  private service(): WaBusinessNotifier {
    const s = this.notifier();
    if (!s) throw new Error(`WhatsApp Business channel "${this.name}" is not running`);
    return s;
  }

  async send(notification: Notification): Promise<void> {
    await this.service().notify(this.name, notification);
  }

  async test(): Promise<boolean> {
    return this.service().test(this.name);
  }
}
