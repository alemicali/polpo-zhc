/**
 * Settings → Engines → Migrations: (1) the provider keys this server read from its environment and
 * its OAuth sign-ins into the vault's application sections ($gateways, $oauth); (2) clone agents
 * (nina-ds, kimi-k3…) into profiles of their base agent. Each first runs a dry run and shows the
 * plan; "Apply" (after a confirmation) runs it for real. Nothing is ever applied on its own.
 */
import { useState } from "react";
import { ArrowRight, Eye, Loader2, Play } from "lucide-react";
import { toast } from "sonner";
import { usePolpo } from "@polpo-ai/react";
import type { CloneMigrationResult, SecretMigrationResult } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { profileSummary } from "@/lib/engines";
import { cn } from "@/lib/utils";

const STATUS_TONE: Record<string, string> = {
  moved: "border-success/30 text-success", migrated: "border-success/30 text-success", updated: "border-success/30 text-success",
  done: "text-muted-foreground", already: "text-muted-foreground",
  "would-move": "border-info/30 text-info", "would-update": "border-info/30 text-info", planned: "border-info/30 text-info",
  missing: "border-warning/30 text-warning", skipped: "border-warning/30 text-warning",
};

function StatusBadge({ status }: { status: string }) {
  return <Badge variant="outline" className={cn("text-micro font-normal", STATUS_TONE[status])}>{status}</Badge>;
}

type Kind = "secrets" | "clones";

export function EngineMigrations() {
  const { client } = usePolpo();
  const [secrets, setSecrets] = useState<SecretMigrationResult | null>(null);
  const [clones, setClones] = useState<CloneMigrationResult | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Kind | null>(null);

  const run = async (kind: Kind, dryRun: boolean) => {
    setBusy(`${kind}-${dryRun ? "plan" : "apply"}`);
    try {
      if (kind === "secrets") {
        const r = await client.migrateProviderSecrets({ dryRun });
        setSecrets(r);
        if (!dryRun) toast.success(`${r.moved} secret${r.moved === 1 ? "" : "s"} moved into the vault`);
      } else {
        const r = await client.migrateCloneAgents({ dryRun });
        setClones(r);
        if (!dryRun) toast.success(`${r.steps.filter((s) => s.status === "migrated").length} clone agent(s) migrated`);
      }
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const canApply = (kind: Kind) => kind === "secrets"
    ? !!secrets?.dryRun && secrets.items.some((i) => i.status === "would-move" || i.status === "would-update")
    : !!clones?.dryRun && clones.steps.some((s) => s.status === "planned");

  const actions = (kind: Kind) => (
    <div className="flex gap-1">
      <Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={!!busy} onClick={() => void run(kind, true)} data-testid={`engine-migrate-${kind}-plan`}>
        {busy === `${kind}-plan` ? <Loader2 className="h-3 w-3 animate-spin" /> : <Eye className="h-3 w-3" />} Dry run
      </Button>
      <Button size="sm" className="h-7 px-2 text-xs" disabled={!!busy || !canApply(kind)} onClick={() => setConfirm(kind)} data-testid={`engine-migrate-${kind}-apply`}>
        {busy === `${kind}-apply` ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />} Apply
      </Button>
    </div>
  );

  return (
    <section className="space-y-3" data-testid="engine-migrations">
      <h2 className="text-h3 font-heading">Migrations</h2>

      <div className="space-y-2 rounded-lg border p-3 text-xs" data-testid="engine-migration-secrets">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">Provider secrets into the vault</span>
          <span className="text-muted-foreground">env keys → $gateways, OAuth sign-ins → $oauth (the env file and sign-ins stay as a fallback)</span>
          <div className="ml-auto">{actions("secrets")}</div>
        </div>
        {secrets && (
          secrets.items.length === 0 ? <p className="text-muted-foreground">Nothing to move.</p> : (
            <ul className="space-y-1" data-testid="engine-migration-secrets-plan">
              <li className="text-micro text-muted-foreground">{secrets.dryRun ? "Plan (dry run)" : "Applied"}</li>
              {secrets.items.map((i) => (
                <li key={`${i.kind}-${i.id}`} className="flex flex-wrap items-center gap-2" data-item={i.id}>
                  <Badge variant="secondary" className="text-micro">{i.kind}</Badge>
                  <span className="font-mono">{i.envVar ?? i.provider}</span>
                  {i.profiles !== undefined && <span className="text-muted-foreground">{i.profiles} sign-in(s)</span>}
                  <ArrowRight className="h-3 w-3 text-muted-foreground" />
                  <span className="font-mono">{i.target.owner} / {i.target.service}</span>
                  <StatusBadge status={i.status} />
                </li>
              ))}
            </ul>
          )
        )}
      </div>

      <div className="space-y-2 rounded-lg border p-3 text-xs" data-testid="engine-migration-clones">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">Clone agents into profiles</span>
          <span className="text-muted-foreground">each clone becomes a profile of its base agent; its open work moves there, the clone stays disabled</span>
          <div className="ml-auto">{actions("clones")}</div>
        </div>
        {clones && (
          clones.steps.length === 0 ? <p className="text-muted-foreground">No clone agents.</p> : (
            <ul className="space-y-2" data-testid="engine-migration-clones-plan">
              <li className="text-micro text-muted-foreground">{clones.dryRun ? "Plan (dry run)" : "Applied"}</li>
              {clones.steps.map((s) => (
                <li key={s.clone} className="space-y-0.5 rounded-md border border-border/40 p-2" data-step={s.clone}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono">{s.clone}</span>
                    <ArrowRight className="h-3 w-3 text-muted-foreground" />
                    <span className="font-mono">{s.base}</span>
                    <span className="text-muted-foreground">profile <span className="font-mono">{s.profile}</span></span>
                    <StatusBadge status={s.status} />
                  </div>
                  {s.definition && <p className="text-muted-foreground" data-testid="engine-migration-definition">{profileSummary(s.definition)}</p>}
                  <p className="text-muted-foreground">{s.tasks.length} open task(s) · {s.missions.length} mission(s){s.gateways.length ? ` · adopts ${s.gateways.join(", ")}` : ""}</p>
                  {s.reason && <p className="text-muted-foreground">{s.reason}</p>}
                  {s.warnings.map((w) => <p key={w} className="text-warning">{w}</p>)}
                </li>
              ))}
            </ul>
          )
        )}
      </div>

      <ConfirmDialog
        open={!!confirm}
        onOpenChange={(o) => { if (!o) setConfirm(null); }}
        title={confirm === "secrets" ? "Move the provider secrets into the vault?" : "Migrate the clone agents?"}
        description={confirm === "secrets"
          ? "The plan above is applied: env keys and OAuth sign-ins are copied into the vault. Nothing is deleted."
          : "The plan above is applied: profiles are created, open tasks and missions move to the base agents, the clones are disabled. Nothing is deleted."}
        confirmLabel="Apply"
        loading={!!busy}
        onConfirm={() => { const k = confirm; setConfirm(null); if (k) void run(k, false); }}
      />
    </section>
  );
}
