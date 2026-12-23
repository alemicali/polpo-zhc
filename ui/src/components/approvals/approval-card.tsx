/**
 * Approval cards that explain themselves: what is asked (the gate's name as the question), who
 * asks (the agent), about what (task, mission, lead / zone codes), how long it has waited, the
 * options the agent wrote after «SCELTA RICHIESTA:» with its recommendation (or the summary of its
 * result), the material to decide with, the full result and, folded, the technical details.
 *
 * - ApprovalCard: the full card (approvals page, task page).
 * - ApprovalCompactCard: question + recommendation + first picture + attachment counts
 *   (notifications, mission page, chat), linking to the full card.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  CheckCircle2, ChevronDown, Clock, CreditCard, ExternalLink, FileText, Loader2, MessageSquare, MessageSquareReply, Paperclip, Sparkles,
  ThumbsDown, ThumbsUp, Timer, Undo2, User, XCircle, Target,
} from "lucide-react";
import { CARD_BRAND_LABELS, type CardBrand } from "@polpo-ai/core/vault-cards";
import { useApprovalContext, usePolpo } from "@polpo-ai/react";
import type { ApprovalContext, ApprovalRequest, ApprovalStatus } from "@polpo-ai/react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { MessageResponse } from "@/components/ai-elements/message";
import { JsonBlock } from "@/components/json-block";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { fileReadUrl } from "@/components/shared/file-preview-utils";
import { ApprovalAttachments } from "./approval-attachments";
import { ActionAnswers, ActionAsker, ActionOrigin, ActionPreview } from "./action-approval";
import { useActionHeadline } from "@/hooks/use-agent-face";
import { approvalAge, attachmentCountsLabel, choiceNote, firstThumbnail, isChoiceNote, withApiBase, type ApprovalUrgency } from "@/lib/approvals";
import { cn } from "@/lib/utils";

// ── Status and urgency ──

const APPROVAL_STATUS: Record<ApprovalStatus, { icon: React.ElementType; color: string; label: string }> = {
  pending: { icon: Clock, color: "text-warning", label: "Pending" },
  approved: { icon: CheckCircle2, color: "text-success", label: "Approved" },
  rejected: { icon: XCircle, color: "text-destructive", label: "Rejected" },
  timeout: { icon: Timer, color: "text-muted-foreground", label: "Timed out" },
  withdrawn: { icon: Undo2, color: "text-muted-foreground", label: "Withdrawn" },
};

/** The status as people read it: a refusal that asks for a new version, a request a newer one replaced. */
function statusOf(request: ApprovalRequest): { icon: React.ElementType; color: string; label: string } {
  if (request.status === "rejected" && request.resolution?.answer === "revise") return { icon: MessageSquareReply, color: "text-warning", label: "Changes asked" };
  if (request.status === "withdrawn" && request.resolution?.replacedBy) return { ...APPROVAL_STATUS.withdrawn, label: "Replaced" };
  return APPROVAL_STATUS[request.status] ?? APPROVAL_STATUS.withdrawn;
}

const URGENCY: Record<ApprovalUrgency, string> = {
  fresh: "text-muted-foreground border-border/60",
  waiting: "text-warning border-warning/40 bg-warning/10",
  overdue: "text-destructive border-destructive/40 bg-destructive/10",
};

function AgeBadge({ requestedAt }: { requestedAt: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  const age = approvalAge(requestedAt, now);
  return (
    <Badge variant="outline" className={cn("gap-1 text-micro px-1.5 py-0", URGENCY[age.urgency])} title={new Date(requestedAt).toLocaleString()} data-urgency={age.urgency}>
      <Clock className="h-2.5 w-2.5" aria-hidden />
      {age.label}
    </Badge>
  );
}

function StatusBadge({ request }: { request: ApprovalRequest }) {
  const cfg = statusOf(request);
  const Icon = cfg.icon;
  return (
    <Badge variant="outline" className={cn("gap-1 text-micro px-1.5 py-0", cfg.color)}>
      <Icon className="h-2.5 w-2.5" aria-hidden />
      {cfg.label}
    </Badge>
  );
}

// ── Header ──

function Header({ request, ctx, compact }: { request: ApprovalRequest; ctx?: ApprovalContext | null; compact?: boolean }) {
  const action = request.kind === "action" || request.kind === "intent";
  const headline = useActionHeadline(request);
  if (action) return <ActionHeader request={request} headline={headline} compact={compact} />;
  const agent = ctx?.agent;
  const question = ctx?.question ?? request.gateName;
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {agent ? (
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <AgentAvatar avatar={agent.avatar} name={agent.name} color={agent.color} size={compact ? "xs" : "sm"} fallbackVariant="circle" shape="circle" />
            <span className="truncate"><span className="font-medium text-foreground">{agent.displayName ?? agent.name}</span>{agent.title ? ` · ${agent.title}` : ""} asks</span>
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">Approval requested</span>
        )}
        <span className="ml-auto flex items-center gap-1.5">
          {request.status === "pending" ? <AgeBadge requestedAt={request.requestedAt} /> : <StatusBadge request={request} />}
        </span>
      </div>
      <h3 className={cn("font-semibold leading-snug text-foreground", compact ? "text-sm" : "text-body")}>{question}</h3>
      {(request.kind === "action" || request.kind === "intent") && <ActionOrigin request={request} />}
      {(ctx?.task || ctx?.mission || (ctx?.codes.length ?? 0) > 0) && (
        <div className="flex flex-wrap items-center gap-1.5 text-micro text-muted-foreground">
          {ctx?.codes.map((c) => (
            <Badge key={c} variant="secondary" className="font-mono text-micro px-1.5 py-0" data-testid="approval-code">{c}</Badge>
          ))}
          {ctx?.task && (
            <Link to={`/tasks/${encodeURIComponent(ctx.task.id)}`} className="inline-flex min-w-0 items-center gap-1 hover:text-foreground hover:underline">
              <FileText className="h-2.5 w-2.5 shrink-0" aria-hidden />
              <span className="truncate">{ctx.task.title}</span>
            </Link>
          )}
          {ctx?.mission && (
            <Link to={`/missions/${encodeURIComponent(ctx.mission.id)}`} className="inline-flex min-w-0 items-center gap-1 hover:text-foreground hover:underline">
              <Target className="h-2.5 w-2.5 shrink-0" aria-hidden />
              <span className="truncate">{ctx.mission.name}</span>
            </Link>
          )}
        </div>
      )}
    </div>
  );
}

/** An agent's action: who asks (face, name, title), the action in plain words, where it was asked. */
function ActionHeader({ request, headline, compact }: { request: ApprovalRequest; headline: string; compact?: boolean }) {
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1"><ActionAsker request={request} compact={compact} /></div>
        {request.status === "pending" ? <AgeBadge requestedAt={request.requestedAt} /> : <StatusBadge request={request} />}
      </div>
      <h3 className={cn("font-semibold leading-snug text-foreground", compact ? "text-sm" : "text-body")}>{headline}</h3>
      <ActionOrigin request={request} />
    </div>
  );
}

// ── Card payment (gate "vault-card-payment") ──

/** The payload of a card payment approval (browser_autofill): never the card number or CVV. */
interface CardPaymentPayload {
  kind: "card_payment";
  agent?: string;
  owner?: string;
  service?: string;
  card?: { brand?: string; last4?: string; label?: string; expiry?: string };
  origin?: string;
  title?: string;
  amount?: number;
  currency?: string;
  reason?: string;
  taskId?: string;
  missionId?: string;
  decisionReason?: string;
}

function cardPaymentPayload(payload: unknown): CardPaymentPayload | null {
  return payload && typeof payload === "object" && (payload as { kind?: unknown }).kind === "card_payment"
    ? (payload as CardPaymentPayload)
    : null;
}

function cardLabel(card: CardPaymentPayload["card"]): string {
  const brand = CARD_BRAND_LABELS[(card?.brand ?? "unknown") as CardBrand] ?? "Card";
  return `${brand} •••• ${card?.last4 || "????"}`;
}

function moneyLabel(amount?: number, currency?: string): string | null {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return null;
  if (currency) {
    try { return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount); } catch { /* not ISO 4217 */ }
  }
  return `${amount.toFixed(2)}${currency ? ` ${currency}` : ""}`;
}

function hostOf(origin?: string): string | undefined {
  if (!origin) return undefined;
  try { return new URL(origin).host; } catch { return origin; }
}

function CardPayment({ p }: { p: CardPaymentPayload }) {
  const amount = moneyLabel(p.amount, p.currency);
  const host = hostOf(p.origin);
  return (
    <section aria-label="Card payment" className="space-y-2 rounded-card border border-warning/30 bg-warning/5 px-3 py-2.5" data-testid="approval-card-payment">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="flex items-center gap-1.5 text-sm font-medium">
          <CreditCard className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden />
          Card payment{host ? <> on <span className="font-semibold">{host}</span></> : null}
        </p>
        <span className="text-body font-semibold font-mono" data-testid="approval-card-payment-amount">{amount ?? "Amount not given"}</span>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
        {p.agent && (<><dt className="text-muted-foreground">Agent</dt><dd>{p.agent}</dd></>)}
        <dt className="text-muted-foreground">Card</dt>
        <dd className="font-mono">{cardLabel(p.card)}{p.card?.label ? <span className="font-sans text-muted-foreground"> · {p.card.label}</span> : null}{p.card?.expiry ? <span className="text-muted-foreground"> · exp {p.card.expiry}</span> : null}</dd>
        {(p.origin || p.title) && (
          <>
            <dt className="text-muted-foreground">Site</dt>
            <dd className="min-w-0 break-words">{p.title ?? host}{p.title && p.origin ? <span className="text-muted-foreground"> · {p.origin}</span> : null}</dd>
          </>
        )}
        {p.reason && (<><dt className="text-muted-foreground">Why</dt><dd className="break-words">{p.reason}</dd></>)}
        {p.taskId && (
          <>
            <dt className="text-muted-foreground">Task</dt>
            <dd><Link to={`/tasks/${encodeURIComponent(p.taskId)}`} className="inline-flex items-center gap-1 text-primary hover:underline">{p.taskId}<ExternalLink className="h-2.5 w-2.5" aria-hidden /></Link></dd>
          </>
        )}
      </dl>
      {p.decisionReason && <p className="text-micro text-muted-foreground">Asked because {p.decisionReason}.</p>}
    </section>
  );
}

// ── What is asked ──

function Asked({ ctx, selected, onSelect, disabled }: {
  ctx: ApprovalContext;
  selected?: string;
  onSelect: (key: string) => void;
  disabled?: boolean;
}) {
  const d = ctx.decision;
  const name = useId();
  if (d.kind === "choice" && d.options.length >= 2) {
    return (
      <section aria-label="What is asked" className="space-y-2">
        {d.prompt && <p className="text-sm text-foreground/90">{d.prompt}</p>}
        <div role="radiogroup" aria-label="Options" className="grid gap-2 sm:grid-cols-2">
          {d.options.map((o) => {
            const checked = selected === o.key;
            return (
              <label
                key={o.key}
                className={cn(
                  "relative flex cursor-pointer gap-2.5 rounded-card border p-3 transition-colors focus-within:ring-2 focus-within:ring-ring",
                  checked ? "border-primary bg-primary/10" : "border-border/60 hover:bg-muted/30",
                  o.recommended && !checked && "border-primary/40",
                  disabled && "cursor-default opacity-80",
                )}
                data-testid={`approval-option-${o.key}`}
                data-recommended={o.recommended ? "true" : undefined}
              >
                <input
                  type="radio"
                  name={name}
                  value={o.key}
                  checked={checked}
                  disabled={disabled}
                  onChange={() => onSelect(o.key)}
                  className="sr-only"
                />
                <span className={cn(
                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-pill border text-xs font-bold",
                  checked ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground",
                )} aria-hidden>{o.key}</span>
                <span className="min-w-0 space-y-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-semibold">«{o.label}»</span>
                    {o.recommended && (
                      <Badge className="gap-1 bg-primary/15 text-primary text-micro px-1.5 py-0 hover:bg-primary/15">
                        <Sparkles className="h-2.5 w-2.5" aria-hidden /> Recommended
                      </Badge>
                    )}
                  </span>
                  {o.detail && <MessageResponse mode="static" className="text-xs text-muted-foreground">{o.detail}</MessageResponse>}
                  {o.recommended && d.recommendationReason && (
                    <span className="block text-xs text-foreground/80"><span className="font-medium">Why: </span>{d.recommendationReason}</span>
                  )}
                </span>
              </label>
            );
          })}
        </div>
      </section>
    );
  }
  if (!d.summary) return null;
  return (
    <section aria-label="What is asked" className="rounded-card border border-border/50 bg-muted/20 px-3 py-2">
      <MessageResponse mode="static" className="text-sm">{withApiBase(d.summary)}</MessageResponse>
    </section>
  );
}

// ── Actions ──

function Actions({ ctx, selected, onSelect, onApprove, onReject }: {
  ctx?: ApprovalContext | null;
  selected?: string;
  onSelect: (key: string | undefined) => void;
  onApprove: (note?: string) => Promise<void>;
  onReject: (feedback: string) => Promise<void>;
}) {
  const options = ctx?.decision.kind === "choice" ? ctx.decision.options : [];
  const chosen = options.find((o) => o.key === selected);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const noteId = useId();

  // Picking an option fills the note ("Scelta: A «EC»"), unless the person wrote their own.
  useEffect(() => {
    if (!chosen) return;
    setNote((n) => (isChoiceNote(n, options) ? choiceNote(chosen) : n));
    // options is stable for a given context
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chosen?.key]);

  const rejectBlocked = ctx?.rejections ? !ctx.rejections.allowed : false;

  const approve = async () => {
    setBusy("approve");
    try { await onApprove(note.trim() || undefined); } finally { setBusy(null); }
  };
  const reject = async () => {
    const feedback = note.trim();
    if (!feedback || (chosen && feedback === choiceNote(chosen))) {
      setHint("Write what should change: the agent gets it as feedback.");
      noteRef.current?.focus();
      return;
    }
    setBusy("reject");
    try { await onReject(feedback); } finally { setBusy(null); }
  };

  return (
    <div className="space-y-2 border-t border-border/40 pt-3">
      <label htmlFor={noteId} className="text-label text-muted-foreground">
        Note {chosen ? "(sent on with your choice)" : "(optional to approve, required to reject)"}
      </label>
      <Textarea
        id={noteId}
        ref={noteRef}
        value={note}
        onChange={(e) => { setNote(e.target.value); setHint(null); }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); void approve(); }
        }}
        placeholder={options.length ? "Pick an option above, or write a note for the agent…" : "A note for the agent (why, what to keep in mind)…"}
        className="min-h-[64px] resize-y text-sm"
        aria-describedby={hint ? `${noteId}-hint` : undefined}
        data-testid="approval-note"
      />
      {hint && <p id={`${noteId}-hint`} role="alert" className="text-micro text-destructive">{hint}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" className="h-8 gap-1.5" disabled={!!busy} onClick={() => void approve()} data-testid="approval-approve">
          {busy === "approve" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ThumbsUp className="h-3.5 w-3.5" />}
          {chosen ? `Approve with ${chosen.key} «${chosen.label}»` : "Approve"}
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="h-8 gap-1.5 border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
          disabled={!!busy || rejectBlocked}
          onClick={() => void reject()}
          title={rejectBlocked ? `Rejected ${ctx!.rejections!.count} times already (limit ${ctx!.rejections!.max}): only approve is left` : "Send back to the agent with your note"}
          data-testid="approval-reject"
        >
          {busy === "reject" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ThumbsDown className="h-3.5 w-3.5" />}
          Reject
        </Button>
        {chosen && (
          <Button variant="ghost" size="sm" className="h-8 text-xs" disabled={!!busy} onClick={() => { onSelect(undefined); setNote((n) => (isChoiceNote(n, options) ? "" : n)); }}>
            Clear choice
          </Button>
        )}
        <span className="ml-auto text-micro text-muted-foreground">
          {ctx?.rejections ? `Rejections ${ctx.rejections.count}/${ctx.rejections.max}` : null}
          {ctx?.rejections ? " · " : null}
          <kbd className="font-mono">Ctrl</kbd>+<kbd className="font-mono">Enter</kbd> approves
        </span>
      </div>
    </div>
  );
}

// ── Resolution (approved / rejected / timed out) ──

function Resolution({ request }: { request: ApprovalRequest }) {
  if (request.status === "pending") return null;
  return (
    <div className="space-y-1 rounded-card bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge request={request} />
        {request.resolvedBy && <span className="inline-flex items-center gap-1"><User className="h-2.5 w-2.5" aria-hidden />{request.resolvedBy}</span>}
        {request.resolvedAt && <span>{new Date(request.resolvedAt).toLocaleString()}</span>}
      </div>
      {request.note && (
        <p className="flex items-start gap-1.5 text-foreground/90"><MessageSquare className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />{request.note}</p>
      )}
      {request.resolution?.replacedBy && (
        <Link to={`/approvals?request=${encodeURIComponent(request.resolution.replacedBy)}`} className="inline-flex items-center gap-1 text-primary hover:underline">
          Open the newer version <ExternalLink className="h-2.5 w-2.5" aria-hidden />
        </Link>
      )}
    </div>
  );
}

// ── Default actions (through the client) ──

function useResolve(request: ApprovalRequest, after?: () => void) {
  const { client } = usePolpo();
  return {
    approve: async (note?: string) => {
      try {
        await client.approveRequest(request.id, { resolvedBy: "ui-operator", ...(note ? { note } : {}) });
        toast.success("Approved");
        after?.();
      } catch (e) { toast.error(`Approval failed: ${(e as Error).message}`); }
    },
    reject: async (feedback: string) => {
      try {
        await client.rejectRequest(request.id, feedback, "ui-operator");
        toast.success("Rejected: the agent gets your note");
        after?.();
      } catch (e) { toast.error(`Rejection failed: ${(e as Error).message}`); }
    },
  };
}

// ── Full card ──

export interface ApprovalCardProps {
  request: ApprovalRequest;
  /** Override how to approve / reject (the approvals page refetches its list). */
  onApprove?: (id: string, note?: string) => Promise<void>;
  onReject?: (id: string, feedback: string) => Promise<void>;
  /** Called after a default approve / reject. */
  onResolved?: () => void;
  /** Highlight (a link pointed at this request). */
  highlighted?: boolean;
  className?: string;
}

export function ApprovalCard({ request, onApprove, onReject, onResolved, highlighted, className }: ApprovalCardProps) {
  const pending = request.status === "pending";
  // A resolved request loads its context only when opened.
  const [open, setOpen] = useState(pending);
  const { context: ctx, isLoading, error } = useApprovalContext(open ? request.id : null);
  const defaults = useResolve(request, onResolved);
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (highlighted) ref.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [highlighted]);

  const resultText = ctx?.task?.resultText;
  const attachments = ctx?.attachments ?? [];
  const payment = cardPaymentPayload(request.payload);
  // an agent's action (autonomy gate): its own preview and answers (once, always, edit, no)
  const action = request.kind === "action" || request.kind === "intent";

  return (
    <Card
      ref={ref}
      id={`approval-${request.id}`}
      className={cn(
        "gap-0 border-border/40 bg-card/80 py-0 backdrop-blur-surface transition-all",
        pending && "ring-1 ring-warning/20",
        highlighted && "ring-2 ring-primary/50",
        className,
      )}
      data-testid="approval-card"
      aria-label={action ? request.preview?.title ?? request.gateName : ctx?.question ?? request.gateName}
    >
      <CardContent className="space-y-3 p-4">
        <Header request={request} ctx={ctx} />

        {!pending && (
          <>
            <Resolution request={request} />
            {!open && (
              <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={() => setOpen(true)}>
                <ChevronDown className="h-3 w-3" /> Show what was asked
              </Button>
            )}
          </>
        )}

        {payment && <CardPayment p={payment} />}
        {action && <ActionPreview request={request} />}

        {open && isLoading && !ctx && (
          <div className="space-y-2" aria-busy="true">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-16 w-full" />
          </div>
        )}
        {open && error && !ctx && (
          <p className="text-xs text-muted-foreground">Could not load the details ({error.message}).</p>
        )}

        {ctx && !action && (
          <>
            {ctx.fromSnapshot && (
              <p className="text-micro text-muted-foreground">The task no longer exists: showing what it was when it asked.</p>
            )}
            <Asked ctx={ctx} selected={selected} onSelect={setSelected} disabled={!pending} />

            {attachments.length > 0 && (
              <section aria-label="Supporting material" className="space-y-2">
                <h4 className="flex items-center gap-1.5 text-label text-muted-foreground">
                  <Paperclip className="h-3 w-3" aria-hidden /> Supporting material
                  <span className="font-normal normal-case">· {attachmentCountsLabel(attachments)}</span>
                </h4>
                <ApprovalAttachments attachments={attachments} />
              </section>
            )}

            {resultText && (
              <Collapsible defaultOpen={ctx.decision.kind === "summary" && !ctx.decision.summary}>
                <CollapsibleTrigger className="group flex w-full items-center gap-1.5 text-label text-muted-foreground hover:text-foreground">
                  <FileText className="h-3 w-3" aria-hidden /> Full result
                  <ChevronDown className="ml-auto h-3 w-3 transition-transform group-data-[state=open]:rotate-180" />
                </CollapsibleTrigger>
                <CollapsibleContent className="mt-2 rounded-card border border-border/40 px-3 py-2">
                  <MessageResponse mode="static" className="text-sm">{withApiBase(resultText)}</MessageResponse>
                </CollapsibleContent>
              </Collapsible>
            )}
          </>
        )}

        {open && (
          <Collapsible>
            <CollapsibleTrigger className="group flex w-full items-center gap-1.5 text-label text-muted-foreground hover:text-foreground">
              Technical details
              <ChevronDown className="ml-auto h-3 w-3 transition-transform group-data-[state=open]:rotate-180" />
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-2 space-y-2">
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-micro">
                <dt className="text-muted-foreground">Request</dt><dd className="font-mono break-all">{request.id}</dd>
                <dt className="text-muted-foreground">Gate</dt><dd className="font-mono break-all">{request.gateId}{ctx?.gate ? ` · ${ctx.gate.hook}` : ""}</dd>
                {request.taskId && (<><dt className="text-muted-foreground">Task</dt><dd className="font-mono break-all">{request.taskId}</dd></>)}
                {request.missionId && (<><dt className="text-muted-foreground">Mission</dt><dd className="font-mono break-all">{request.missionId}</dd></>)}
                <dt className="text-muted-foreground">Requested</dt><dd>{new Date(request.requestedAt).toLocaleString()}</dd>
              </dl>
              {request.payload != null && (
                <JsonBlock
                  data={request.payload}
                  className="max-h-60 overflow-auto whitespace-pre-wrap rounded-control border border-border/20 bg-muted/30 p-2 font-mono text-micro leading-relaxed"
                />
              )}
            </CollapsibleContent>
          </Collapsible>
        )}

        {pending && action && <ActionAnswers request={request} onResolved={onResolved} />}
        {pending && !action && (
          <Actions
            ctx={ctx}
            selected={selected}
            onSelect={setSelected}
            onApprove={(note) => (onApprove ? onApprove(request.id, note) : defaults.approve(note))}
            onReject={(feedback) => (onReject ? onReject(request.id, feedback) : defaults.reject(feedback))}
          />
        )}
      </CardContent>
    </Card>
  );
}

// ── Compact card ──

export function ApprovalCompactCard({ request, className }: { request: ApprovalRequest; className?: string }) {
  const { context: ctx, isLoading } = useApprovalContext(request.id);
  const d = ctx?.decision;
  const rec = d?.options.find((o) => o.recommended);
  const thumb = useMemo(() => (ctx ? firstThumbnail(ctx.attachments) : undefined), [ctx]);
  const counts = ctx ? attachmentCountsLabel(ctx.attachments) : "";
  const href = `/approvals?request=${encodeURIComponent(request.id)}`;
  const payment = cardPaymentPayload(request.payload);

  return (
    <Card className={cn("gap-0 border-border/40 bg-card/80 py-0", request.status === "pending" && "ring-1 ring-warning/20", className)} data-testid="approval-compact">
      <CardContent className="flex gap-3 p-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <Header request={request} ctx={ctx} compact />
          {payment && (
            <p className="flex items-center gap-1.5 text-xs text-foreground/90" data-testid="approval-compact-card-payment">
              <CreditCard className="h-3 w-3 shrink-0 text-warning" aria-hidden />
              <span className="truncate">
                {moneyLabel(payment.amount, payment.currency) ?? "Payment"} · {cardLabel(payment.card)}{hostOf(payment.origin) ? ` · ${hostOf(payment.origin)}` : ""}
              </span>
            </p>
          )}
          {isLoading && !ctx ? (
            <Skeleton className="h-3 w-3/4" />
          ) : d?.kind === "choice" ? (
            <p className="text-xs text-foreground/90" data-testid="approval-compact-recommendation">
              {d.options.map((o) => `${o.key} «${o.label}»`).join(" · ")}
              {rec && <> — <span className="font-medium text-primary">recommended {rec.key}</span></>}
            </p>
          ) : d?.summary ? (
            <p className="line-clamp-2 text-xs text-muted-foreground">{d.summary.replace(/[*_`#>]/g, "")}</p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            {counts && (
              <span className="inline-flex items-center gap-1 text-micro text-muted-foreground" data-testid="approval-compact-counts">
                <Paperclip className="h-2.5 w-2.5" aria-hidden /> {counts}
              </span>
            )}
            <Button asChild variant="outline" size="sm" className="ml-auto h-7 gap-1 text-xs">
              <Link to={href}>
                {request.status === "pending" ? "Review and decide" : "Open"} <ExternalLink className="h-3 w-3" aria-hidden />
              </Link>
            </Button>
          </div>
        </div>
        {thumb?.path && (
          <Link to={href} className="hidden shrink-0 sm:block" aria-label={`Open ${thumb.label}`}>
            <img src={fileReadUrl(thumb.path)} alt={thumb.label} loading="lazy" className="h-20 w-28 rounded-control border border-border/50 bg-muted/30 object-contain" />
          </Link>
        )}
      </CardContent>
    </Card>
  );
}

/** Compact cards for a list of requests (at most `max`), with a link to the rest. */
export function ApprovalCompactList({ requests, max = 3, className }: { requests: readonly ApprovalRequest[]; max?: number; className?: string }) {
  if (!requests.length) return null;
  const shown = requests.slice(0, max);
  return (
    <div className={cn("space-y-2", className)}>
      {shown.map((r) => <ApprovalCompactCard key={r.id} request={r} />)}
      {requests.length > max && (
        <Link to="/approvals" className="block text-xs text-muted-foreground hover:text-foreground hover:underline">
          {requests.length - max} more waiting →
        </Link>
      )}
    </div>
  );
}
