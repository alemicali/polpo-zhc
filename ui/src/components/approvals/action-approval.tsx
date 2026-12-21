/**
 * An agent's action waiting for a person (approval kind "action", docs/autonomy.md §4): what it
 * wants to do (preview fields), why it asks, where it was asked (the chat or the task) and the four
 * answers — once, always for this tool, with changes, no. Used in the chat that asked (the card
 * sits under the reply) and on the Approvals page.
 */
import { useState } from "react";
import { Link } from "react-router-dom";
import { usePolpo } from "@polpo-ai/react";
import type { ApprovalRequest } from "@polpo-ai/react";
import { plainAskReason } from "@polpo-ai/core/autonomy";
import { useActionHeadline, useAgentFace } from "@/hooks/use-agent-face";
import { toast } from "sonner";
import { Check, ChevronDown, Infinity as InfinityIcon, Info, ListChecks, MessageSquare, Paperclip, Pencil, X, FileText, Loader2 } from "lucide-react";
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

const TEXT_KEYS = /^(message|text|body|content|caption|prompt|note|reply|description|instructions?)$/i;
const AGENT_KEYS = /^(agent|agentName|to_agent)$/i;
const label = (k: string) => k.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
const isPath = (v: string) => /^\/?[\w.-]+(\/[\w .()'’-]+)+\.\w{2,5}$/.test(v.trim());
const baseName = (v: string) => v.trim().split("/").pop() ?? v;

/** What the agent wants to do: the words it would send, the details that matter, why it asks; the raw call folded. */
export function ActionPreview({ request }: { request: ApprovalRequest }) {
  const face = useAgentFace(request.origin?.agent);
  const fields = request.preview?.fields ?? [];
  // the longest free text (a message, a body) reads as a quote; the other fields as short facts
  const quote = fields.filter((f) => TEXT_KEYS.test(f.label) && f.value.length > 0).sort((a, b) => b.value.length - a.value.length)[0];
  const facts = fields.filter((f) => f !== quote).slice(0, 6);
  const why = plainAskReason(request.decision?.reason);
  return (
    <div className="space-y-3">
      {request.preview?.summary && <p className="text-sm leading-relaxed text-foreground/90">{request.preview.summary}</p>}
      {quote && (
        <blockquote className="relative rounded-card border border-border/40 bg-muted/30 px-4 py-3 text-sm leading-relaxed text-foreground before:absolute before:inset-y-3 before:left-0 before:w-1 before:rounded-pill before:bg-primary/60" data-testid="action-quote">
          <p className="line-clamp-6 whitespace-pre-wrap break-words">{quote.value}</p>
        </blockquote>
      )}
      {facts.length > 0 && (
        <div className="flex flex-wrap gap-1.5" data-testid="action-facts">
          {facts.map((f) => {
            const value = AGENT_KEYS.test(f.label) ? face.label(f.value) : isPath(f.value) ? baseName(f.value) : f.value;
            const Icon = isPath(f.value) ? Paperclip : null;
            return (
              <span key={f.label} className="inline-flex max-w-full items-center gap-1 rounded-pill border border-border/50 bg-background/60 px-2.5 py-0.5 text-xs" title={f.value}>
                {Icon && <Icon className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden />}
                <span className="text-muted-foreground">{label(f.label)}</span>
                <span className="truncate font-medium text-foreground">{value.length > 80 ? `${value.slice(0, 77)}…` : value}</span>
              </span>
            );
          })}
        </div>
      )}
      {why && (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden />
          <span><span className="font-medium text-foreground/80">Why it asks:</span> {why}</span>
        </p>
      )}
      {request.preview?.tool && (
        <Collapsible>
          <CollapsibleTrigger className="group flex items-center gap-1 text-micro text-muted-foreground hover:text-foreground">
            Technical details <ChevronDown className="h-3 w-3 transition-transform group-data-[state=open]:rotate-180" />
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-2">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-card border border-border/40 bg-muted/20 px-3 py-2 text-xs">
              <dt className="text-muted-foreground">Tool</dt><dd className="font-mono text-micro">{request.preview.tool}</dd>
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

type Mode = "idle" | "edit" | "no" | "steps";

/** An intent's steps (composite intent): the person may leave some out before approving. */
function intentSteps(request: ApprovalRequest): Array<{ id: string; goal: string }> {
  if (request.kind !== "intent") return [];
  const steps = (request.payload as { steps?: unknown } | null)?.steps;
  return Array.isArray(steps) ? steps.filter((x): x is { id: string; goal: string } => !!x && typeof x.id === "string" && typeof x.goal === "string") : [];
}

/** The answers: once, always for this tool, with changes (the arguments as JSON), no (with a note). */
export function ActionAnswers({ request, onResolved, compact }: { request: ApprovalRequest; onResolved?: () => void; compact?: boolean }) {
  const { client } = usePolpo();
  const face = useAgentFace(request.origin?.agent);
  const [mode, setMode] = useState<Mode>("idle");
  const [busy, setBusy] = useState<string | null>(null);
  const [edited, setEdited] = useState(() => JSON.stringify(request.preview?.args ?? {}, null, 2));
  const [note, setNote] = useState("");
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
  if (mode === "no") {
    return (
      <div className="space-y-2">
        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why not, or what to do instead (optional)" aria-label="Note for the agent"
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
export function ApprovalNoticeLine({ notice, ts }: { notice: { approved: boolean; text: string }; ts?: string }) {
  const Icon = notice.approved ? Check : X;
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
