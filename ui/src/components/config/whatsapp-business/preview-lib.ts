/**
 * Pure helpers for the composer and its live preview: WhatsApp's text formatting as spans, ids made
 * from titles (reply buttons, list rows), and coordinates read from what people paste.
 */

export interface WaSpan {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  mono?: boolean;
  /** A template variable still to fill ({{1}}, {{name}}). */
  variable?: boolean;
}

const FORMAT = /```([\s\S]+?)```|\{\{\s*(\w+)\s*\}\}|\*([^*\n]+)\*|_([^_\n]+)_|~([^~\n]+)~/g;

/** WhatsApp's formatting (*bold*, _italic_, ~strike~, ```mono```) and unfilled {{variables}} as spans. */
export function waSpans(text: string): WaSpan[] {
  const out: WaSpan[] = [];
  let last = 0;
  for (const m of text.matchAll(FORMAT)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ text: text.slice(last, at) });
    if (m[1] !== undefined) out.push({ text: m[1], mono: true });
    else if (m[2] !== undefined) out.push({ text: `{{${m[2]}}}`, variable: true });
    else if (m[3] !== undefined) out.push({ text: m[3], bold: true });
    else if (m[4] !== undefined) out.push({ text: m[4], italic: true });
    else if (m[5] !== undefined) out.push({ text: m[5], strike: true });
    last = at + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** An id from a title: lower case, no accents, words joined by "_" (the fallback when nothing is left). */
export function slugId(title: string, fallback: string): string {
  const s = title.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
  return s || fallback;
}

/** One unique id per item: the id given, else one made from the title; repeats get _2, _3… */
export function uniqueIds(items: Array<{ title: string; id?: string }>, prefix: string): string[] {
  const seen = new Map<string, number>();
  return items.map((item, i) => {
    const base = item.id?.trim() || slugId(item.title, `${prefix}${i + 1}`);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}_${n}`;
  });
}

const inRange = (lat: number, lng: number) => Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

/**
 * Coordinates from what people paste: "41.9028, 12.4964", a Google Maps link ("…/@41.9028,12.4964,15z"
 * or "?q=41.9028,12.4964"). Undefined when there are none or they are out of range.
 */
export function parseCoordinates(input: string): { latitude: number; longitude: number } | undefined {
  const s = input.trim();
  if (!s) return undefined;
  const m = /@(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/.exec(s)
    ?? /[?&](?:q|query|ll|destination)=(-?\d+(?:\.\d+)?)(?:,|%2C)\s*(-?\d+(?:\.\d+)?)/i.exec(s)
    ?? /^(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)$/.exec(s);
  if (!m) return undefined;
  const latitude = Number(m[1]);
  const longitude = Number(m[2]);
  return Number.isFinite(latitude) && Number.isFinite(longitude) && inRange(latitude, longitude) ? { latitude, longitude } : undefined;
}

/** A template's sample values for its body variables, from Meta's example (positional or named). */
export function templateExamples(components: Array<{ type: string; example?: unknown }> | undefined): Record<string, string> {
  const body = (components ?? []).find((c) => c.type.toUpperCase() === "BODY");
  const ex = body?.example as { body_text?: unknown; body_text_named_params?: unknown } | undefined;
  const out: Record<string, string> = {};
  const positional = Array.isArray(ex?.body_text) && Array.isArray(ex.body_text[0]) ? (ex.body_text[0] as unknown[]) : [];
  positional.forEach((v, i) => { if (typeof v === "string" && v) out[String(i + 1)] = v; });
  if (Array.isArray(ex?.body_text_named_params)) {
    for (const p of ex.body_text_named_params as Array<{ param_name?: unknown; example?: unknown }>) {
      if (typeof p.param_name === "string" && typeof p.example === "string") out[p.param_name] = p.example;
    }
  }
  return out;
}

/** The sample media of a template's header (Meta keeps it with the template), to show in the preview. */
export function templateHeaderSample(components: Array<{ type: string; example?: unknown }> | undefined): string | undefined {
  const header = (components ?? []).find((c) => c.type.toUpperCase() === "HEADER");
  const handle = (header?.example as { header_handle?: unknown } | undefined)?.header_handle;
  const first = Array.isArray(handle) ? handle[0] : undefined;
  return typeof first === "string" && /^https:\/\//.test(first) ? first : undefined;
}
