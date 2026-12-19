/**
 * The operator's composer in a contact's conversation. By default a chat bar, like WhatsApp: write
 * and press Enter. The «+» opens the other kinds — inside the 24-hour window a photo, video or file
 * (chosen, dropped or by public link), reply buttons, a list, a link button, a place, a request for
 * the contact's location or phone number; always a template (and Direct Send when the channel has
 * it). Each kind opens a builder with a live preview of the message as the contact will see it.
 * Technical fields (reply ids) are made from the titles and stay behind «Reply IDs». A template's
 * values (header media, body variables with Meta's sample values as hints, button values, carousel
 * cards, the one-time code) are checked against its synced definition; Meta's limits are checked
 * here too (the server checks them again).
 * Starting a new conversation (recordOptIn given): the template asks the operator to confirm the
 * recipient's consent — required for a marketing template — and records it before sending.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { LucideIcon } from "lucide-react";
import {
  ChevronDown, Clock, ExternalLink, LayoutTemplate, List, Loader2, MapPin, MessageSquareText, MousePointerClick, Navigation, Paperclip,
  Phone, Plus, Send, Trash2, Upload, X, Zap,
} from "lucide-react";
import { toast } from "sonner";
import type { WaBizFileInput, WaBizMediaKind, WaBizOutbound, WaBizTemplateInput, WaBusinessMessage, WaBusinessSendResult, WaBusinessTemplate } from "@polpo-ai/react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import {
  WA_LIMIT, cleanTemplateInput, fileToBase64, fillVars, formatBytes, mediaKindFor, mediaProblem, outboundProblem, templateInputProblems, templateNeeds,
  templateVars, type TemplateNeeds,
} from "./wabiz-lib";
import { parseCoordinates, templateExamples, templateHeaderSample, uniqueIds } from "./preview-lib";
import { WaPreview, type WaPreviewButtonKind, type WaPreviewMessage } from "./preview";

export type ComposerMode = "text" | "media" | "buttons" | "list" | "cta" | "location_request" | "request_contact_info" | "location" | "template" | "direct";

interface ModeInfo { mode: ComposerMode; label: string; hint: string; icon: LucideIcon; window: boolean }

const MODES: ModeInfo[] = [
  { mode: "text", label: "Text", hint: "A plain message", icon: MessageSquareText, window: true },
  { mode: "media", label: "Photo, video or file", hint: "From your computer or a public link", icon: Paperclip, window: true },
  { mode: "buttons", label: "Reply buttons", hint: "Up to 3 answers the contact taps", icon: MousePointerClick, window: true },
  { mode: "list", label: "List of options", hint: "A menu with up to 10 choices", icon: List, window: true },
  { mode: "cta", label: "Link button", hint: "A button that opens a web page", icon: ExternalLink, window: true },
  { mode: "location", label: "Place", hint: "A point on the map", icon: MapPin, window: true },
  { mode: "location_request", label: "Ask for location", hint: "The contact shares where they are", icon: Navigation, window: true },
  { mode: "request_contact_info", label: "Ask for phone number", hint: "The contact shares their number", icon: Phone, window: true },
  { mode: "template", label: "Template", hint: "Approved by Meta: works at any time", icon: LayoutTemplate, window: false },
  { mode: "direct", label: "Direct Send", hint: "An update without a template (utility only)", icon: Zap, window: false },
];

function Counter({ value, max }: { value: string; max: number }) {
  return <span className={cn("text-micro font-normal tabular-nums", value.length > max ? "text-destructive" : "text-muted-foreground")}>{value.length}/{max}</span>;
}

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs font-medium">{label}{hint}</div>
      {children}
    </div>
  );
}

/** A small «+ Header»-style button that reveals an optional field. */
function AddChip({ children, onClick, disabled, testId }: { children: React.ReactNode; onClick: () => void; disabled?: boolean; testId?: string }) {
  return (
    <Button type="button" size="sm" variant="outline" className="h-7 gap-1 rounded-pill text-xs" onClick={onClick} disabled={disabled} data-testid={testId}>
      <Plus className="h-3 w-3" />{children}
    </Button>
  );
}

function RemoveButton({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) {
  return <Button type="button" size="icon" variant="ghost" className="h-7 w-7 shrink-0 text-muted-foreground" aria-label={label} disabled={disabled} onClick={onClick}><Trash2 className="h-3.5 w-3.5" /></Button>;
}

export interface WaComposerProps {
  windowOpen: boolean;
  optedOut?: boolean;
  blocked?: boolean;
  templates: WaBusinessTemplate[];
  replyTo?: WaBusinessMessage;
  onClearReply?: () => void;
  send: (message: WaBizOutbound, file?: WaBizFileInput) => Promise<unknown>;
  sendTemplate: (input: { template: string; language?: string; components?: WaBizTemplateInput; queue?: boolean; reason?: string }) => Promise<WaBusinessSendResult>;
  /** Direct Send (the channel has it on): a utility message outside the window without a template. */
  sendDirect?: (input: { text: string; button?: { text: string; url: string } }) => Promise<WaBusinessSendResult>;
  /**
   * A new conversation: templates ask to confirm the recipient's consent (required for marketing,
   * optional otherwise) and, when confirmed, this records the opt-in before the send.
   */
  recordOptIn?: () => Promise<unknown>;
  /** After a template went out, or was queued for approval. */
  onTemplateSent?: (result: WaBusinessSendResult) => void;
}

/** The menu of message kinds: the «+» of the chat bar, or the kind's name in a builder. */
function KindMenu({ modes, windowOpen, active, onPick, children }: {
  modes: ModeInfo[]; windowOpen: boolean; active: ComposerMode; onPick: (m: ComposerMode) => void; children: React.ReactNode;
}) {
  const inWindow = modes.filter((m) => m.window);
  const always = modes.filter((m) => !m.window);
  const item = (m: ModeInfo) => {
    const disabled = m.window && !windowOpen;
    return (
      <DropdownMenuItem key={m.mode} disabled={disabled} onSelect={() => onPick(m.mode)} className={cn("items-start gap-2.5 py-2", active === m.mode && "bg-accent")} data-testid={`wabiz-kind-${m.mode}`}>
        <m.icon className="mt-0.5 h-4 w-4 shrink-0" />
        <span className="min-w-0">
          <span className="block text-xs font-medium">{m.label}</span>
          <span className="block text-micro text-muted-foreground">{disabled ? "Only within 24 hours of their last message" : m.hint}</span>
        </span>
      </DropdownMenuItem>
    );
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-72">
        {inWindow.map(item)}
        <DropdownMenuSeparator />
        {always.map(item)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function WaComposer({ windowOpen, optedOut, blocked, templates, replyTo, onClearReply, send, sendTemplate, sendDirect, recordOptIn, onTemplateSent }: WaComposerProps) {
  const [mode, setMode] = useState<ComposerMode>(windowOpen ? "text" : "template");
  const active = (!windowOpen && mode !== "template" && mode !== "direct") || (mode === "direct" && !sendDirect) ? "template" : mode;
  const modes = MODES.filter((m) => m.mode !== "direct" || !!sendDirect);
  if (blocked) return <p className="text-caption text-warning" data-testid="wabiz-composer-blocked">This contact is blocked: unblock it to write.</p>;
  const info = MODES.find((m) => m.mode === active)!;
  const quoting = replyTo && active !== "template" && active !== "direct";
  const quoted = quoting ? (replyTo.text ?? replyTo.media?.kind ?? replyTo.type).split("\n")[0] : undefined;
  const sendAndClear = async (m: WaBizOutbound, f?: WaBizFileInput) => { await send(m, f); onClearReply?.(); };
  return (
    <div className="space-y-2" data-testid="wabiz-composer">
      {!windowOpen && (
        <p className="flex items-center gap-1.5 text-caption text-muted-foreground" data-testid="wabiz-window-closed">
          <Clock className="h-3.5 w-3.5 shrink-0" /> More than 24 hours since their last message: only an approved template can start the chat again.
        </p>
      )}
      {quoted && (
        <div className="flex items-center gap-2 rounded-md border-l-4 border-wa-accent bg-muted/40 py-1 pl-2 pr-1 text-caption text-muted-foreground" data-testid="wabiz-replying-to">
          <span className="min-w-0 flex-1 truncate">Replying to: {quoted}</span>
          <Button size="icon" variant="ghost" className="h-6 w-6" aria-label="Do not quote" onClick={onClearReply}><X className="h-3 w-3" /></Button>
        </div>
      )}
      {active === "text" ? (
        <TextBar send={sendAndClear} replyTo={replyTo?.id} onAttach={() => setMode("media")}
          menu={(trigger) => <KindMenu modes={modes} windowOpen={windowOpen} active={active} onPick={setMode}>{trigger}</KindMenu>} />
      ) : (
        <div className="overflow-hidden rounded-lg border bg-card" data-testid="wabiz-builder">
          <div className="flex items-center gap-2 border-b bg-muted/30 px-2 py-1.5">
            <KindMenu modes={modes} windowOpen={windowOpen} active={active} onPick={setMode}>
              <Button type="button" variant="ghost" size="sm" className="h-7 gap-1.5 px-2 text-xs font-semibold" data-testid="wabiz-kind-switch">
                <info.icon className="h-3.5 w-3.5" /> {info.label} <ChevronDown className="h-3 w-3 text-muted-foreground" />
              </Button>
            </KindMenu>
            <span className="hidden min-w-0 truncate text-caption text-muted-foreground sm:inline">{info.hint}</span>
            {windowOpen && (
              <Button type="button" size="icon" variant="ghost" className="ml-auto h-7 w-7" aria-label="Back to a text message" onClick={() => setMode("text")} data-testid="wabiz-builder-close">
                <X className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
          <div className="max-h-[60vh] overflow-y-auto p-3">
            {active === "template"
              ? <TemplateComposer templates={templates} optedOut={!!optedOut} sendTemplate={sendTemplate} {...(recordOptIn ? { recordOptIn } : {})} {...(onTemplateSent ? { onTemplateSent } : {})} />
              : active === "direct" && sendDirect ? <DirectComposer optedOut={!!optedOut} sendDirect={sendDirect} />
                : <FreeFormComposer key={active} mode={active as Exclude<ComposerMode, "text" | "template" | "direct">} replyTo={replyTo?.id} {...(quoted ? { quoted } : {})}
                  send={sendAndClear} onDone={() => setMode("text")} />}
          </div>
        </div>
      )}
    </div>
  );
}

/** The form beside its live preview (stacked on narrow screens), the send bar under both. */
function Split({ form, preview, footer }: { form: React.ReactNode; preview: React.ReactNode; footer: React.ReactNode }) {
  return (
    <div className="space-y-3">
      <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]">
        <div className="min-w-0 space-y-3">{form}</div>
        <div className="min-w-0 md:sticky md:top-0 md:self-start">{preview}</div>
      </div>
      {footer}
    </div>
  );
}

function useSending() {
  const [busy, setBusy] = useState(false);
  /** `done` may depend on the result (a template queued for approval is not sent yet); none: no toast. */
  const run = async <T,>(fn: () => Promise<T>, done?: string | ((result: T) => string), after?: () => void) => {
    setBusy(true);
    try {
      const result = await fn();
      if (done) toast.success(typeof done === "function" ? done(result) : done);
      after?.();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

function SendBar({ problem, busy, onSend, label = "Send" }: { problem?: string; busy: boolean; onSend: () => void; label?: string }) {
  return (
    <div className="flex items-center gap-2 border-t pt-3">
      {problem && <p className="min-w-0 flex-1 text-caption text-muted-foreground" data-testid="wabiz-composer-problem">{problem}</p>}
      <Button size="sm" className="ml-auto h-8 gap-1.5 rounded-pill px-4 text-xs" disabled={busy || !!problem} onClick={onSend} data-testid="wabiz-composer-send">
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />} {label}
      </Button>
    </div>
  );
}

/** The everyday chat bar: write, Enter sends (Shift+Enter: a new line). */
function TextBar({ send, replyTo, onAttach, menu }: {
  send: (m: WaBizOutbound) => Promise<void>; replyTo?: string; onAttach: () => void; menu: (trigger: React.ReactElement) => React.ReactNode;
}) {
  const { busy, run } = useSending();
  const [text, setText] = useState("");
  const message: WaBizOutbound = { type: "text", text, ...(replyTo ? { replyTo } : {}) };
  const problem = text.trim() ? outboundProblem(message) : "empty";
  const submit = () => { if (!problem && !busy) void run(() => send(message), undefined, () => setText("")); };
  return (
    <div className="space-y-1" data-testid="wabiz-composer-text">
      <div className="flex items-end gap-1.5">
        {menu(
          <Button type="button" size="icon" variant="ghost" className="h-9 w-9 shrink-0 rounded-pill" aria-label="Other kinds of message" data-testid="wabiz-kind-menu">
            <Plus className="h-5 w-5" />
          </Button>,
        )}
        <div className="flex min-w-0 flex-1 items-end gap-1 rounded-xl border bg-background py-1 pl-3 pr-1 focus-within:border-ring">
          <Textarea rows={1} value={text} placeholder="Write a message" aria-label="Message"
            className="max-h-40 min-h-0 resize-none rounded-none border-0 bg-transparent px-0 py-1.5 text-small shadow-none focus-visible:ring-0 dark:bg-transparent"
            onChange={(e) => setText(e.target.value)} data-testid="wabiz-composer-body"
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); } }} />
          <Button type="button" size="icon" variant="ghost" className="h-8 w-8 shrink-0 rounded-pill text-muted-foreground" aria-label="Attach a photo, video or file" onClick={onAttach}>
            <Paperclip className="h-4 w-4" />
          </Button>
        </div>
        <Button type="button" size="icon" className="h-9 w-9 shrink-0 rounded-pill" aria-label="Send" disabled={busy || !!problem} onClick={submit} data-testid="wabiz-composer-send">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
        </Button>
      </div>
      <p className="flex items-center gap-2 pl-11 text-micro text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">Enter sends · Shift+Enter new line · *bold* _italic_ ~strike~</span>
        {text.length > WA_LIMIT.text * 0.9 && <Counter value={text} max={WA_LIMIT.text} />}
        {problem && problem !== "empty" && <span className="text-destructive" data-testid="wabiz-composer-problem">{problem}</span>}
      </p>
    </div>
  );
}

/** Direct Send: utility content only (Meta makes the template; marketing is refused and penalised). */
function DirectComposer({ optedOut, sendDirect }: { optedOut: boolean; sendDirect: NonNullable<WaComposerProps["sendDirect"]> }) {
  const [text, setText] = useState("");
  const [btnText, setBtnText] = useState("");
  const [btnUrl, setBtnUrl] = useState("");
  const { busy, run } = useSending();
  const withButton = !!(btnText.trim() || btnUrl.trim());
  const problem = optedOut ? "This contact opted out: no business-initiated messages"
    : !text.trim() ? "Write the message" : text.length > 1024 ? "At most 1,024 characters"
      : withButton && (!btnText.trim() || btnText.length > 20) ? "Button text: 1 to 20 characters"
        : withButton && !/^https:\/\/\S+$/.test(btnUrl.trim()) ? "Button link: an https address" : undefined;
  const preview: WaPreviewMessage = { body: text, ...(btnText.trim() ? { buttons: [{ label: btnText.trim(), kind: "link" as const }] } : {}) };
  return (
    <div data-testid="wabiz-direct-composer">
      <Split
        form={<>
          <p className="text-caption text-muted-foreground">An update, a reminder, a confirmation — never promotion. Meta makes the template and bills it as utility.</p>
          <Field label="Message" hint={<Counter value={text} max={1024} />}>
            <Textarea rows={4} className="text-small" value={text} onChange={(e) => setText(e.target.value)} data-testid="wabiz-direct-text" />
          </Field>
          <Field label="Link button (optional)">
            <div className="flex gap-1.5">
              <Input className="h-8 w-36 text-xs" placeholder="Button text" maxLength={20} value={btnText} onChange={(e) => setBtnText(e.target.value)} />
              <Input className="h-8 text-xs" placeholder="https://…" value={btnUrl} onChange={(e) => setBtnUrl(e.target.value)} />
            </div>
          </Field>
        </>}
        preview={<WaPreview message={preview} />}
        footer={<SendBar problem={problem} busy={busy} onSend={() => void run(async () => {
          const r = await sendDirect({ text: text.trim(), ...(withButton ? { button: { text: btnText.trim(), url: btnUrl.trim() } } : {}) });
          if (r.status === "pending_approval") toast.info("Waiting for approval");
        }, "Sent", () => { setText(""); setBtnText(""); setBtnUrl(""); })} />} />
    </div>
  );
}

type Row = { title: string; description: string; id: string };
type Section = { title: string; rows: Row[] };
const emptyRow = (): Row => ({ title: "", description: "", id: "" });

/** A file chosen here is shown in the preview from memory (an object URL, released afterwards). */
function useObjectUrl(file: File | null) {
  const url = useMemo(() => (file && typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : undefined), [file]);
  useEffect(() => () => { if (url) URL.revokeObjectURL?.(url); }, [url]);
  return url;
}

function FreeFormComposer({ mode, replyTo, quoted, send, onDone }: {
  mode: Exclude<ComposerMode, "text" | "template" | "direct">; replyTo?: string; quoted?: string;
  send: (m: WaBizOutbound, f?: WaBizFileInput) => Promise<void>; onDone: () => void;
}) {
  const { busy, run } = useSending();
  const [text, setText] = useState("");
  const [header, setHeader] = useState<string>();
  const [footer, setFooter] = useState<string>();
  const [buttons, setButtons] = useState<Array<{ title: string; id: string }>>([{ title: "", id: "" }]);
  const [showIds, setShowIds] = useState(false);
  const [listButton, setListButton] = useState("");
  const [sections, setSections] = useState<Section[]>([{ title: "", rows: [emptyRow()] }]);
  const [cta, setCta] = useState({ displayText: "", url: "" });
  const [where, setWhere] = useState("");
  const [place, setPlace] = useState({ name: "", address: "" });
  const [file, setFile] = useState<File | null>(null);
  const [kind, setKind] = useState<WaBizMediaKind>("image");
  const [link, setLink] = useState("");
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const fileUrl = useObjectUrl(file);
  const q = replyTo ? { replyTo } : {};
  const coords = parseCoordinates(where);
  const multiSection = sections.length > 1;

  const pickFile = (f: File | null) => { setFile(f); if (f) setKind(mediaKindFor(f.type)); };
  useEffect(() => { if (mode === "media" && !file && !link) fileInput.current?.click(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const buttonIds = uniqueIds(buttons, "b");
  const rowIds = uniqueIds(sections.flatMap((s) => s.rows), "row_");

  const message: WaBizOutbound | undefined = useMemo(() => {
    const h = header?.trim() ? { header: { type: "text" as const, text: header.trim() } } : {};
    const f = footer?.trim() ? { footer: footer.trim() } : {};
    let r = 0;
    switch (mode) {
      case "media": return {
        type: "media", kind, ...(file ? {} : link.trim() ? { link: link.trim() } : {}), ...(text.trim() && kind !== "audio" && kind !== "sticker" ? { caption: text.trim() } : {}),
        ...(kind === "document" && file ? { filename: file.name } : {}), ...q,
      } as WaBizOutbound;
      case "buttons": return { type: "buttons", body: text, ...h, ...f, buttons: buttons.map((b, i) => ({ id: buttonIds[i]!, title: b.title.trim() })), ...q };
      case "list": return {
        type: "list", body: text, ...(header?.trim() ? { header: header.trim() } : {}), ...f, button: listButton.trim(),
        sections: sections.map((s) => ({
          ...(s.title.trim() ? { title: s.title.trim() } : {}),
          rows: s.rows.map((row) => ({ id: rowIds[r++]!, title: row.title.trim(), ...(row.description.trim() ? { description: row.description.trim() } : {}) })),
        })), ...q,
      };
      case "cta": return { type: "cta_url", body: text, ...h, ...f, displayText: cta.displayText.trim(), url: cta.url.trim(), ...q };
      case "location_request": return { type: "location_request", body: text, ...q };
      case "request_contact_info": return { type: "request_contact_info", body: text, ...q };
      case "location": return {
        type: "location", latitude: coords?.latitude ?? Number.NaN, longitude: coords?.longitude ?? Number.NaN,
        ...(place.name.trim() ? { name: place.name.trim() } : {}), ...(place.address.trim() ? { address: place.address.trim() } : {}), ...q,
      };
      default: return undefined;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, text, header, footer, buttons, listButton, sections, cta, where, place, file, kind, link, replyTo]);

  const preview: WaPreviewMessage = useMemo(() => {
    const h = header?.trim() ? { header: { type: "text" as const, text: header.trim() } } : {};
    const f = footer?.trim() ? { footer: footer.trim() } : {};
    switch (mode) {
      case "media": return {
        header: { type: kind, ...(fileUrl ?? link.trim() ? { src: fileUrl ?? link.trim() } : {}), ...(file ? { name: file.name } : link.trim() ? { name: link.trim().split("/").pop() ?? "" } : {}) },
        ...(kind !== "audio" && kind !== "sticker" ? { body: text } : {}),
      };
      case "buttons": return { ...h, body: text, ...f, buttons: buttons.map((b, i) => ({ label: b.title.trim() || `Button ${i + 1}`, kind: "reply" as const })) };
      case "list": return {
        ...h, body: text, ...f, buttons: [{ label: listButton.trim() || "Options", kind: "list" as const }],
        list: { button: listButton.trim(), sections: sections.map((s) => ({ ...(s.title.trim() ? { title: s.title.trim() } : {}), rows: s.rows.map((row) => ({ title: row.title.trim(), ...(row.description.trim() ? { description: row.description.trim() } : {}) })) })) },
      };
      case "cta": return { ...h, body: text, ...f, buttons: [{ label: cta.displayText.trim() || "Open", kind: "link" as const }] };
      case "location_request": return { body: text, buttons: [{ label: "Send location", kind: "location" as const }] };
      case "request_contact_info": return { body: text, buttons: [{ label: "Share phone number", kind: "phone" as const }] };
      case "location": return {
        header: { type: "location", ...(place.name.trim() ? { name: place.name.trim() } : {}), ...(place.address.trim() ? { address: place.address.trim() } : {}), ...(coords ?? {}) },
      };
      default: return {};
    }
  }, [mode, text, header, footer, buttons, listButton, sections, cta, place, coords, file, fileUrl, kind, link]);

  const fileProblem = mode === "media" && file ? mediaProblem(kind, file.type, file.size) : undefined;
  // a chosen file is uploaded by the server first: check the rest as if it had its media id
  const checked = message && mode === "media" && file ? ({ ...message, mediaId: "upload" } as WaBizOutbound) : message;
  const problem = mode === "location" && !coords ? (where.trim() ? "Those coordinates are not valid" : "Paste the place's coordinates or a Google Maps link")
    : mode === "media" && !file && !link.trim() ? "Choose a file or paste a link"
      : fileProblem ?? (checked ? outboundProblem(checked) : undefined);

  const submit = () => run(async () => {
    if (!message) return;
    const f = mode === "media" && file ? { data: await fileToBase64(file), mimeType: file.type || "application/octet-stream", filename: file.name } : undefined;
    await send(message, f);
  }, "Sent", onDone);

  const bodyMax = mode === "list" ? WA_LIMIT.bodyList : WA_LIMIT.bodyInteractive;
  const withHeader = mode === "buttons" || mode === "list" || mode === "cta";
  const bodyLabel = mode === "media" ? "Caption (optional)" : mode === "location_request" ? "Why you ask (shown above the button)"
    : mode === "request_contact_info" ? "Why you ask (shown above the button)" : "Message";
  const setRow = (si: number, ri: number, patch: Partial<Row>) =>
    setSections((ss) => ss.map((x, j) => (j === si ? { ...x, rows: x.rows.map((y, k) => (k === ri ? { ...y, ...patch } : y)) } : x)));
  const rowCount = sections.reduce((n, s) => n + s.rows.length, 0);

  const form = (
    <>
      {mode === "media" && (
        <div className={cn("rounded-lg border border-dashed p-3 transition-colors", dragging && "border-primary bg-primary/5")}
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
          onDrop={(e) => { e.preventDefault(); setDragging(false); pickFile(e.dataTransfer.files?.[0] ?? null); }}>
          <input ref={fileInput} type="file" className="hidden" data-testid="wabiz-composer-file" onChange={(e) => pickFile(e.target.files?.[0] ?? null)} />
          {file ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-caption"><span className="font-medium">{file.name}</span> · {formatBytes(file.size)}</span>
              <Select value={kind} onValueChange={(v) => setKind(v as WaBizMediaKind)}>
                <SelectTrigger className="h-7 w-28 text-xs" aria-label="Send as"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {(["image", "video", "audio", "document", "sticker"] as const).map((k) => <SelectItem key={k} value={k} className="text-xs capitalize">{k}</SelectItem>)}
                </SelectContent>
              </Select>
              <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Remove the file" onClick={() => setFile(null)}><X className="h-3.5 w-3.5" /></Button>
            </div>
          ) : (
            <div className="space-y-2 text-center">
              <Button size="sm" variant="outline" className="h-8 gap-1.5 text-xs" onClick={() => fileInput.current?.click()}><Upload className="h-3.5 w-3.5" /> Choose a file</Button>
              <p className="text-micro text-muted-foreground">or drop it here · photos up to 5 MB, videos 16 MB, documents 20 MB</p>
              <Input className="h-8 text-xs" placeholder="…or paste a public https link" value={link} onChange={(e) => setLink(e.target.value)} />
            </div>
          )}
        </div>
      )}
      {withHeader && header !== undefined && (
        <Field label="Title" hint={<span className="flex items-center gap-1"><Counter value={header} max={WA_LIMIT.header} /><RemoveButton label="Remove the title" onClick={() => setHeader(undefined)} /></span>}>
          <Input className="h-8 text-xs" autoFocus value={header} placeholder="A short bold title" onChange={(e) => setHeader(e.target.value)} data-testid="wabiz-composer-header" />
        </Field>
      )}
      {mode !== "location" && !(mode === "media" && (kind === "audio" || kind === "sticker")) && (
        <Field label={bodyLabel} hint={<Counter value={text} max={mode === "media" ? WA_LIMIT.caption : bodyMax} />}>
          <Textarea rows={3} className="text-small" value={text} onChange={(e) => setText(e.target.value)} data-testid="wabiz-composer-body"
            placeholder={mode === "location_request" ? "e.g. Where should we deliver?" : mode === "request_contact_info" ? "e.g. Can you share a number to call you back?" : "Write the message"} />
        </Field>
      )}
      {withHeader && footer !== undefined && (
        <Field label="Footer" hint={<span className="flex items-center gap-1"><Counter value={footer} max={WA_LIMIT.footer} /><RemoveButton label="Remove the footer" onClick={() => setFooter(undefined)} /></span>}>
          <Input className="h-8 text-xs" autoFocus value={footer} placeholder="Small grey text under the message" onChange={(e) => setFooter(e.target.value)} data-testid="wabiz-composer-footer" />
        </Field>
      )}
      {withHeader && (header === undefined || footer === undefined) && (
        <div className="flex flex-wrap gap-1.5">
          {header === undefined && <AddChip onClick={() => setHeader("")} testId="wabiz-add-header">Title</AddChip>}
          {footer === undefined && <AddChip onClick={() => setFooter("")} testId="wabiz-add-footer">Footer</AddChip>}
        </div>
      )}
      {mode === "buttons" && (
        <Field label="Buttons" hint={<span className="text-micro font-normal text-muted-foreground">{buttons.length} of {WA_LIMIT.buttons}</span>}>
          <div className="space-y-1.5">
            {buttons.map((b, i) => (
              <div key={i} className="flex items-center gap-1.5">
                <Input className="h-8 flex-1 text-xs" placeholder={i === 0 ? "e.g. Yes, book it" : i === 1 ? "e.g. Another day" : `Button ${i + 1}`} value={b.title} maxLength={WA_LIMIT.buttonTitle + 10}
                  data-testid={`wabiz-button-title-${i}`} onChange={(e) => setButtons((bs) => bs.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)))} />
                {showIds && <Input className="h-8 w-28 font-mono text-xs" placeholder={buttonIds[i]} value={b.id} aria-label={`Reply ID of button ${i + 1}`}
                  onChange={(e) => setButtons((bs) => bs.map((x, j) => (j === i ? { ...x, id: e.target.value } : x)))} />}
                <RemoveButton label={`Remove button ${i + 1}`} disabled={buttons.length === 1} onClick={() => setButtons((bs) => bs.filter((_, j) => j !== i))} />
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-1.5">
              <AddChip disabled={buttons.length >= WA_LIMIT.buttons} onClick={() => setButtons((bs) => [...bs, { title: "", id: "" }])} testId="wabiz-add-button">Button</AddChip>
              <IdsToggle on={showIds} onToggle={() => setShowIds((s) => !s)} />
            </div>
          </div>
        </Field>
      )}
      {mode === "list" && (
        <>
          <Field label="Menu button" hint={<Counter value={listButton} max={WA_LIMIT.listButton} />}>
            <Input className="h-8 text-xs" value={listButton} placeholder="e.g. See the options" onChange={(e) => setListButton(e.target.value)} data-testid="wabiz-list-button" />
          </Field>
          <Field label="Options" hint={<span className="text-micro font-normal text-muted-foreground">{rowCount} of {WA_LIMIT.rows}</span>}>
            <div className="space-y-2">
              {sections.map((s, si) => (
                <div key={si} className={cn("space-y-1.5", multiSection && "rounded-md border border-border/60 p-2")}>
                  {multiSection && (
                    <div className="flex items-center gap-1.5">
                      <Input className="h-7 flex-1 text-xs font-medium" placeholder={`Group ${si + 1} name`} value={s.title}
                        onChange={(e) => setSections((ss) => ss.map((x, j) => (j === si ? { ...x, title: e.target.value } : x)))} />
                      <RemoveButton label={`Remove group ${si + 1}`} onClick={() => setSections((ss) => ss.filter((_, j) => j !== si))} />
                    </div>
                  )}
                  {s.rows.map((row, ri) => {
                    const flat = sections.slice(0, si).reduce((n, x) => n + x.rows.length, 0) + ri;
                    return (
                      <div key={ri} className="flex items-center gap-1.5">
                        <Input className="h-8 flex-1 text-xs" placeholder={`Option ${flat + 1}`} value={row.title} data-testid={`wabiz-row-title-${si}-${ri}`} onChange={(e) => setRow(si, ri, { title: e.target.value })} />
                        <Input className="h-8 flex-1 text-xs" placeholder="Description (optional)" value={row.description} onChange={(e) => setRow(si, ri, { description: e.target.value })} />
                        {showIds && <Input className="h-8 w-24 font-mono text-xs" placeholder={rowIds[flat]} value={row.id} aria-label={`Reply ID of option ${flat + 1}`} onChange={(e) => setRow(si, ri, { id: e.target.value })} />}
                        <RemoveButton label="Remove the option" disabled={s.rows.length === 1}
                          onClick={() => setSections((ss) => ss.map((x, j) => (j === si ? { ...x, rows: x.rows.filter((_, k) => k !== ri) } : x)))} />
                      </div>
                    );
                  })}
                  {multiSection && (
                    <AddChip disabled={rowCount >= WA_LIMIT.rows} onClick={() => setSections((ss) => ss.map((x, j) => (j === si ? { ...x, rows: [...x.rows, emptyRow()] } : x)))}>Option</AddChip>
                  )}
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-1.5">
                {!multiSection && <AddChip disabled={rowCount >= WA_LIMIT.rows} onClick={() => setSections((ss) => [{ ...ss[0]!, rows: [...ss[0]!.rows, emptyRow()] }])} testId="wabiz-add-row">Option</AddChip>}
                <AddChip disabled={sections.length >= WA_LIMIT.sections || rowCount >= WA_LIMIT.rows} onClick={() => setSections((ss) => [...ss, { title: "", rows: [emptyRow()] }])}>Group</AddChip>
                <IdsToggle on={showIds} onToggle={() => setShowIds((x) => !x)} />
              </div>
            </div>
          </Field>
        </>
      )}
      {mode === "cta" && (
        <div className="grid gap-2 sm:grid-cols-2">
          <Field label="Button text" hint={<Counter value={cta.displayText} max={WA_LIMIT.ctaText} />}><Input className="h-8 text-xs" placeholder="e.g. See the menu" value={cta.displayText} onChange={(e) => setCta((c) => ({ ...c, displayText: e.target.value }))} data-testid="wabiz-cta-label" /></Field>
          <Field label="Opens"><Input className="h-8 font-mono text-xs" value={cta.url} placeholder="https://" onChange={(e) => setCta((c) => ({ ...c, url: e.target.value }))} data-testid="wabiz-cta-url" /></Field>
        </div>
      )}
      {mode === "location" && (
        <>
          <Field label="Where" hint={coords ? <span className="text-micro font-normal text-success">{coords.latitude.toFixed(5)}, {coords.longitude.toFixed(5)}</span> : undefined}>
            <Input className="h-8 text-xs" autoFocus value={where} placeholder="Paste a Google Maps link or “41.9028, 12.4964”" onChange={(e) => setWhere(e.target.value)} data-testid="wabiz-location-where" />
          </Field>
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="Name (optional)"><Input className="h-8 text-xs" placeholder="e.g. Our shop" value={place.name} onChange={(e) => setPlace((l) => ({ ...l, name: e.target.value }))} /></Field>
            <Field label="Address (optional)"><Input className="h-8 text-xs" placeholder="Street, city" value={place.address} onChange={(e) => setPlace((l) => ({ ...l, address: e.target.value }))} /></Field>
          </div>
        </>
      )}
    </>
  );

  return (
    <div data-testid={`wabiz-composer-${mode}`}>
      <Split form={form} preview={<WaPreview message={preview} {...(quoted ? { quoted } : {})} />}
        footer={<SendBar problem={problem} busy={busy} onSend={() => void submit()} />} />
    </div>
  );
}

function IdsToggle({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="ml-auto text-micro text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" onClick={onToggle}
      title="What comes back to the agent or the automations when the contact taps: made from the titles unless you set them">
      {on ? "Hide reply IDs" : "Reply IDs"}
    </button>
  );
}

/** The values a template needs, from its synced definition (Meta's sample values as hints). */
export function TemplateValuesForm({ needs, input, onChange, examples = {} }: {
  needs: TemplateNeeds; input: WaBizTemplateInput; onChange: (next: WaBizTemplateInput) => void; examples?: Record<string, string>;
}) {
  const setBody = (name: string, i: number, v: string) => {
    if (needs.named) onChange({ ...input, body: { ...(input.body && !Array.isArray(input.body) ? input.body : {}), [name]: v } });
    else { const b = [...(Array.isArray(input.body) ? input.body : needs.body.map(() => ""))]; b[i] = v; onChange({ ...input, body: b }); }
  };
  const bodyValue = (name: string, i: number) => (Array.isArray(input.body) ? input.body[i] : input.body?.[name]) ?? "";
  const setButton = (index: number, patch: Record<string, string>) => {
    const others = (input.buttons ?? []).filter((b) => b.index !== index);
    const cur = (input.buttons ?? []).find((b) => b.index === index) ?? { index };
    onChange({ ...input, buttons: [...others, { ...cur, ...patch }].sort((a, b) => a.index - b.index) });
  };
  const button = (index: number) => (input.buttons ?? []).find((b) => b.index === index);
  const header = input.header;
  const media = needs.header && ["IMAGE", "VIDEO", "DOCUMENT"].includes(needs.header.format) ? needs.header.format.toLowerCase() as "image" | "video" | "document" : undefined;
  const otpButton = needs.buttons.some((b) => b.needs === "otp");
  const [byId, setById] = useState(false);
  return (
    <div className="space-y-3" data-testid="wabiz-template-values">
      {needs.header?.format === "TEXT" && needs.header.variable && (
        <Field label="Title"><Input className="h-8 text-xs" value={header?.type === "text" ? header.text : ""} data-testid="wabiz-tpl-header-text" onChange={(e) => onChange({ ...input, header: { type: "text", text: e.target.value } })} /></Field>
      )}
      {media && (
        <Field label={media === "image" ? "Image on top" : media === "video" ? "Video on top" : "Document on top"}
          hint={<button type="button" className="text-micro font-normal text-muted-foreground underline-offset-2 hover:underline" onClick={() => setById((x) => !x)}>{byId ? "Use a link" : "Use a Meta media id"}</button>}>
          {byId
            ? <Input className="h-8 font-mono text-xs" placeholder="Meta media id" value={header && header.type === media ? header.mediaId ?? "" : ""}
              onChange={(e) => onChange({ ...input, header: { type: media, ...(e.target.value ? { mediaId: e.target.value } : {}) } })} />
            : <Input className="h-8 font-mono text-xs" placeholder="https://… (a public link)" data-testid="wabiz-tpl-header-link" value={header && header.type === media ? header.link ?? "" : ""}
              onChange={(e) => onChange({ ...input, header: { type: media, ...(e.target.value ? { link: e.target.value } : {}) } })} />}
        </Field>
      )}
      {needs.header?.format === "LOCATION" && (
        <div className="grid grid-cols-2 gap-2">
          {(["latitude", "longitude"] as const).map((k) => (
            <Field key={k} label={k === "latitude" ? "Latitude" : "Longitude"}>
              <Input className="h-8 text-xs" inputMode="decimal" value={header?.type === "location" && Number.isFinite(header[k]) ? String(header[k]) : ""}
                onChange={(e) => { const prev = header?.type === "location" ? header : { type: "location" as const, latitude: Number.NaN, longitude: Number.NaN }; onChange({ ...input, header: { ...prev, [k]: e.target.value === "" ? Number.NaN : Number(e.target.value) } }); }} />
            </Field>
          ))}
          {(["name", "address"] as const).map((k) => (
            <Field key={k} label={k === "name" ? "Place name (optional)" : "Address (optional)"}>
              <Input className="h-8 text-xs" value={header?.type === "location" ? header[k] ?? "" : ""}
                onChange={(e) => { const prev = header?.type === "location" ? header : { type: "location" as const, latitude: Number.NaN, longitude: Number.NaN }; onChange({ ...input, header: { ...prev, [k]: e.target.value } }); }} />
            </Field>
          ))}
        </div>
      )}
      {needs.authentication && (
        <Field label="One-time code"><Input className="h-8 font-mono text-xs" maxLength={15} value={input.otp ?? ""} data-testid="wabiz-tpl-otp" onChange={(e) => onChange({ ...input, otp: e.target.value })} /></Field>
      )}
      {needs.body.length > 0 && !(needs.authentication && input.otp && input.body === undefined) && (
        <Field label="Fill in the text">
          <div className="grid gap-2">
            {needs.body.map((n, i) => (
              <label key={n} className="flex items-center gap-1.5">
                <span className="shrink-0 rounded-sm bg-wa-accent/15 px-1 font-mono text-micro text-wa-accent">{`{{${n}}}`}</span>
                <Input className="h-8 text-xs" value={bodyValue(n, i)} placeholder={examples[n] ? `e.g. ${examples[n]}` : ""} data-testid={`wabiz-tpl-body-${n}`} onChange={(e) => setBody(n, i, e.target.value)} />
              </label>
            ))}
          </div>
        </Field>
      )}
      {needs.limitedTimeOffer && (
        <Field label="Offer ends (optional)"><Input type="datetime-local" className="h-8 text-xs" value={input.offerExpiresAt ? input.offerExpiresAt.slice(0, 16) : ""}
          onChange={(e) => onChange({ ...input, ...(e.target.value ? { offerExpiresAt: new Date(e.target.value).toISOString() } : { offerExpiresAt: undefined }) })} /></Field>
      )}
      {needs.buttons.filter((b) => b.needs || b.optional === "payload" || b.optional === "flow").map((b) => (
        <Field key={b.index} label={`Button “${b.text ?? b.index + 1}”${b.needs ? "" : " (optional)"}`}>
          {b.needs === "coupon_code"
            ? <Input className="h-8 font-mono text-xs" maxLength={15} placeholder="Coupon code" value={button(b.index)?.couponCode ?? ""} onChange={(e) => setButton(b.index, { couponCode: e.target.value })} />
            : b.needs === "text"
              ? <div className="flex items-center gap-1 rounded-control border px-2">
                <span className="shrink-0 font-mono text-micro text-muted-foreground">{(b.url ?? "").replace(/\{\{.*\}\}.*$/, "")}</span>
                <Input className="h-8 border-0 px-0 font-mono text-xs shadow-none focus-visible:ring-0" placeholder="the end of the link" data-testid={`wabiz-tpl-button-${b.index}`} value={button(b.index)?.text ?? ""} onChange={(e) => setButton(b.index, { text: e.target.value })} />
              </div>
              : b.needs === "otp"
                ? <p className="text-caption text-muted-foreground">{otpButton ? "Uses the one-time code above" : ""}</p>
                : b.optional === "flow"
                  ? <Input className="h-8 font-mono text-xs" placeholder="Flow token" value={button(b.index)?.flowToken ?? ""} onChange={(e) => setButton(b.index, { flowToken: e.target.value })} />
                  : <Input className="h-8 font-mono text-xs" placeholder="What comes back when tapped" value={button(b.index)?.payload ?? ""} onChange={(e) => setButton(b.index, { payload: e.target.value })} />}
        </Field>
      ))}
      {needs.cards?.map((card, ci) => {
        const c = input.carousel?.[ci] ?? {};
        const setCard = (patch: Record<string, unknown>) => {
          const cards = needs.cards!.map((_, j) => input.carousel?.[j] ?? {});
          cards[ci] = { ...c, ...patch };
          onChange({ ...input, carousel: cards });
        };
        const cardBody = (n: string, i: number) => (Array.isArray(c.body) ? c.body[i] : c.body?.[n]) ?? "";
        return (
          <div key={ci} className="space-y-1.5 rounded-md border border-border/60 p-2" data-testid={`wabiz-tpl-card-${ci}`}>
            <p className="text-micro font-medium uppercase tracking-label text-muted-foreground">Card {ci + 1}</p>
            {card.header && (
              <Input className="h-8 font-mono text-xs" placeholder={`${card.header.toLowerCase()} https link`} value={c.header?.link ?? ""}
                onChange={(e) => setCard({ header: { type: card.header!.toLowerCase() === "video" ? "video" : "image", link: e.target.value } })} />
            )}
            {card.body.map((n, i) => (
              <Input key={n} className="h-8 text-xs" placeholder={`{{${n}}}`} value={cardBody(n, i)}
                onChange={(e) => {
                  if (needs.named) setCard({ body: { ...(c.body && !Array.isArray(c.body) ? c.body : {}), [n]: e.target.value } });
                  else { const b = [...(Array.isArray(c.body) ? c.body : card.body.map(() => ""))]; b[i] = e.target.value; setCard({ body: b }); }
                }} />
            ))}
            {card.buttons.filter((b) => b.needs === "text" || b.optional === "payload").map((b) => (
              <Input key={b.index} className="h-8 font-mono text-xs" placeholder={`Button ${b.index + 1} ${b.needs === "text" ? "end of the link" : "payload (optional)"}`}
                value={(b.needs === "text" ? c.buttons?.find((x) => x.index === b.index)?.text : c.buttons?.find((x) => x.index === b.index)?.payload) ?? ""}
                onChange={(e) => setCard({ buttons: [...(c.buttons ?? []).filter((x) => x.index !== b.index), { index: b.index, [b.needs === "text" ? "text" : "payload"]: e.target.value }] })} />
            ))}
          </div>
        );
      })}
    </div>
  );
}

const TEMPLATE_BUTTON_KIND: Record<string, WaPreviewButtonKind> = {
  URL: "link", PHONE_NUMBER: "phone", COPY_CODE: "copy", OTP: "copy", QUICK_REPLY: "reply", FLOW: "flow",
};

/** A template as the contact will see it: values filled, missing ones highlighted, Meta's sample image until a link is given. */
function templatePreview(t: WaBusinessTemplate, needs: TemplateNeeds, input: WaBizTemplateInput): WaPreviewMessage {
  const body = needs.authentication && input.otp && input.body === undefined ? needs.body.map(() => input.otp!) : input.body;
  const fmt = needs.header?.format;
  const given = input.header;
  const header: WaPreviewMessage["header"] = fmt === "TEXT" && needs.header?.text
    ? { type: "text", text: fillVars(needs.header.text, templateVars(needs.header.text), given?.type === "text" ? [given.text] : undefined) }
    : fmt === "IMAGE" || fmt === "VIDEO" || fmt === "DOCUMENT"
      ? (() => {
        const type = fmt.toLowerCase() as "image" | "video" | "document";
        const src = given && given.type === type && given.link ? given.link : templateHeaderSample(t.components);
        return { type, ...(src ? { src } : {}) };
      })()
      : fmt === "LOCATION"
        ? { type: "location", ...(given?.type === "location" ? { ...(given.name ? { name: given.name } : {}), ...(given.address ? { address: given.address } : {}), latitude: given.latitude, longitude: given.longitude } : {}) }
        : undefined;
  return {
    ...(header ? { header } : {}),
    body: fillVars(needs.bodyText, needs.body, body),
    ...(needs.footer ? { footer: needs.footer } : {}),
    buttons: needs.buttons.map((b) => ({ label: b.text ?? b.type.toLowerCase().replace(/_/g, " "), kind: TEMPLATE_BUTTON_KIND[b.type] ?? "other" })),
    ...(needs.cards?.length ? { note: `Followed by ${needs.cards.length} carousel cards` } : {}),
  };
}

function TemplateComposer({ templates, optedOut, sendTemplate, recordOptIn, onTemplateSent }: {
  templates: WaBusinessTemplate[]; optedOut: boolean; sendTemplate: WaComposerProps["sendTemplate"];
  recordOptIn?: WaComposerProps["recordOptIn"]; onTemplateSent?: WaComposerProps["onTemplateSent"];
}) {
  const { busy, run } = useSending();
  const approved = templates.filter((t) => t.status.toUpperCase() === "APPROVED");
  const [key, setKey] = useState(approved.length === 1 ? `${approved[0]!.name}|${approved[0]!.language}` : "");
  const [input, setInput] = useState<WaBizTemplateInput>({});
  const [consent, setConsent] = useState(false);
  const t = approved.find((x) => `${x.name}|${x.language}` === key);
  const needs = t ? templateNeeds(t) : undefined;
  const missing = needs ? templateInputProblems(needs, input) : [];
  const marketing = t?.category.toUpperCase() === "MARKETING";
  const examples = t ? templateExamples(t.components) : {};
  const problem = !t ? "Choose a template"
    : missing.length ? `Still needed: ${missing.join(", ")}`
      : recordOptIn && marketing && !consent ? "A marketing template needs the recipient's consent: confirm it" : undefined;
  if (optedOut) return <p className="text-caption text-warning">The contact opted out: no template can be sent until they opt in again.</p>;
  if (!approved.length) return <p className="text-caption text-muted-foreground">No approved templates: create one in Templates and wait for Meta's review, then sync.</p>;
  const picker = (
    <Field label="Template">
      <Select value={key} onValueChange={(v) => { setKey(v); setInput({}); }}>
        <SelectTrigger className="h-8 w-full text-xs" aria-label="Template" data-testid="wabiz-tpl-select"><SelectValue placeholder="Choose an approved template" /></SelectTrigger>
        <SelectContent>
          {approved.map((x) => (
            <SelectItem key={`${x.name}|${x.language}`} value={`${x.name}|${x.language}`} className="text-xs">
              {x.name} <span className="text-muted-foreground">· {x.language} · {x.category.toLowerCase()}</span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
  return (
    <div data-testid="wabiz-composer-template">
      <Split
        form={<>
          {picker}
          {t && needs && (needs.body.length || needs.header?.variable || (needs.header && needs.header.format !== "TEXT") || needs.authentication || needs.cards || needs.buttons.some((b) => b.needs || b.optional === "payload" || b.optional === "flow")
            ? <TemplateValuesForm needs={needs} input={input} onChange={setInput} examples={examples} />
            : t && <p className="text-caption text-muted-foreground">This template has nothing to fill in.</p>)}
          {t && recordOptIn && (
            <label className="flex items-start gap-2 rounded-md border border-border/60 px-3 py-2 text-caption" data-testid="wabiz-tpl-consent">
              <Checkbox className="mt-0.5" checked={consent} onCheckedChange={(v) => setConsent(v === true)} aria-label="The recipient agreed to receive messages" data-testid="wabiz-tpl-consent-check" />
              <span className="min-w-0">
                The recipient agreed to receive WhatsApp messages from us (opt-in).{" "}
                <span className="text-muted-foreground">
                  {marketing ? "Required for a marketing template: it is recorded with the contact before sending." : "Optional for this template: if ticked, it is recorded with the contact."}
                </span>
              </span>
            </label>
          )}
        </>}
        preview={t && needs ? <div data-testid="wabiz-tpl-preview"><WaPreview message={templatePreview(t, needs, input)} /></div> : <WaPreview message={{}} />}
        footer={<SendBar problem={problem} busy={busy} label="Send template"
          onSend={() => void run(async () => {
            if (!t) return undefined;
            if (recordOptIn && consent) await recordOptIn();
            const r = await sendTemplate({ template: t.name, language: t.language, components: cleanTemplateInput(input) });
            onTemplateSent?.(r);
            return r;
          }, (r) => (r?.status === "pending_approval" ? "Queued: it goes out when an operator approves it (Approvals)" : "Template sent"), () => setInput({}))} />} />
    </div>
  );
}
