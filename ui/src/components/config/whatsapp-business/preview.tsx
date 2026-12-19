/**
 * The live preview of a message being written, drawn the way WhatsApp shows it to the contact: the
 * bubble on the chat wallpaper with its header (text, photo, video, document, place), the formatted
 * body, the footer, the time and ticks, and the buttons under a divider. A list's button opens the
 * list as the contact sees it. Colours come from the WhatsApp tokens (light and dark themes).
 */
import { useState } from "react";
import type { LucideIcon } from "lucide-react";
import {
  CheckCheck, Copy, CornerUpLeft, ExternalLink, FileText, Image as ImageIcon, List, MapPin, Mic, Phone, Play, Workflow,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { waSpans } from "./preview-lib";

export type WaPreviewButtonKind = "reply" | "link" | "phone" | "copy" | "location" | "flow" | "list" | "other";

export interface WaPreviewMessage {
  header?:
    | { type: "text"; text: string }
    | { type: "image" | "video" | "document" | "audio" | "sticker"; src?: string; name?: string }
    | { type: "location"; name?: string; address?: string; latitude?: number; longitude?: number };
  body?: string;
  footer?: string;
  buttons?: Array<{ label: string; kind: WaPreviewButtonKind }>;
  list?: { button: string; sections: Array<{ title?: string; rows: Array<{ title: string; description?: string }> }> };
  /** Shown under the preview (what the bubble cannot show, e.g. carousel cards). */
  note?: string;
}

const BUTTON_ICON: Record<WaPreviewButtonKind, LucideIcon> = {
  reply: CornerUpLeft, link: ExternalLink, phone: Phone, copy: Copy, location: MapPin, flow: Workflow, list: List, other: CornerUpLeft,
};

/** Text with WhatsApp's formatting; unfilled template variables stand out. */
export function WaFormatted({ text, className }: { text: string; className?: string }) {
  return (
    <p className={cn("whitespace-pre-wrap break-words text-small", className)}>
      {waSpans(text).map((s, i) => {
        if (s.variable) return <span key={i} className="rounded-sm bg-wa-accent/15 px-1 font-mono text-caption text-wa-accent" data-testid="wabiz-preview-variable">{s.text}</span>;
        if (s.mono) return <code key={i} className="font-mono text-caption">{s.text}</code>;
        if (s.bold) return <strong key={i}>{s.text}</strong>;
        if (s.italic) return <em key={i}>{s.text}</em>;
        if (s.strike) return <s key={i}>{s.text}</s>;
        return <span key={i}>{s.text}</span>;
      })}
    </p>
  );
}

function MediaHeader({ h }: { h: Extract<NonNullable<WaPreviewMessage["header"]>, { type: "image" | "video" | "document" | "audio" | "sticker" }> }) {
  if ((h.type === "image" || h.type === "sticker") && h.src) {
    return <img src={h.src} alt="" className={cn("rounded-md object-cover", h.type === "sticker" ? "h-24 w-24" : "max-h-48 w-full")} data-testid="wabiz-preview-image" />;
  }
  if (h.type === "video") {
    return (
      <div className="relative flex aspect-video w-full items-center justify-center overflow-hidden rounded-md bg-wa-bubble-foreground/10">
        {h.src && <video src={h.src} muted className="absolute inset-0 h-full w-full object-cover" />}
        <span className="relative flex h-10 w-10 items-center justify-center rounded-pill bg-wa-bubble-foreground/40 text-wa-bubble-in"><Play className="h-5 w-5" /></span>
      </div>
    );
  }
  if (h.type === "document" || h.type === "audio") {
    const Icon = h.type === "audio" ? Mic : FileText;
    return (
      <div className="flex items-center gap-2 rounded-md bg-wa-bubble-foreground/5 px-2 py-2">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-wa-accent/15 text-wa-accent"><Icon className="h-4 w-4" /></span>
        <span className="min-w-0 truncate text-caption">{h.name || (h.type === "audio" ? "Audio" : "Document")}</span>
      </div>
    );
  }
  return (
    <div className="flex aspect-[1.91/1] w-full flex-col items-center justify-center gap-1 rounded-md bg-wa-bubble-foreground/10 text-wa-meta">
      <ImageIcon className="h-6 w-6" />
      <span className="text-micro">{h.type === "sticker" ? "Sticker" : "Image"}</span>
    </div>
  );
}

function LocationHeader({ h }: { h: Extract<NonNullable<WaPreviewMessage["header"]>, { type: "location" }> }) {
  const coords = h.latitude !== undefined && h.longitude !== undefined && Number.isFinite(h.latitude) && Number.isFinite(h.longitude)
    ? `${h.latitude.toFixed(5)}, ${h.longitude.toFixed(5)}` : undefined;
  return (
    <div className="overflow-hidden rounded-md bg-wa-bubble-foreground/5" data-testid="wabiz-preview-location">
      <div className="flex h-24 items-center justify-center bg-[radial-gradient(var(--wa-wallpaper-pattern)_1.2px,transparent_1.2px)] bg-[length:12px_12px] bg-wa-accent/10">
        <MapPin className="h-8 w-8 fill-wa-accent/30 text-wa-accent" />
      </div>
      {(h.name || h.address || coords) && (
        <div className="px-2 py-1.5">
          {h.name && <p className="text-small font-medium">{h.name}</p>}
          {(h.address || coords) && <p className="text-caption text-wa-meta">{h.address || coords}</p>}
        </div>
      )}
    </div>
  );
}

export function WaPreview({ message, quoted, className }: { message: WaPreviewMessage; quoted?: string; className?: string }) {
  const [listOpen, setListOpen] = useState(false);
  const { header, body, footer, buttons = [], list } = message;
  const empty = !header && !body?.trim() && !footer && !buttons.length;
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return (
    <div className={cn("space-y-2 rounded-lg bg-wa-wallpaper bg-[radial-gradient(var(--wa-wallpaper-pattern)_1.2px,transparent_1.2px)] bg-[length:18px_18px] p-3", className)} data-testid="wabiz-preview">
      <p className="mx-auto w-fit rounded-lg bg-wa-bubble-in px-2 py-0.5 text-micro font-medium uppercase tracking-label text-wa-meta shadow-card">Preview</p>
      <div className="ml-auto w-fit min-w-40 max-w-full pr-2">
        <div className="relative rounded-lg rounded-tr-none bg-wa-bubble-out text-wa-bubble-foreground shadow-card">
          <span aria-hidden className="absolute -right-2 top-0 h-3 w-2 bg-wa-bubble-out [clip-path:polygon(0_0,100%_0,0_100%)]" />
          <div className="space-y-1 p-1.5 pb-1">
            {quoted && <p className="truncate rounded-md border-l-4 border-wa-accent bg-wa-bubble-foreground/5 px-2 py-1 text-caption text-wa-meta">{quoted}</p>}
            {header?.type === "text" && header.text && <WaFormatted text={header.text} className="px-1 font-semibold" />}
            {header && header.type !== "text" && header.type !== "location" && <MediaHeader h={header} />}
            {header?.type === "location" && <LocationHeader h={header} />}
            {body?.trim() ? <WaFormatted text={body} className="px-1" />
              : empty ? <p className="px-1 text-small italic text-wa-meta">Your message appears here</p> : null}
            {footer && <p className="px-1 text-caption text-wa-meta">{footer}</p>}
            <p className="flex items-center justify-end gap-1 px-1 text-micro text-wa-meta">{time}<CheckCheck className="h-3.5 w-3.5 text-wa-tick-read" /></p>
          </div>
          {buttons.length > 0 && (
            <div className="divide-y divide-wa-bubble-foreground/10 border-t border-wa-bubble-foreground/10" data-testid="wabiz-preview-buttons">
              {buttons.map((b, i) => {
                const Icon = BUTTON_ICON[b.kind];
                const inner = <><Icon className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{b.label}</span></>;
                const cls = "flex w-full items-center justify-center gap-1.5 px-3 py-2 text-small font-medium text-wa-accent";
                return b.kind === "list" && list
                  ? <button key={i} type="button" className={cn(cls, "hover:bg-wa-bubble-foreground/5")} onClick={() => setListOpen((o) => !o)} aria-expanded={listOpen}>{inner}</button>
                  : <div key={i} className={cls}>{inner}</div>;
              })}
            </div>
          )}
        </div>
      </div>
      {list && listOpen && (
        <div className="overflow-hidden rounded-lg bg-wa-bubble-in text-wa-bubble-foreground shadow-card" data-testid="wabiz-preview-list">
          <p className="border-b border-wa-bubble-foreground/10 px-3 py-2 text-center text-small font-semibold">{list.button || "Options"}</p>
          {list.sections.map((s, si) => (
            <div key={si} className="py-1">
              {s.title && <p className="px-3 pt-1 text-micro font-medium uppercase tracking-label text-wa-accent">{s.title}</p>}
              {s.rows.map((r, ri) => (
                <div key={ri} className="flex items-center gap-3 px-3 py-1.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-small">{r.title || `Option ${ri + 1}`}</p>
                    {r.description && <p className="truncate text-caption text-wa-meta">{r.description}</p>}
                  </div>
                  <span aria-hidden className="h-4 w-4 shrink-0 rounded-pill border-2 border-wa-meta" />
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
      {list && !listOpen && <p className="text-center text-micro text-wa-meta">Tap “{list.button || "Options"}” to see the list</p>}
      {message.note && <p className="text-center text-micro text-wa-meta">{message.note}</p>}
    </div>
  );
}
