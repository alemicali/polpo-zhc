/**
 * The map's scale option: show real companies as circles around the instance (one agent = one
 * person) and try "what if I had N more agents". Kept inside the view (no portal) so it works in
 * full screen too.
 */
import { useEffect, useRef, useState } from "react";
import { Building2, ChevronLeft, ChevronRight, Play, Scaling, X } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { SCALE_REFS, describeScale, formatPeople, formatRatio, isMonoLogo, logoUrl, tourSteps, type ScaleRef, type ScaleState } from "./company-scale";

/** A company's mark (mono marks invert in dark mode), or a building for the size classes. */
function CompanyMark({ id, className }: { id: string; className?: string }) {
  const url = logoUrl(id);
  if (!url) return <Building2 className={cn("text-muted-foreground", className)} />;
  return <img src={url} alt="" className={cn("object-contain", isMonoLogo(id) && "dark:invert", className)} />;
}

/**
 * The tour of the scale: the camera flies out circle by circle while a caption says how many times
 * your team each company is.
 */
export function ScaleTour({ step, mine, onStep, onClose }: { step: number; mine: number; onStep: (i: number) => void; onClose: () => void }) {
  const steps = tourSteps(mine);
  const cur = steps[step]; if (!cur) return null;
  const k = cur.people / Math.max(1, mine);
  return (
    <div className="absolute bottom-12 left-1/2 z-20 flex w-[min(34rem,calc(100%-2rem))] -translate-x-1/2 items-center gap-3 rounded-lg border bg-popover/95 p-3 shadow-raised backdrop-blur-surface" data-testid="scale-tour">
      {cur.id === "you" ? <Scaling className="h-9 w-9 shrink-0 text-primary" /> : <CompanyMark id={cur.id} className="h-9 w-9 shrink-0" />}
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-semibold">{cur.name}</div>
        <div className="truncate text-xs text-muted-foreground">
          {cur.id === "you" ? `${formatPeople(cur.people)} agents: your circle` : `${formatPeople(cur.people)} people · ${k >= 1 ? `${formatRatio(cur.people, mine).slice(1)} times your team` : `${formatRatio(cur.people, mine).slice(1)} times smaller than your team`}`}
        </div>
        <div className="mt-1.5 h-1 overflow-hidden rounded-pill bg-muted">
          <div className="h-full rounded-pill bg-primary transition-all duration-700" style={{ width: `${((step + 1) / steps.length) * 100}%` }} />
        </div>
      </div>
      {cur.id !== "you" && <span className="shrink-0 text-2xl font-bold tabular-nums text-primary">{formatRatio(cur.people, mine)}</span>}
      <div className="flex shrink-0 items-center">
        <button type="button" onClick={() => onStep(Math.max(0, step - 1))} disabled={step === 0} aria-label="Previous" className="rounded-pill p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"><ChevronLeft className="h-4 w-4" /></button>
        <button type="button" onClick={() => onStep(Math.min(steps.length - 1, step + 1))} disabled={step === steps.length - 1} aria-label="Next" className="rounded-pill p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"><ChevronRight className="h-4 w-4" /></button>
        <button type="button" onClick={onClose} aria-label="Stop the tour" className="rounded-pill p-1 text-muted-foreground hover:bg-accent hover:text-foreground"><X className="h-4 w-4" /></button>
      </div>
    </div>
  );
}

const PRESETS = [100, 1_000, 10_000, 100_000, 1_000_000];

export function WorldScale({ value, onChange, mine, onShow, onTour }: {
  value: ScaleState;
  onChange: (s: ScaleState) => void;
  /** The instance's agents. */
  mine: number;
  /** Back the camera off to see the circle of n people. */
  onShow: (n: number) => void;
  /** Fly out circle by circle, from you to the biggest. */
  onTour: () => void;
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

          <button type="button" onClick={() => { setOpen(false); onTour(); }}
            className="flex items-center justify-center gap-1.5 rounded-md border border-primary/40 bg-primary/10 px-2 py-1.5 font-medium text-primary hover:bg-primary/15">
            <Play className="h-3.5 w-3.5" />Play the scale: from you to Walmart
          </button>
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
            <div className="flex max-h-56 flex-col overflow-y-auto">
              {[...SCALE_REFS].reverse().map((r) => <RefRow key={r.id} r={r} n={n} onShow={onShow} />)}
            </div>
            <p className="text-muted-foreground">The bars are on a log scale (each step is ×10); ×N is how many times your {formatPeople(n)} agents. Click a company to fly out to its circle. Headcounts: latest public figures (filings 2025–26); size classes from the EU definition.</p>
          </div>
        </div>
      )}
    </div>
  );
}

/** log10 of the biggest reference: the bars' full width. */
const MAX_LOG = Math.log10(Math.max(...SCALE_REFS.map((r) => r.people)));

function RefRow({ r, n, onShow }: { r: ScaleRef; n: number; onShow: (n: number) => void }) {
  const done = r.people <= n;
  return (
    <button type="button" onClick={() => onShow(r.people)} title={`${r.source} · ${r.asOf}`}
      className="flex items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-accent">
      <CompanyMark id={r.id} className="h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1">
        <span className={cn("flex items-center gap-2", done && "text-primary")}>
          <span className="min-w-0 flex-1 truncate">{r.name}</span>
          <span className="tabular-nums text-muted-foreground">{formatPeople(r.people)}</span>
        </span>
        <span className="mt-0.5 block h-1 rounded-pill bg-muted">
          <span className={cn("block h-full rounded-pill", done ? "bg-primary" : "bg-chart-4")} style={{ width: `${Math.max(3, (Math.log10(r.people) / MAX_LOG) * 100)}%` }} />
        </span>
      </span>
      <span className="w-16 text-right font-medium tabular-nums">{done ? "✓" : formatRatio(r.people, n)}</span>
    </button>
  );
}
