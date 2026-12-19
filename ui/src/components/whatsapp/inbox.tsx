/**
 * The WhatsApp page's Conversations tab: everyone who wrote to the number (latest activity first,
 * with the last message, who wrote it and when), the open conversation with its composer, and the
 * contact's details and actions. Wide screens show the three side by side; narrow ones drill in.
 * «New conversation» writes first to a number that is not in the inbox (a template); a deep link to
 * such a number (?chat=<digits>) opens it there too.
 * Live: contacts and conversations refresh on the channel's webhook and message-status events.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Ban, Image as ImageIcon, Info, MessageSquarePlus, Mic, PanelRightClose, PanelRightOpen, Paperclip, Search, Users } from "lucide-react";
import { useWaContacts, type WaBusinessContact, type WaBusinessLastMessage } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { WaContactActions, WaContactBadges, WaContactComposer, WaContactTranscript, WaHandoverSummary } from "@/components/config/whatsapp-business/contact-parts";
import { useWaContactModel, type WaContactActionsFns, type WaContactModel } from "@/hooks/use-wa-contact";
import { activityAt, contactLabel, initialsOf, inboxFilter, INBOX_FILTERS, shortTime, waitingForReply, type InboxFilter } from "@/lib/whatsapp-inbox";
import { WaNewConversation } from "./new-conversation";
import { cn } from "@/lib/utils";

function LastLine({ last, contact }: { last?: WaBusinessLastMessage; contact: WaBusinessContact }) {
  if (!last) return <span className="text-muted-foreground">{contact.lastInboundAt ? "Wrote to the number" : "No messages kept"}</span>;
  const who = last.direction === "in" ? "" : last.sentBy === "operator" ? "You: " : `${last.sentBy ?? "Sent"}: `;
  const Icon = last.mediaKind === "voice" || last.mediaKind === "audio" ? Mic : last.mediaKind === "image" || last.mediaKind === "sticker" ? ImageIcon : last.mediaKind ? Paperclip : null;
  const text = last.preview ?? (last.mediaKind ? last.mediaKind : last.type === "template" ? "Template" : last.type);
  return (
    <span className="flex min-w-0 items-center gap-1">
      {who && <span className="shrink-0 text-muted-foreground">{who}</span>}
      {Icon && <Icon className="h-3 w-3 shrink-0 text-muted-foreground" />}
      <span className="truncate">{text}</span>
    </span>
  );
}

function ContactRow({ c, active, onOpen }: { c: WaBusinessContact; active: boolean; onOpen: () => void }) {
  const waiting = waitingForReply(c);
  return (
    <button type="button" onClick={onOpen} data-testid={`wa-inbox-row-${c.waId}`} aria-current={active ? "true" : undefined}
      className={cn("flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active && "bg-muted")}>
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-pill bg-wa-accent/15 text-caption font-semibold text-wa-accent">
        {c.group ? <Users className="h-4 w-4" /> : initialsOf(c)}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className={cn("truncate text-sm", waiting ? "font-semibold" : "font-medium")}>{contactLabel(c)}</span>
          <span className={cn("ml-auto shrink-0 text-micro tabular-nums", waiting ? "font-medium text-wa-accent" : "text-muted-foreground")}>{shortTime(activityAt(c))}</span>
        </span>
        <span className={cn("mt-0.5 flex items-center gap-1.5 text-caption", waiting ? "text-foreground" : "text-muted-foreground")}>
          <LastLine last={c.lastMessage} contact={c} />
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {c.blocked && <Ban className="h-3 w-3 text-destructive" aria-label="Blocked" />}
            {c.optOut && <Badge variant="outline" className="h-4 px-1 text-micro font-normal text-warning">opt-out</Badge>}
            {waiting && <span className="flex h-4 min-w-4 items-center justify-center rounded-pill bg-wa-accent px-1 text-micro font-semibold text-wa-bubble-in" title="They wrote last: nobody answered yet" aria-label="Waiting for a reply">1</span>}
            {c.window?.open && !waiting && <span className="h-2 w-2 rounded-pill bg-wa-accent" title="24-hour window open: free-form replies allowed" aria-label="Window open" />}
          </span>
        </span>
      </span>
    </button>
  );
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[7.5rem_1fr] gap-2 py-1.5 text-caption">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

const when = (iso?: string) => (iso ? new Date(iso).toLocaleString() : "—");

/** Who the person is, where the conversation stands, and what you can do. */
function ContactDetails({ m, answeredBy, onErased }: { m: WaContactModel; answeredBy: string; onErased: () => void }) {
  const { c, win, optedOut } = m;
  return (
    <div className="space-y-4" data-testid="wa-inbox-details">
      <dl className="divide-y divide-border/50">
        <DetailRow label="Name">{c.name ?? c.group?.subject ?? "—"}</DetailRow>
        <DetailRow label="WhatsApp id"><span className="font-mono">{c.waId}</span></DetailRow>
        {c.phone && c.phone !== c.waId && <DetailRow label="Phone"><span className="font-mono">{c.phone}</span></DetailRow>}
        {c.username && <DetailRow label="Username"><span className="font-mono">@{c.username}</span></DetailRow>}
        <DetailRow label="Answered by">{c.thread?.owner === "other" ? `${c.thread.role?.replace(/_/g, " ") ?? "another app"} (the agent is quiet)` : answeredBy}</DetailRow>
        <DetailRow label="24-hour window">{win.open ? `Open until ${when(win.closesAt)}` : "Closed: only templates can be sent"}</DetailRow>
        <DetailRow label="Last wrote">{when(c.lastInboundAt)}</DetailRow>
        <DetailRow label="First contact">{when(c.createdAt)}</DetailRow>
        <DetailRow label="Opt-in">{c.optIn ? `${when(c.optIn.at)} · ${c.optIn.source}` : "Not recorded"}</DetailRow>
        <DetailRow label="Opt-out">{optedOut && c.optOut ? `${when(c.optOut.at)} · "${c.optOut.keyword}"` : "No"}</DetailRow>
        {c.marketing && <DetailRow label="Marketing">{c.marketing.value === "stop" ? "Stopped in WhatsApp" : "Resumed in WhatsApp"} · {when(c.marketing.at)}</DetailRow>}
        {c.blocked && <DetailRow label="Blocked">{when(c.blocked.at)} · by {c.blocked.by}</DetailRow>}
        {c.callPermission && <DetailRow label="Calls">{c.callPermission.response === "accept" ? "Allowed" : "Declined"}{c.callPermission.permanent ? " (permanent)" : c.callPermission.expiresAt ? ` until ${when(c.callPermission.expiresAt)}` : ""}</DetailRow>}
      </dl>
      <WaHandoverSummary m={m} />
      <div className="space-y-1.5">
        <p className="text-micro font-medium uppercase tracking-wide text-muted-foreground">Actions</p>
        <WaContactActions m={m} onErased={onErased} />
      </div>
    </div>
  );
}

/** Wide screens: the contact's details beside the conversation, open unless the person closed them (kept per browser). */
const DETAILS_PANEL_KEY = "polpo.whatsapp.detailsPanel";
function useDetailsPanel(): [boolean, () => void] {
  const [open, setOpen] = useState(() => { try { return localStorage.getItem(DETAILS_PANEL_KEY) !== "closed"; } catch { return true; } });
  const toggle = () => setOpen((o) => {
    try { localStorage.setItem(DETAILS_PANEL_KEY, o ? "closed" : "open"); } catch { /* private mode: not kept */ }
    return !o;
  });
  return [open, toggle];
}

const nearBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 80;

/** The open conversation: header, transcript (kept scrolled to the latest), composer; details beside it. */
function Conversation({ channel, contact, answeredBy, directSend, fns, onBack, onErased }: {
  channel: string; contact: WaBusinessContact; answeredBy: string; directSend: boolean; fns: WaContactActionsFns; onBack: () => void; onErased: () => void;
}) {
  const m = useWaContactModel(channel, contact, fns);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [panelOpen, togglePanel] = useDetailsPanel();
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // stay on the latest message while it grows (pictures load after the first paint), unless the
  // person scrolled up to read
  const pinned = useRef(true);
  const count = m.conversation?.messages.length ?? 0;
  useEffect(() => {
    const el = scroller.current;
    pinned.current = true;
    if (el) el.scrollTop = el.scrollHeight;
  }, [count]);
  useEffect(() => {
    const el = scroller.current;
    const inner = content.current;
    if (!el || !inner || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => { if (pinned.current) el.scrollTop = el.scrollHeight; });
    ro.observe(inner);
    return () => ro.disconnect();
  }, []);
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <section className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="wa-inbox-conversation">
        <header className="flex items-center gap-2 border-b px-3 py-2">
          <Button size="icon" variant="ghost" className="h-8 w-8 lg:hidden" onClick={onBack} aria-label="Back to the conversations"><ArrowLeft className="h-4 w-4" /></Button>
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-pill bg-wa-accent/15 text-caption font-semibold text-wa-accent">
            {m.c.group ? <Users className="h-4 w-4" /> : initialsOf(m.c)}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold">{contactLabel(m.c)}</p>
            <div className="text-caption text-muted-foreground"><WaContactBadges m={m} /></div>
          </div>
          <Button size="sm" variant="outline" className="h-8 gap-1 text-xs xl:hidden" onClick={() => setDetailsOpen(true)}><Info className="h-3.5 w-3.5" /> Details</Button>
          <Button size="icon" variant="ghost" className="hidden h-8 w-8 xl:inline-flex" onClick={togglePanel} aria-pressed={panelOpen}
            aria-label={panelOpen ? "Hide the contact details" : "Show the contact details"} title={panelOpen ? "Hide the contact details" : "Show the contact details"} data-testid="wa-inbox-details-toggle">
            {panelOpen ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
          </Button>
        </header>
        <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto bg-wa-wallpaper bg-[radial-gradient(var(--wa-wallpaper-pattern)_1.2px,transparent_1.2px)] bg-[length:18px_18px] px-4 py-2 sm:px-10" data-testid="wa-inbox-transcript"
          // only the person unpins (wheel, touch, keys); a scroll that reaches the bottom pins again
          onScroll={(e) => { if (nearBottom(e.currentTarget)) pinned.current = true; }}
          onWheel={(e) => { const el = e.currentTarget; requestAnimationFrame(() => { pinned.current = nearBottom(el); }); }}
          onTouchMove={(e) => { const el = e.currentTarget; requestAnimationFrame(() => { pinned.current = nearBottom(el); }); }}
          onKeyDown={(e) => { const el = e.currentTarget; requestAnimationFrame(() => { pinned.current = nearBottom(el); }); }}>
          <div ref={content}><WaContactTranscript m={m} look="whatsapp" /></div>
        </div>
        <div className="border-t px-3 py-2">
          <WaContactComposer m={m} directSend={directSend} />
        </div>
      </section>
      <aside className={cn("hidden w-80 shrink-0 overflow-y-auto border-l p-3", panelOpen && "xl:block")} data-testid="wa-inbox-details-panel">
        <ContactDetails m={m} answeredBy={answeredBy} onErased={onErased} />
      </aside>
      <Sheet open={detailsOpen} onOpenChange={setDetailsOpen}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-md">
          <SheetHeader><SheetTitle>{contactLabel(m.c)}</SheetTitle></SheetHeader>
          <div className="px-4 pb-4"><ContactDetails m={m} answeredBy={answeredBy} onErased={() => { setDetailsOpen(false); onErased(); }} /></div>
        </SheetContent>
      </Sheet>
    </div>
  );
}

export function WaInbox({ channel, answeredBy, directSend, selected, onSelect }: {
  channel: string;
  /** Who answers the customers (the channel's agent or endpoint). */
  answeredBy: string;
  directSend: boolean;
  selected: string | null;
  onSelect: (waId: string | null) => void;
}) {
  const { contacts, isLoading, error, refetch, setOptIn, setBlocked, erase } = useWaContacts(channel, 200);
  const fns = useMemo(() => ({ setOptIn, setBlocked, erase }), [setOptIn, setBlocked, erase]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [composing, setComposing] = useState(false);
  // contacts the server knows that are not in the loaded list (older than its first 200)
  const [beyond, setBeyond] = useState<Record<string, WaBusinessContact>>({});
  const sorted = useMemo(() => [...contacts].sort((a, b) => activityAt(b).localeCompare(activityAt(a))), [contacts]);
  const shown = useMemo(() => inboxFilter(sorted, filter, query), [sorted, filter, query]);
  const counts = useMemo(() => Object.fromEntries(INBOX_FILTERS.map((f) => [f.id, inboxFilter(sorted, f.id, "").length])) as Record<InboxFilter, number>, [sorted]);
  const open = contacts.find((c) => c.waId === selected) ?? (selected ? beyond[selected] : undefined) ?? null;
  // a chat that is not in the inbox (a deep link to a new number): the new conversation, with it
  const unknownChat = !open && !!selected && !isLoading && !error ? selected : null;
  const newPane = !open && (composing || !!unknownChat);
  const openFromNew = useCallback((waId: string) => {
    void refetch().finally(() => {
      setBeyond((b) => (b[waId] ? b : { ...b, [waId]: { channel, waId, optIn: null, optOut: null, createdAt: "", updatedAt: "" } }));
      setComposing(false);
      onSelect(waId);
    });
  }, [refetch, channel, onSelect]);
  const closeNew = () => { setComposing(false); if (unknownChat) onSelect(null); };
  // opening a chat brings the whole inbox into view, so the composer is on screen
  const box = useRef<HTMLDivElement>(null);
  const openId = open?.waId;
  // a chat that opens closes the new-conversation pane (adjusted while rendering, not in an effect)
  const [shownId, setShownId] = useState(openId);
  if (openId !== shownId) {
    setShownId(openId);
    if (openId) setComposing(false);
  }
  useEffect(() => {
    if (openId) box.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [openId]);
  return (
    <div ref={box} className="flex h-[calc(100dvh-7rem)] min-h-[30rem] scroll-mt-4 overflow-hidden rounded-lg border bg-card" data-testid="wa-inbox">
      <div className={cn("flex w-full min-w-0 flex-col border-r lg:w-80 lg:shrink-0", (open || newPane) && "hidden lg:flex")}>
        <div className="space-y-2 border-b p-2.5">
          <div className="flex items-center gap-1.5">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search name, number, username" className="h-8 pl-8 text-xs" aria-label="Search the conversations" />
            </div>
            <Button type="button" size="sm" variant={newPane ? "default" : "outline"} className="h-8 shrink-0 gap-1 px-2 text-xs" title="New conversation: write first to a number (with a template)"
              aria-label="New conversation" data-testid="wa-inbox-new" onClick={() => { setComposing(true); if (selected) onSelect(null); }}>
              <MessageSquarePlus className="h-3.5 w-3.5" /> New
            </Button>
          </div>
          <div className="flex flex-wrap gap-1" role="tablist" aria-label="Show">
            {INBOX_FILTERS.map((f) => (
              <Button key={f.id} type="button" role="tab" aria-selected={filter === f.id} size="sm" variant={filter === f.id ? "default" : "outline"} className="h-6 px-2 text-micro"
                title={f.hint} onClick={() => setFilter(f.id)} data-testid={`wa-inbox-filter-${f.id}`}>
                {f.label} <span className="tabular-nums opacity-70">{counts[f.id]}</span>
              </Button>
            ))}
          </div>
        </div>
        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
          {isLoading && contacts.length === 0 && <p className="p-3 text-caption text-muted-foreground">Loading the conversations…</p>}
          {error && contacts.length === 0 && <p className="p-3 text-caption text-destructive">{error.message}</p>}
          {!isLoading && !error && contacts.length === 0 && <p className="p-3 text-caption text-muted-foreground">No conversations yet: they appear here as soon as someone writes to the number. To write first, start a New conversation (with a template).</p>}
          {contacts.length > 0 && shown.length === 0 && <p className="p-3 text-caption text-muted-foreground">Nothing matches.</p>}
          {shown.map((c) => <ContactRow key={c.waId} c={c} active={c.waId === selected} onOpen={() => { setComposing(false); onSelect(c.waId); }} />)}
        </div>
      </div>
      {open
        ? <Conversation key={open.waId} channel={channel} contact={open} answeredBy={answeredBy} directSend={directSend} fns={fns} onBack={() => onSelect(null)} onErased={() => onSelect(null)} />
        : newPane ? <WaNewConversation key={unknownChat ?? "new"} channel={channel} contacts={contacts} {...(unknownChat ? { initial: unknownChat } : {})}
          setOptIn={setOptIn} onOpen={openFromNew} onBack={closeNew} />
        : (
          <div className="hidden flex-1 items-center justify-center p-6 text-center lg:flex">
            <div className="max-w-xs space-y-1">
              <p className="text-sm font-medium">Pick a conversation</p>
              <p className="text-caption text-muted-foreground">Read what they wrote and what {answeredBy} answered. You can write too: free text within 24 hours of their last message, a template after.</p>
              <Button size="sm" variant="outline" className="mt-2 h-8 gap-1 text-xs" onClick={() => setComposing(true)}><MessageSquarePlus className="h-3.5 w-3.5" /> New conversation</Button>
            </div>
          </div>
        )}
    </div>
  );
}
