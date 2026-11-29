/**
 * What changed between two sides of a computer image (versions, the draft, production): name and
 * description, per layer the packages added, removed and changed (a new version pin, a new note)
 * and the steps added, removed or with a new note. Colours from the tokens only.
 */
import { GitCompare } from "lucide-react";
import type { ComputerImageDiff, ComputerImageLayer } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { LAYER_LABELS } from "@/lib/computer-images";

const TONE = {
  added: "text-success border-success/30 bg-success/10",
  removed: "text-destructive border-destructive/30 bg-destructive/10",
  changed: "text-warning border-warning/30 bg-warning/10",
} as const;

function Row({ kind, title, detail }: { kind: keyof typeof TONE; title: string; detail?: string }) {
  return (
    <li className="flex min-w-0 items-start gap-2 px-3 py-1.5" data-change={kind}>
      <Badge variant="outline" className={cn("shrink-0 text-micro", TONE[kind])}>{kind === "added" ? "Added" : kind === "removed" ? "Removed" : "Changed"}</Badge>
      <span className="flex min-w-0 flex-col">
        <span className="break-all font-mono text-xs">{title}</span>
        {detail && <span className="text-caption text-muted-foreground">{detail}</span>}
      </span>
    </li>
  );
}

export function ComputerImageDiffView({ diff }: { diff: ComputerImageDiff }) {
  const layers = (Object.keys(LAYER_LABELS) as ComputerImageLayer[]).filter((l) => {
    const x = diff.layers[l];
    return x.added.length || x.removed.length || x.changed.length;
  });
  return (
    <section aria-label={`Changes from ${diff.from} to ${diff.to}`} className="rounded-lg border border-border/40 bg-card/80" data-testid="image-diff">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/40 px-4 py-2">
        <GitCompare className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-mono text-xs font-medium">{diff.from} → {diff.to}</span>
        <span className="text-caption text-muted-foreground">
          {diff.summary.added} added · {diff.summary.removed} removed · {diff.summary.changed} changed
        </span>
      </header>
      {diff.identical && !diff.base ? (
        <p className="px-4 py-6 text-center text-sm text-muted-foreground">The two sides are the same image</p>
      ) : (
        <div className="divide-y divide-border/40">
          {diff.fields.length > 0 && (
            <ul className="py-1" data-layer="fields">
              {diff.fields.map((f) => <Row key={f.field} kind="changed" title={f.field === "name" ? "Name" : "Description"} detail={`“${f.from}” → “${f.to}”`} />)}
            </ul>
          )}
          {layers.map((l) => {
            const x = diff.layers[l];
            const isPkg = l === "apt" || l === "pip" || l === "npm";
            return (
              <div key={l} className="py-1" data-layer={l}>
                <p className="px-3 pt-1 text-micro font-medium uppercase tracking-label text-muted-foreground">{LAYER_LABELS[l]}</p>
                <ul>
                  {x.added.map((it) => <Row key={`a-${"name" in it ? it.name : it.run}`} kind="added" title={"name" in it ? it.name : it.run} detail={it.why} />)}
                  {x.removed.map((it) => <Row key={`r-${"name" in it ? it.name : it.run}`} kind="removed" title={"name" in it ? it.name : it.run} detail={it.why} />)}
                  {x.changed.map((c) => {
                    const from = "name" in c.from ? c.from.name : c.from.run;
                    const to = "name" in c.to ? c.to.name : c.to.run;
                    const parts = [
                      isPkg && c.what.includes("version") ? `${from} → ${to}` : "",
                      c.what.includes("why") ? `why: “${c.from.why}” → “${c.to.why}”` : "",
                    ].filter(Boolean);
                    return <Row key={`c-${c.key}`} kind="changed" title={c.key} detail={parts.join(" · ")} />;
                  })}
                </ul>
              </div>
            );
          })}
          {diff.base && (
            <p className="px-4 py-2 text-caption text-muted-foreground">
              Polpo runner base: {diff.base.from ?? "?"} → {diff.base.to ?? "?"} (the always-included recipe changed between them)
            </p>
          )}
        </div>
      )}
    </section>
  );
}
