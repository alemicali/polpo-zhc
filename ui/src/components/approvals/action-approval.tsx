/**
 * An agent's action waiting for a person (approval kind "action", docs/autonomy.md §4): what it
 * wants to do (preview fields), why it asks, where it was asked (the chat or the task) and the
 * answers — once, always for this tool, with the person's edits, ask for changes (the agent comes
 * back with a new version that takes this one's place), no. Used in the chat that asked (the card
 * sits under the reply) and on the Approvals page.
 */
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { usePolpo } from "@polpo-ai/react";
import type { ApprovalRequest } from "@polpo-ai/react";
import { plainAskReason } from "@polpo-ai/core/autonomy";
import { REVISION_FIELD } from "@polpo-ai/core/approval-revisions";
import { useActionHeadline, useAgentFace } from "@/hooks/use-agent-face";
import { toast } from "sonner";
import { Check, ChevronDown, Infinity as InfinityIcon, Info, ListChecks, MessageSquare, MessageSquareReply, Paperclip, Pencil, X, FileText, Loader2 } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { approvalOriginLink } from "@/lib/approvals";
import { cn } from "@/lib/utils";

/** Where it was asked: a link to the chat or the task. */
export function ActionOrigin({ request, className }: { request: ApprovalRequest; className?: string }) {
  const link = approvalOriginLink(request);
  const face = useAgentFace(request.origin?.agent);
  if (!link) return null;
  const agent = request.origin?.agent;
  const text = agent && face.name && link.label.endsWith(` ${agent}`) ? `${link.label.slice(0, -agent.length)}${face.name}` : link.label;
  const Icon = link.kind === "chat" ? MessageSquare : FileText;
  return (
    <Link to={link.to} className={cn("inline-flex min-w-0 items-center gap-1 text-micro text-muted-foreground hover:text-foreground hover:underline", className)}>
      <Icon className="h-2.5 w-2.5 shrink-0" aria-hidden />
      <span className="truncate">{text}</span>
    </Link>
  );
}

const TEXT_KEYS = /(^|\b)(message|messaggio|text|testo|body|corpo|content|contenuto|caption|didascalia|prompt|note|nota|reply|risposta|description|descrizione|instructions?|istruzioni|email|mail)$/i;
const AGENT_KEYS = /^(agent|agentName|to_agent)$/i;
const MUST_SHOW = /^must show:\s*/i;
const label = (k: string) => k.replace(MUST_SHOW, "").replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
const isPath = (v: string) => /^\/?[\w.-]+(\/[\w .()'’-]+)+\.\w{2,5}$/.test(v.trim());
const isUrl = (v: string) => /^https?:\/\/\S+$/i.test(v.trim());
const baseName = (v: string) => v.trim().split("/").pop() ?? v;

type Field = { label: string; value: string };

/** The free text the person reads before saying yes (a message, a body): the longest one. */
function quoteOf(fields: Field[]): Field | undefined {
  return fields
    .filter((f) => (TEXT_KEYS.test(f.label.replace(MUST_SHOW, "").trim()) || f.value.length > 160) && f.value.trim().length > 0)
    .sort((a, b) => b.value.length - a.value.length)[0];
}

/** A value as people read it: links clickable, files by their name. */
function FieldValue({ value }: { value: string }) {
  if (isUrl(value)) {
    return (
      <a href={value.trim()} target="_blank" rel="noreferrer noopener" className="break-all text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground">
        {value.trim().replace(/^https?:\/\/(www\.)?/i, "")}
      </a>
    );
  }
  if (isPath(value)) {
    return (
      <span className="inline-flex min-w-0 items-center gap-1" title={value}>
        <Paperclip className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden />
        <span className="break-all">{baseName(value)}</span>
      </span>
    );
  }
  return <span className="whitespace-pre-wrap break-words">{value}</span>;
}

/** Label → value rows, every field in full. */
function FieldList({ fields, agentLabel, testId }: { fields: Field[]; agentLabel: (v: string) => string; testId?: string }) {
  if (fields.length === 0) return null;
  return (
    <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-[minmax(6rem,max-content)_minmax(0,1fr)]" data-testid={testId}>
      {fields.map((f) => (
        <div key={f.label} className="contents">
          <dt className="text-muted-foreground">{label(f.label)}</dt>
          <dd className="mb-1 min-w-0 font-medium text-foreground sm:mb-0">
            <FieldValue value={AGENT_KEYS.test(f.label) ? agentLabel(f.value) : f.value} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** "browser_*" → "Browser", "read, communicate" → "Read, communicate": an intent's limits in words. */
function scopeValue(f: Field): string {
  if (/^tools$/i.test(f.label)) {
    return f.value.split(/,\s*/).map((t) => t.replace(/_\*$/, "").replace(/^mcp__([^_]+)__.*$/, "$1").replace(/[_-]+/g, " ")).map((t) => t.charAt(0).toUpperCase() + t.slice(1)).join(", ");
  }
  if (/^kinds of action$/i.test(f.label)) return f.value.charAt(0).toUpperCase() + f.value.slice(1);
  if (/^irreversible actions$/i.test(f.label)) return f.value === "0" ? "None" : `At most ${f.value}`;
  if (/^until$/i.test(f.label)) {
    const d = new Date(f.value);
    return Number.isNaN(d.getTime()) ? f.value : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  }
  return f.value;
}

function Heading({ children }: { children: ReactNode }) {
  return <p className="mb-1.5 text-micro font-medium uppercase tracking-wide text-muted-foreground">{children}</p>;
}

/** A new version of an earlier request: its number, what the person asked, what is different. */
export function RevisionSummary({ request }: { request: ApprovalRequest }) {
  const revision = request.preview?.revision;
  if (!revision) return null;
  return (
    <section aria-label={`Version ${revision.number}`} className="space-y-2 rounded-card border border-primary/30 bg-primary/5 px-3 py-2.5" data-testid="approval-revision">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
        <span className="font-semibold text-foreground">Version {revision.number}</span>
        <span className="text-muted-foreground">takes the place of the earlier one</span>
      </p>
      {revision.asked && (
        <p className="text-sm text-foreground/90"><span className="text-muted-foreground">You asked:</span> «{revision.asked}»</p>
      )}
      {!!revision.changes?.length && (
        <dl className="space-y-1.5 text-xs" data-testid="approval-revision-changes">
          {revision.changes.map((c) => (
            <div key={c.label}>
              <dt className="text-muted-foreground">{label(c.label)}</dt>
              <dd className="min-w-0 whitespace-pre-wrap break-words">
                {c.before !== undefined && <del className="text-muted-foreground">{c.before}</del>}
                {c.before !== undefined && c.after !== undefined && <span aria-hidden className="text-muted-foreground"> → </span>}
                {c.after !== undefined ? <ins className="font-medium text-foreground no-underline">{c.after}</ins> : <span className="text-muted-foreground"> (removed)</span>}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

/** What the agent wants to do: the words it would send, the details that matter, why it asks; the raw call folded. */
export function ActionPreview({ request }: { request: ApprovalRequest }) {
  const face = useAgentFace(request.origin?.agent);
  // what the person asked is in the version's own block
  const fields: Field[] = (request.preview?.fields ?? []).filter((f) => !(request.preview?.revision && f.label === REVISION_FIELD));
  const intent = request.kind === "intent";
  const why = plainAskReason(request.decision?.reason);
  // a plan: what it will show (the message, the price…), its limits, how it proves it is done
  const shown = intent ? fields.filter((f) => MUST_SHOW.test(f.label)) : fields;
  const proof = intent ? fields.find((f) => /^proof$/i.test(f.label)) : undefined;
  const limits = intent ? fields.filter((f) => !MUST_SHOW.test(f.label) && f !== proof) : [];
  // the longest free text (a message, a body) reads as a quote; the other fields as label → value
  const quote = quoteOf(shown);
  const details = shown.filter((f) => f !== quote);
  return (
    <div className="space-y-3">
      <RevisionSummary request={request} />
      {request.preview?.summary && <p className="text-sm leading-relaxed text-foreground/90">{request.preview.summary}</p>}
      {quote && (
        <figure className="space-y-1" data-testid="action-quote">
          <figcaption className="text-micro font-medium uppercase tracking-wide text-muted-foreground">{label(quote.label)}</figcaption>
          <blockquote className="relative rounded-card border border-border/40 bg-muted/30 px-4 py-3 text-sm leading-relaxed text-foreground before:absolute before:inset-y-3 before:left-0 before:w-1 before:rounded-pill before:bg-primary/60">
            <p className="whitespace-pre-wrap break-words">{quote.value}</p>
          </blockquote>
        </figure>
      )}
      {details.length > 0 && (
        <div className="rounded-card border border-border/40 bg-background/40 px-3 py-2.5" data-testid="action-facts">
          <FieldList fields={details} agentLabel={face.label} />
        </div>
      )}
      {limits.length > 0 && (
        <div data-testid="intent-limits">
          <Heading>Within these limits</Heading>
          <FieldList fields={limits.map((f) => ({ label: f.label, value: scopeValue(f) }))} agentLabel={face.label} />
        </div>
      )}
      {proof && (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground" data-testid="intent-proof">
          <ListChecks className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" aria-hidden />
          <span><span className="font-medium text-foreground/80">How it proves it’s done:</span> {proof.value}</span>
        </p>
      )}
      {why && (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden />
          <span><span className="font-medium text-foreground/80">Why it asks:</span> {why}</span>
        </p>
      )}
      {(request.preview?.tool || fields.length > 0) && (
        <Collapsible>
          <CollapsibleTrigger className="group flex items-center gap-1 text-micro text-muted-foreground hover:text-foreground">
            Technical details <ChevronDown className="h-3 w-3 transition-transform group-data-[state=open]:rotate-180" />
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-2">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-card border border-border/40 bg-muted/20 px-3 py-2 text-xs">
              {request.preview?.tool && (<><dt className="text-muted-foreground">Tool</dt><dd className="font-mono text-micro">{request.preview.tool}</dd></>)}
              {request.origin?.agent && (<><dt className="text-muted-foreground">Agent</dt><dd className="font-mono text-micro">{request.origin.agent}</dd></>)}
              {fields.map((f) => (
                <div key={f.label} className="contents">
                  <dt className="text-muted-foreground">{f.label}</dt>
                  <dd className="min-w-0 whitespace-pre-wrap break-words font-mono text-micro text-foreground">{f.value}</dd>
                </div>
              ))}
              {request.decision?.reason && why !== request.decision.reason && (<><dt className="text-muted-foreground">Rule</dt><dd className="text-micro">{request.decision.reason}</dd></>)}
            </dl>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
}

/** Who asks: the agent's face, its name and title, and what it is waiting for. */
export function ActionAsker({ request, compact }: { request: ApprovalRequest; compact?: boolean }) {
  const face = useAgentFace(request.origin?.agent);
  const intent = request.kind === "intent";
  return (
    <div className="flex items-center gap-3">
      <span className="relative shrink-0">
        <AgentAvatar avatar={face.avatar} name={face.name ?? "Agent"} color={face.color} size={compact ? "md" : "lg"} fallbackVariant="circle" shape="circle" />
        {request.status === "pending" && (
          <span className="absolute -right-0.5 -top-0.5 flex size-3" aria-hidden>
            <span className="absolute inline-flex size-full animate-ping rounded-pill bg-warning/60" />
            <span className="relative inline-flex size-3 rounded-pill border-2 border-card bg-warning" />
          </span>
        )}
      </span>
      <div className="min-w-0">
        <p className="truncate text-sm font-semibold text-foreground">
          {face.name ?? "An agent"}{face.title && <span className="font-normal text-muted-foreground"> · {face.title}</span>}
        </p>
        <p className="text-micro font-medium uppercase tracking-wide text-warning">{request.status === "pending" ? (intent ? "A plan to approve" : "Needs your OK") : intent ? "A proposed plan" : "Asked your OK"}</p>
      </div>
    </div>
  );
}

type Mode = "idle" | "edit" | "revise" | "no" | "steps";

/** An intent's steps (composite intent): the person may leave some out before approving. */
function intentSteps(request: ApprovalRequest): Array<{ id: string; goal: string }> {
  if (request.kind !== "intent") return [];
  const steps = (request.payload as { steps?: unknown } | null)?.steps;
  return Array.isArray(steps) ? steps.filter((x): x is { id: string; goal: string } => !!x && typeof x.id === "string" && typeof x.goal === "string") : [];
}

/** The answers: once, always for this tool, with edits (the arguments as JSON), ask for changes (in words), no (with a note). */
export function ActionAnswers({ request, onResolved, compact }: { request: ApprovalRequest; onResolved?: () => void; compact?: boolean }) {
  const { client } = usePolpo();
  const face = useAgentFace(request.origin?.agent);
  const [mode, setMode] = useState<Mode>("idle");
  const [busy, setBusy] = useState<string | null>(null);
  const [edited, setEdited] = useState(() => JSON.stringify(request.preview?.args ?? {}, null, 2));
  const [note, setNote] = useState("");
  const [changes, setChanges] = useState("");
  const answers = request.answers ?? ["once", "always", "edit", "no"];
  const steps = intentSteps(request);
  const [kept, setKept] = useState<Set<string>>(() => new Set(steps.map((x) => x.id)));

  const run = async (key: string, work: () => Promise<unknown>, done: string) => {
    setBusy(key);
    try {
      await work();
      toast.success(done);
      onResolved?.();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const approve = (answer: "once" | "always") => run(answer, () => client.approveRequest(request.id, { resolvedBy: "ui-operator", answer }), answer === "always" ? "Approved — allowed from now on" : "Approved");
  const saveEdit = () => {
    let args: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(edited);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("The arguments must be a JSON object");
      args = parsed as Record<string, unknown>;
    } catch (e) {
      toast.error(`Not valid: ${(e as Error).message}`);
      return;
    }
    void run("edit", () => client.approveRequest(request.id, { resolvedBy: "ui-operator", answer: "edit", editedArgs: args }), "Approved with your changes");
  };
  const approveSteps = () => {
    const skip = steps.filter((x) => !kept.has(x.id)).map((x) => x.id);
    if (skip.length === steps.length) { toast.error("Keep at least one step, or answer No"); return; }
    void run("steps", () => client.approveRequest(request.id, { resolvedBy: "ui-operator", answer: "edit", editedArgs: { skip } }), skip.length ? "Approved without the steps you left out" : "Approved");
  };
  const askChanges = () => {
    const text = changes.trim();
    if (!text) { toast.error("Write what to change"); return; }
    void run("revise", () => client.requestApprovalChanges(request.id, text, "ui-operator"), `${face.name ?? "The agent"} is working on a new version`);
  };
  const refuse = () => run("no", () => client.rejectRequest(request.id, note.trim() || "No", "ui-operator"), "Refused: the agent is told");

  const spin = (key: string) => (busy === key ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null);
  const size = compact ? "sm" : "default";

  if (mode === "edit") {
    return (
      <div className="space-y-2">
        <Textarea value={edited} onChange={(e) => setEdited(e.target.value)} rows={Math.min(12, Math.max(4, edited.split("\n").length))} className="font-mono text-micro" aria-label="Arguments to run" />
        <div className="flex flex-wrap gap-2">
          <Button size={size} onClick={saveEdit} disabled={!!busy}>{spin("edit") ?? <Check className="h-3.5 w-3.5" />} Run with these</Button>
          <Button size={size} variant="ghost" onClick={() => setMode("idle")} disabled={!!busy}>Back</Button>
        </div>
      </div>
    );
  }
  if (mode === "steps") {
    return (
      <div className="space-y-2">
        <ul className="space-y-1">
          {steps.map((x, n) => (
            <li key={x.id}>
              <label className="flex items-start gap-2 text-xs">
                <input type="checkbox" className="mt-0.5" checked={kept.has(x.id)} aria-label={`Step ${n + 1}: ${x.goal}`}
                  onChange={(e) => setKept((cur) => { const next = new Set(cur); if (e.target.checked) next.add(x.id); else next.delete(x.id); return next; })} />
                <span><span className="text-muted-foreground">Step {n + 1}.</span> {x.goal}</span>
              </label>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap gap-2">
          <Button size={size} onClick={approveSteps} disabled={!!busy}>{spin("steps") ?? <Check className="h-3.5 w-3.5" />} Approve these steps</Button>
          <Button size={size} variant="ghost" onClick={() => setMode("idle")} disabled={!!busy}>Back</Button>
        </div>
      </div>
    );
  }
  if (mode === "revise") {
    return (
      <div className="space-y-2">
        <Textarea value={changes} onChange={(e) => setChanges(e.target.value)} rows={3} autoFocus className="text-sm"
          placeholder="What to change, e.g. offer 89 € instead of 109 €, and ask for a phone call" aria-label="What to change"
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); askChanges(); } }} />
        <p className="text-micro text-muted-foreground">Nothing runs. {face.name ?? "The agent"} comes back with a new version that takes this one’s place.</p>
        <div className="flex flex-wrap gap-2">
          <Button size={size} onClick={askChanges} disabled={!!busy}>{spin("revise") ?? <MessageSquareReply className="h-3.5 w-3.5" />} Send</Button>
          <Button size={size} variant="ghost" onClick={() => setMode("idle")} disabled={!!busy}>Back</Button>
        </div>
      </div>
    );
  }
  if (mode === "no") {
    return (
      <div className="space-y-2">
        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why not (optional)" aria-label="Note for the agent"
          onKeyDown={(e) => { if (e.key === "Enter") void refuse(); }} autoFocus />
        <div className="flex flex-wrap gap-2">
          <Button size={size} variant="destructive" onClick={() => void refuse()} disabled={!!busy}>{spin("no") ?? <X className="h-3.5 w-3.5" />} Don't do it</Button>
          <Button size={size} variant="ghost" onClick={() => setMode("idle")} disabled={!!busy}>Back</Button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap gap-2">
      {answers.includes("once") && <Button size={size} onClick={() => void approve("once")} disabled={!!busy}>{spin("once") ?? <Check className="h-3.5 w-3.5" />} Approve</Button>}
      {answers.includes("no") && <Button size={size} variant="outline" onClick={() => setMode("revise")} disabled={!!busy}><MessageSquareReply className="h-3.5 w-3.5" /> Ask for changes</Button>}
      {answers.includes("always") && (
        <Button size={size} variant="outline" onClick={() => void approve("always")} disabled={!!busy} title={`Let ${face.name ?? "the agent"} do this without asking from now on`}>
          {spin("always") ?? <InfinityIcon className="h-3.5 w-3.5" />} Always
        </Button>
      )}
      {answers.includes("edit") && steps.length > 1 && (
        <Button size={size} variant="outline" onClick={() => setMode("steps")} disabled={!!busy}><ListChecks className="h-3.5 w-3.5" /> Choose steps</Button>
      )}
      {answers.includes("edit") && request.preview?.args !== undefined && (
        <Button size={size} variant="outline" onClick={() => setMode("edit")} disabled={!!busy}><Pencil className="h-3.5 w-3.5" /> Edit</Button>
      )}
      {answers.includes("no") && <Button size={size} variant="ghost" onClick={() => setMode("no")} disabled={!!busy}><X className="h-3.5 w-3.5" /> No</Button>}
    </div>
  );
}

/** The card in the chat that asked: under the agent's reply. */
export function ChatApprovalCard({ request, onResolved }: { request: ApprovalRequest; onResolved?: () => void }) {
  const headline = useActionHeadline(request);
  return (
    <Card className="mt-3 gap-0 overflow-hidden border-warning/30 bg-card/90 py-0 shadow-card ring-1 ring-warning/15" data-testid="chat-approval-card" aria-label={headline}>
      <div className="h-1 bg-gradient-to-r from-warning/70 via-primary/50 to-transparent" aria-hidden />
      <CardContent className="space-y-3 p-4">
        <ActionAsker request={request} compact />
        <h4 className="text-body font-semibold leading-snug text-foreground">{headline}</h4>
        <ActionPreview request={request} />
        <ActionAnswers request={request} onResolved={onResolved} compact />
      </CardContent>
    </Card>
  );
}

/** The line in a chat where an approval's answer was given back to the agent (instead of a bubble). */
export function ApprovalNoticeLine({ notice, ts }: { notice: { approved: boolean; revise?: boolean; text: string }; ts?: string }) {
  const Icon = notice.revise ? MessageSquareReply : notice.approved ? Check : X;
  return (
    <div className="w-full px-4 py-1.5" data-testid="approval-notice">
      <div className="mx-auto flex max-w-3xl justify-center">
        <span className={cn("inline-flex items-center gap-1.5 rounded-pill border border-border/40 bg-muted/30 px-2.5 py-0.5 text-micro",
          notice.approved ? "text-success" : "text-muted-foreground")}
          title={ts ? new Date(ts).toLocaleString() : undefined}>
          <Icon className="h-3 w-3" aria-hidden />
          {notice.text}
        </span>
      </div>
    </div>
  );
}
