/**
 * What keeps the creatures alive (the agents' jellies, Polpo's Otto): one clock moves them all, only
 * those on screen, 30 times a second (15 the smallest), so a page full of them costs little. They
 * stay still when the person asks for reduced motion.
 */
import { useEffect, type RefObject } from "react";

/** The iPhone app's clock (seconds since 2001): a creature is at the same point of its loop everywhere. */
export const creatureClock = () => Date.now() / 1000 - 978_307_200;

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
  const time = creatureClock();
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

/** Draw the creature in `box` at each tick with `move(time)`, or once with `rest()`. Both must be stable. */
export function useCreature(box: RefObject<Element | null>, move: (time: number) => void, rest: () => void, slow: boolean): void {
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    let stop: (() => void) | undefined;
    const apply = () => {
      stop?.();
      stop = undefined;
      if (calm?.matches) rest();
      else stop = follow(el, { slow, move });
    };
    apply();
    calm?.addEventListener?.("change", apply);
    return () => { calm?.removeEventListener?.("change", apply); stop?.(); };
  }, [box, move, rest, slow]);
}
