/**
 * The map's scale option: show real companies as circles around the instance (one agent = one
 * person) and try "what if I had N more agents". Kept inside the view (no portal) so it works in
 * full screen too.
 */
import { useEffect, useRef, useState } from "react";
import { Scaling } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { SCALE_REFS, describeScale, formatPeople, type ScaleState } from "./company-scale";

const PRESETS = [100, 1_000, 10_000, 100_000, 1_000_000];

export function WorldScale({ value, onChange, mine, onShow }: {
  value: ScaleState;
  onChange: (s: ScaleState) => void;
  /** The instance's agents. */
  mine: number;
  /** Back the camera off to see the circle of n people. */
  onShow: (n: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!boxRef.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [open]);

  const n = Math.max(1, mine) + value.extra;
  const set = (patch: Partial<ScaleState>) => onChange({ ...value, ...patch });

  return (
    <div ref={boxRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title="Compare with real companies"
        className={cn(
          "flex h-7 items-center gap-1.5 rounded-pill border bg-card/90 px-2.5 text-xs backdrop-blur-surface transition-colors hover:bg-accent",
          value.on ? "text-primary" : "text-muted-foreground",
        )}
      >
        <Scaling className="h-3.5 w-3.5" />Scale
      </button>
      {open && (
        <div className="absolute right-0 top-9 z-30 flex w-80 flex-col gap-3 rounded-lg border bg-popover/95 p-3 text-xs shadow-raised backdrop-blur-surface">
          <label className="flex items-center justify-between gap-3">
            <span>
              <span className="block font-medium">Compare with companies</span>
              <span className="text-muted-foreground">Circles as big as their headcount, one agent = one person</span>
            </span>
            <Switch checked={value.on} onCheckedChange={(on) => { set({ on }); if (on) onShow(n); }} />
          </label>

          <div className={cn("flex flex-col gap-2", !value.on && "pointer-events-none opacity-50")}>
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">What if you add</span>
              <span className="flex items-center gap-1">
                <input
                  type="number" min={0} max={10_000_000} step={100} inputMode="numeric"
                  value={value.extra || ""}
                  placeholder="0"
                  onChange={(e) => set({ extra: Math.max(0, Math.min(10_000_000, Math.round(Number(e.target.value) || 0))) })}
                  aria-label="Agents to add"
                  className="h-7 w-24 rounded-md border bg-background px-2 text-right tabular-nums outline-none focus:ring-1 focus:ring-ring"
                />
                <span className="text-muted-foreground">agents</span>
              </span>
            </div>
            <div className="flex flex-wrap gap-1">
              {PRESETS.map((p) => (
                <button key={p} type="button" onClick={() => { set({ extra: p }); onShow(Math.max(1, mine) + p); }}
                  className={cn("rounded-pill border px-2 py-0.5 tabular-nums transition-colors hover:bg-accent", value.extra === p && "border-primary text-primary")}>
                  +{formatPeople(p)}
                </button>
              ))}
              {value.extra > 0 && <button type="button" onClick={() => set({ extra: 0 })} className="rounded-pill px-2 py-0.5 text-muted-foreground hover:text-foreground">clear</button>}
            </div>
            <p className="rounded-md bg-muted/60 p-2">
              <span className="font-medium tabular-nums">{formatPeople(mine)} agents</span> today: {describeScale(Math.max(1, mine))}.
              {value.extra > 0 && <> With <span className="font-medium tabular-nums">+{formatPeople(value.extra)}</span>: <span className="font-medium tabular-nums">{formatPeople(n)}</span>, {describeScale(n)}.</>}
            </p>
            <div className="flex max-h-40 flex-col overflow-y-auto">
              {[...SCALE_REFS].reverse().map((r) => (
                <button key={r.id} type="button" onClick={() => onShow(r.people)} title={`${r.source} · ${r.asOf}`}
                  className={cn("flex items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-accent", r.people <= n && "text-primary")}>
                  <span className="min-w-0 flex-1 truncate">{r.name}</span>
                  <span className="tabular-nums text-muted-foreground">{formatPeople(r.people)}</span>
                  <span className="w-12 text-right tabular-nums text-muted-foreground">{r.people >= n ? `×${(r.people / n).toFixed(r.people / n < 10 ? 1 : 0)}` : "✓"}</span>
                </button>
              ))}
            </div>
            <p className="text-muted-foreground">Click a company to fly out to its circle. Headcounts: latest public figures (filings 2025–26); size classes from the EU definition.</p>
          </div>
        </div>
      )}
    </div>
  );
}
