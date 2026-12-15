/**
 * A connector tool's result in a chat (Polpo's chat, an agent's chat, a channel conversation): text
 * for the model, and the images it returned (a 3D printer's camera snapshot, a screenshot) kept.
 *
 * - each image is saved in the instance's media log as a "capture" entry (MediaService.saveCapture:
 *   no model, no cost), so the person sees it in the chat and on the Media page;
 * - the text names each image (its media ref and file) instead of "[image image/jpeg]";
 * - `onImages` hands the images to the chat loop: their media refs for the person (the tool call's
 *   images) and their bytes, so a model that takes images sees them.
 *
 * Without a media service the text is toolResultText's and the bytes still reach `onImages`.
 */
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { MediaCaller } from "@polpo-ai/core";
import type { CaptureResult } from "../media/service.js";
import { toolResultText } from "./tools.js";

/** An image of a tool result, as the chat loop gets it. */
export interface ChatToolImage {
  /** Base64 bytes (what a vision model is given). */
  data: string;
  mimeType: string;
  /** Saved in the media log: its entry, index and API path. */
  mediaId?: string;
  index?: number;
  url?: string;
}

/**
 * Where the turn comes from: a channel person sees nothing until the image is sent there
 * ("unsendable": a channel chat whose tools cannot send files, e.g. an agent endpoint's).
 */
export type ChatImageChannel = "telegram" | "whatsapp-business" | "unsendable";

export interface ChatToolResultOptions {
  media?: { saveCapture(images: Array<{ base64: string; mimeType?: string }>, caller: MediaCaller, source: string, opts?: { prompt?: string }): Promise<CaptureResult> };
  caller: MediaCaller;
  /** Where the images came from (default: "connector:<id>/<tool>" from the result's details). */
  source?: string;
  /** A channel turn (Telegram, WhatsApp Business): the text says how to send the images there. */
  channel?: ChatImageChannel;
  onImages?: (images: ChatToolImage[]) => void;
}

/** "connector:<id>/<tool>" from a bridged MCP tool's details. */
export function connectorSource(result: AgentToolResult<unknown>, fallback: string): string {
  const d = result.details as { connector?: unknown; tool?: unknown } | undefined;
  return typeof d?.connector === "string" && typeof d.tool === "string" ? `connector:${d.connector}/${d.tool}` : fallback;
}

function sendHint(ref: string, channel: ChatImageChannel | undefined): string {
  if (channel === "telegram") return `not sent yet: to show it to the person, send it with telegram_send_media (kind photo, file "${ref}") or send_message (files ["${ref}"])`;
  if (channel === "whatsapp-business") return `not sent yet: to show it to the person, send it with wabiz_send_media (path "${ref}")`;
  if (channel === "unsendable") return "kept in the media log; the person in this chat does not see it";
  return "shown to the person in this chat";
}

/** The result as one string for the model, with every image saved and named (see the module comment). */
export async function chatToolResultText(result: AgentToolResult<unknown>, opts: ChatToolResultOptions): Promise<string> {
  const images = result.content.filter((c): c is { type: "image"; data: string; mimeType: string } => (c as { type?: string }).type === "image" && typeof (c as { data?: unknown }).data === "string");
  if (!images.length) return toolResultText(result);
  let saved: CaptureResult | undefined;
  if (opts.media) {
    const source = opts.source ?? connectorSource(result, "tool");
    saved = await opts.media.saveCapture(images.map((i) => ({ base64: i.data, mimeType: i.mimeType })), opts.caller, source).catch(() => undefined);
  }
  opts.onImages?.(images.map((img, i) => {
    const s = saved?.images[i];
    return { data: img.data, mimeType: s?.mimeType ?? img.mimeType, ...(s && saved ? { mediaId: saved.id, index: s.index, url: s.url } : {}) };
  }));
  if (!saved) return toolResultText(result);
  let n = 0;
  return result.content.map((c: any) => {
    if (c.type === "text") return c.text;
    if (c.type !== "image" || typeof c.data !== "string") return "";
    const s = saved!.images[n++];
    if (!s) return `[image ${c.mimeType}]`;
    const ref = `${saved!.id}#${s.index}`;
    return `[image ${n} (${s.mimeType}): media ${ref} — ${sendHint(ref, opts.channel)}; file .polpo/${s.path}]`;
  }).join("\n");
}
