/**
 * An agent without a picture: its jelly creature (src/lib/jelly.ts), alive. It wobbles, squashes,
 * leans, hops now and then, blinks and glances; while the agent works it bounces. Still when the
 * person asks for reduced motion. One clock moves them all, only those on screen, 30 times a second
 * (15 the smallest): a list of agents costs little.
 */
import { memo, useEffect, useMemo, useRef } from "react";
import { JELLY_STILL, jellyClock, jellyFrame, jellyLook, jellyMotion } from "@/lib/jelly";
import { cn } from "@/lib/utils";

interface Mover {
  move: (time: number) => void;
  /** Every other tick is enough: too small to tell. */
  slow: boolean;
}

const movers = new Map<Element, Mover>();
const onScreen = new Set<Element>();
let frame = 0;
let last = 0;
let ticks = 0;

function tick(now: number) {
  frame = onScreen.size > 0 ? requestAnimationFrame(tick) : 0;
  if (now - last < 32) return;
  last = now;
  ticks += 1;
  const time = jellyClock();
  for (const el of onScreen) {
    const mover = movers.get(el);
    if (mover && !(mover.slow && ticks % 2)) mover.move(time);
  }
}

let observer: IntersectionObserver | undefined;

function follow(el: Element, mover: Mover): () => void {
  // no observer (old browsers, tests): it stays still
  if (typeof IntersectionObserver === "undefined") return () => {};
  observer ??= new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) onScreen.add(e.target);
      else onScreen.delete(e.target);
    }
    if (onScreen.size > 0 && !frame) frame = requestAnimationFrame(tick);
  });
  movers.set(el, mover);
  observer.observe(el);
  return () => {
    observer?.unobserve(el);
    movers.delete(el);
    onScreen.delete(el);
  };
}

export const JellyAvatar = memo(function JellyAvatar({ name, working = false, slow = false, className }: {
  /** The agent's technical name: it decides the shape and the eyes. */
  name: string;
  working?: boolean;
  slow?: boolean;
  /** Size and colour (text-agent-N). */
  className?: string;
}) {
  const box = useRef<SVGSVGElement>(null);
  const body = useRef<SVGPathElement>(null);
  const eyes = useRef<SVGPathElement>(null);
  const look = useMemo(() => jellyLook(name), [name]);
  const still = useMemo(() => jellyFrame(look.shape, look.eyes, JELLY_STILL), [look]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const draw = (f: { body: string; eyes: string }) => {
      body.current?.setAttribute("d", f.body);
      eyes.current?.setAttribute("d", f.eyes);
    };
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    let stop: (() => void) | undefined;
    const apply = () => {
      stop?.();
      stop = undefined;
      if (calm?.matches) draw(still);
      else stop = follow(el, { slow, move: (time) => draw(jellyFrame(look.shape, look.eyes, jellyMotion(time, look.seed, working), time)) });
    };
    apply();
    calm?.addEventListener?.("change", apply);
    return () => { calm?.removeEventListener?.("change", apply); stop?.(); };
  }, [look, still, working, slow]);

  return (
    <svg ref={box} viewBox="0 0 100 100" aria-hidden className={cn("block shrink-0 overflow-visible", className)} data-testid="jelly-avatar" data-shape={look.shape}>
      <path ref={body} d={still.body} fill="currentColor" />
      {/* the eyes: the body's colour, four fifths darker */}
      <path ref={eyes} d={still.eyes} className="jelly-eyes" />
    </svg>
  );
});
