import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

const FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];

function useReducedMotion(): boolean {
  const [reduced] = useState(() => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  return reduced;
}

/**
 * "✻ Working… 12s": one quiet line while the agent works — a turning star, the verb shimmering,
 * the seconds once it takes a while. No box, no spinner ring.
 */
export function WorkingIndicator({ label = "Working…", className }: { label?: string; className?: string }) {
  const reduced = useReducedMotion();
  const [started] = useState(() => Date.now());
  const [frame, setFrame] = useState(0);
  const [now, setNow] = useState(started);
  useEffect(() => {
    const spin = reduced ? undefined : window.setInterval(() => setFrame((f) => (f + 1) % FRAMES.length), 120);
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => { if (spin) window.clearInterval(spin); window.clearInterval(tick); };
  }, [reduced]);
  const seconds = Math.floor((now - started) / 1000);
  return (
    <div className={cn("flex items-center gap-2 text-small text-muted-foreground", className)} data-testid="working-indicator" role="status" aria-live="polite">
      <span className="inline-block w-3 text-center text-primary" aria-hidden>{reduced ? "✻" : FRAMES[frame]}</span>
      <span className="text-shimmer">{label}</span>
      {seconds >= 3 && <span className="text-caption text-muted-foreground/70 tabular-nums">{seconds}s</span>}
    </div>
  );
}
