/**
 * The pieces of a WhatsApp Business contact, shared by the contact sheet (Settings → Channels) and the
 * WhatsApp page: the badges (window, opt-in / opt-out, marketing, blocked, who answers, calls), the
 * operator's actions (opt-in / opt-out, block, hand over, erase) and the conversation with its composer.
 */
import { useState } from "react";
import { Ban, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import type { WaContactModel } from "@/hooks/use-wa-contact";
import { cn } from "@/lib/utils";
import { WaTranscript, type TranscriptLook } from "./transcript";
import { WaComposer } from "./composer";

/** Within the last 24 hours. */
const withinDay = (iso: string) => Date.now() - Date.parse(iso) < 24 * 3_600_000;

export function WaContactBadges({ m }: { m: WaContactModel }) {
  const { c, win, optedOut, blocked } = m;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {c.name && <span className="font-mono">{c.waId}</span>}
      {c.username && <span className="font-mono" data-testid="wabiz-contact-username">@{c.username}</span>}
      {c.phone && c.phone !== c.waId && <span className="font-mono" data-testid="wabiz-contact-phone">{c.phone}</span>}
      <Badge variant="outline" className={cn("font-normal", win.open ? "border-success/30 bg-success/10 text-success" : "text-muted-foreground")}>
        {win.open ? `Window open${win.closesAt ? ` until ${new Date(win.closesAt).toLocaleString()}` : ""}` : "Window closed"}
      </Badge>
      {optedOut && <Badge variant="outline" className="border-warning/30 bg-warning/10 font-normal text-warning">Opted out</Badge>}
      {c.optIn && <Badge variant="outline" className="border-info/30 bg-info/10 font-normal text-info">Opted in ({c.optIn.source})</Badge>}
      {c.marketing && <Badge variant="outline" className="font-normal">Marketing {c.marketing.value === "stop" ? "stopped" : "resumed"} in WhatsApp</Badge>}
      {blocked && <Badge variant="outline" className="border-destructive/30 bg-destructive/10 font-normal text-destructive" data-testid="wabiz-contact-blocked">Blocked</Badge>}
      {c.thread?.owner === "other" && <Badge variant="outline" className="border-warning/30 bg-warning/10 font-normal text-warning" data-testid="wabiz-contact-thread">Answered by {c.thread.role?.replace(/_/g, " ") ?? "another app"}: the agent is quiet</Badge>}
      {c.thread?.owner === "us" && c.thread.summary && <Badge variant="outline" className="font-normal" title={c.thread.summary}>Handed to us</Badge>}
      {c.appReplyAt && withinDay(c.appReplyAt) && <Badge variant="outline" className="font-normal" data-testid="wabiz-contact-app-reply">Written from the WhatsApp Business app {new Date(c.appReplyAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</Badge>}
      {c.callPermission && <Badge variant="outline" className="font-normal">Calls {c.callPermission.response === "accept" ? "allowed" : "declined"}{c.callPermission.permanent ? " (permanent)" : ""}</Badge>}
    </div>
  );
}

/** Opt-in / opt-out, block / unblock, hand over to people / back to the agent, erase (with confirmations). */
export function WaContactActions({ m, onErased, className }: { m: WaContactModel; onErased?: () => void; className?: string }) {
  const { c, optedOut, blocked, busy, run } = m;
  const [erasing, setErasing] = useState(false);
  const [confirmBlock, setConfirmBlock] = useState(false);
  return (
    <>
      <div className={cn("flex flex-wrap gap-1.5", className)}>
        <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy}
          onClick={() => void run(() => m.setOptIn(c.waId, optedOut || !c.optIn), optedOut || !c.optIn ? "Opt-in recorded" : "Opt-out recorded")}>
          {optedOut || !c.optIn ? "Record opt-in" : "Record opt-out"}
        </Button>
        <Button size="sm" variant="outline" className="h-7 gap-1 text-xs" disabled={busy} data-testid="wabiz-block-toggle"
          onClick={() => (blocked ? void run(async () => { const r = await m.setBlocked(c.waId, false); if (r.failed.length) throw new Error(r.failed[0]!.error); }, "Unblocked") : setConfirmBlock(true))}>
          <Ban className="h-3.5 w-3.5" /> {blocked ? "Unblock" : "Block"}
        </Button>
        {!c.group && (c.thread?.owner === "other"
          ? <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy} data-testid="wabiz-thread-take" onClick={() => void run(() => m.threadControl(c.waId, "take"), "The agent answers this chat again")}>Agent answers again</Button>
          : <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy} data-testid="wabiz-thread-pass" onClick={() => void run(() => m.threadControl(c.waId, "pass", { targetRole: "customer_service" }), "Passed to customer service")}>Pass to people</Button>)}
        <Button size="sm" variant="ghost" className="h-7 gap-1 text-xs text-destructive hover:text-destructive" disabled={busy} onClick={() => setErasing(true)}>
          <Trash2 className="h-3.5 w-3.5" /> Erase
        </Button>
        {busy && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
      </div>
      <ConfirmDialog open={confirmBlock} onOpenChange={setConfirmBlock} title={`Block ${c.name ?? c.waId}?`}
        description="Meta blocks only people who wrote in the last 24 hours. A blocked contact can no longer write to the number, and nothing is sent to them."
        confirmLabel="Block" destructive loading={busy}
        onConfirm={() => void run(async () => { const r = await m.setBlocked(c.waId, true); if (r.failed.length) throw new Error(r.failed[0]!.error); }, "Blocked").then(() => setConfirmBlock(false))} />
      <ConfirmDialog open={erasing} onOpenChange={setErasing} title={`Erase ${c.waId}?`}
        description="This deletes the contact and every message kept for them (a GDPR erasure request). It cannot be undone."
        confirmLabel="Erase" destructive loading={busy}
        onConfirm={() => void run(() => m.erase(c.waId), "Contact erased").then(() => { setErasing(false); onErased?.(); })} />
    </>
  );
}

/** What was handed over with the conversation (another app passed it to us). */
export function WaHandoverSummary({ m }: { m: WaContactModel }) {
  const { c } = m;
  if (c.thread?.owner !== "us" || !c.thread.summary) return null;
  return <p className="rounded-md border border-border/40 bg-muted/20 p-2 text-caption" data-testid="wabiz-contact-handover-summary"><span className="font-medium">Handed over:</span> {c.thread.summary}</p>;
}

/** The transcript (reply, react, mark read) — loading and error states included. */
export function WaContactTranscript({ m, look }: { m: WaContactModel; look?: TranscriptLook }) {
  const { conversation, isLoading, error } = m;
  if (isLoading && !conversation) return <div className="flex items-center gap-2 text-caption text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading the conversation…</div>;
  if (error && !conversation) return <p className="text-caption text-destructive">{error.message}</p>;
  return (
    <WaTranscript channel={m.channel} messages={conversation?.messages ?? []} {...(look ? { look } : {})}
      onReply={(msg) => m.setReplyTo(msg)}
      onReact={(msg, emoji) => { void m.react(msg.id, emoji).then(() => toast.success(emoji ? `Reacted ${emoji}` : "Reaction removed")).catch((e: Error) => toast.error(e.message)); }}
      onMarkRead={(msg) => { void m.markRead(msg.id).then(() => toast.success("Marked read")).catch((e: Error) => toast.error(e.message)); }} />
  );
}

/** The composer: free-form inside the 24-hour window, templates (and Direct Send) outside it. */
export function WaContactComposer({ m, directSend }: { m: WaContactModel; directSend?: boolean }) {
  const { c, win, optedOut, blocked, templates, replyTo } = m;
  return (
    <WaComposer windowOpen={win.open} optedOut={optedOut} blocked={blocked} templates={templates}
      {...(replyTo ? { replyTo } : {})} onClearReply={() => m.setReplyTo(undefined)} send={m.send} sendTemplate={m.sendTemplate} {...(directSend && !c.group ? { sendDirect: m.sendDirect } : {})} />
  );
}
