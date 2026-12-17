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
import { toast } from "sonner";
import { Check, Infinity as InfinityIcon, ListChecks, MessageSquare, Pencil, ShieldQuestion, X, FileText, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { approvalOriginLink } from "@/lib/approvals";
import { cn } from "@/lib/utils";

/** Where it was asked: a link to the chat or the task. */
export function ActionOrigin({ request, className }: { request: ApprovalRequest; className?: string }) {
  const link = approvalOriginLink(request);
  if (!link) return null;
  const Icon = link.kind === "chat" ? MessageSquare : FileText;
  return (
    <Link to={link.to} className={cn("inline-flex min-w-0 items-center gap-1 text-micro text-muted-foreground hover:text-foreground hover:underline", className)}>
      <Icon className="h-2.5 w-2.5 shrink-0" aria-hidden />
      <span className="truncate">{link.label}</span>
    </Link>
  );
}

/** What the agent wants to do: the tool, its arguments (secrets hidden) and why it asks. */
export function ActionPreview({ request }: { request: ApprovalRequest }) {
  const fields = request.preview?.fields ?? [];
  return (
    <div className="space-y-2">
      {request.preview?.summary && <p className="text-sm text-foreground/90">{request.preview.summary}</p>}
      {fields.length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-card border border-border/40 bg-muted/20 px-3 py-2 text-xs">
          {fields.map((f) => (
            <div key={f.label} className="contents">
              <dt className="text-muted-foreground">{f.label}</dt>
              <dd className="min-w-0 whitespace-pre-wrap break-words font-mono text-micro text-foreground">{f.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {request.decision?.reason && (
        <p className="flex items-start gap-1.5 text-micro text-muted-foreground">
          <ShieldQuestion className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
          <span>Why it asks: {request.decision.reason}</span>
        </p>
      )}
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
        <Button size={size} variant="outline" onClick={() => void approve("always")} disabled={!!busy} title={`Let ${request.origin?.agent ?? "the agent"} use ${request.preview?.tool ?? "this tool"} without asking from now on`}>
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

/** The card in the chat that asked: compact, under the agent's reply. */
export function ChatApprovalCard({ request, onResolved }: { request: ApprovalRequest; onResolved?: () => void }) {
  return (
    <Card className="mt-3 gap-0 border-border/40 bg-card/80 py-0 ring-1 ring-warning/20" data-testid="chat-approval-card" aria-label={request.preview?.title ?? request.gateName}>
      <CardContent className="space-y-3 p-3">
        <div className="flex items-start gap-2">
          <ShieldQuestion className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
          <div className="min-w-0">
            <p className="text-micro text-muted-foreground">{request.kind === "intent" ? "A plan to approve" : "Needs your OK"}</p>
            <h4 className="text-sm font-semibold leading-snug text-foreground">{request.preview?.title ?? request.gateName}</h4>
          </div>
        </div>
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
