/**
 * Otto, Polpo's octopus, as in the iPhone app (polpo-ios: PolpoDesign/Otto): the picture with the
 * eyelids and the mouth drawn over it, posed as a pure function of time. Of the app's states the web
 * has two: at rest, and at work. Coordinates are the art's pixels (512 × 512). Change both together.
 */
import { hopAt } from "@/lib/jelly";

export interface OttoPose {
  scaleX: number;
  scaleY: number;
  /** Share of the height, negative is up. */
  offsetY: number;
  /** Degrees. */
  rotation: number;
  /** How far the upper lids are down, 0…1. */
  lid: number;
  /** -1 frown … 1 smile. */
  mouth: number;
}

/** Still, eyes open: reduced motion, and the first paint. */
export const OTTO_STILL: OttoPose = { scaleX: 1, scaleY: 1, offsetY: 0, rotation: 0, lid: 0, mouth: 0.4 };

const TAU = Math.PI * 2;

function hash(x: number): number {
  const v = Math.sin(x * 12.9898 + 78.233) * 43758.5453;
  return v - Math.floor(v);
}

/** 70 ms down, 90 ms up. */
const blinkCurve = (x: number) => (x < 0 || x >= 0.16 ? 0 : x < 0.07 ? x / 0.07 : 1 - (x - 0.07) / 0.09);

/** One blink per ~4 s at a moment that looks random, a double one now and then. */
export function ottoBlink(t: number): number {
  const slot = 4.2;
  const index = Math.floor(t / slot);
  const local = t - index * slot - (0.4 + hash(index) * (slot - 1.2));
  const closed = blinkCurve(local);
  return hash(index * 7.31 + 3) > 0.78 ? Math.max(closed, blinkCurve(local - 0.3)) : closed;
}

export function ottoPose(t: number, working: boolean): OttoPose {
  const wave = (period: number, phase = 0) => Math.sin(TAU * (t / period + phase));
  const breathe = (w: number, amount: number) => ({ scaleY: 1 + amount * w, scaleX: 1 - amount * 0.5 * w });
  const blink = ottoBlink(t);
  if (working) {
    return { ...breathe(wave(0.9), 0.01), offsetY: -0.012 * Math.abs(wave(1.1)), rotation: 1.5 * wave(1.8), lid: Math.max(0.22, blink), mouth: 0 };
  }
  // alive at rest: breathes, sways, and hops now and then
  const breath = breathe(wave(2.8), 0.03);
  const jump = hopAt(t, 5.5);
  return {
    scaleY: breath.scaleY * (1 + jump.stretch),
    scaleX: breath.scaleX * (1 - jump.stretch * 0.8),
    offsetY: -0.012 * wave(4.8, 0.25) - 0.1 * jump.lift,
    rotation: 4 * wave(6.1),
    lid: blink,
    mouth: 0.4,
  };
}

/** The painted eyes, a little larger so a closed lid covers their edge. */
export const OTTO_EYES = [
  { x: 178, y: 217, width: 55, height: 83 },
  { x: 327, y: 215, width: 58, height: 84 },
] as const;
type Eye = (typeof OTTO_EYES)[number];

const n = (v: number) => v.toFixed(1);

/** The upper lid over an eye (clip it to the eye) and its lash line; empty while the eye is open. */
export function ottoLid(eye: Eye, closure: number): { lid: string; lash: string; lashOpacity: number } {
  if (closure <= 0.01) return { lid: "", lash: "", lashOpacity: 0 };
  const c = Math.min(1, closure);
  const [left, right, mid, top] = [eye.x - 2, eye.x + eye.width + 2, eye.x + eye.width / 2, eye.y - 2];
  const edge = eye.y + c * eye.height * 1.08;
  const bulge = eye.height * 0.22 * (1 - c * 0.6);
  // once closed the lash rests in the lower part of the eye
  const lashY = Math.min(edge, eye.y + eye.height * 0.66);
  return {
    lid: `M${n(left)} ${n(top)}H${n(right)}V${n(edge - bulge)}Q${n(mid)} ${n(edge + bulge)} ${n(left)} ${n(edge - bulge)}Z`,
    lash: `M${n(eye.x + eye.width * 0.08)} ${n(lashY - bulge * 0.8)}Q${n(mid)} ${n(lashY + bulge)} ${n(eye.x + eye.width * 0.92)} ${n(lashY - bulge * 0.8)}`,
    lashOpacity: Math.min(1, c * 3),
  };
}

export const ottoMouth = (curve: number) => `M264 316Q280 ${n(316 + curve * 6)} 296 316`;

/** Squash and sway around the feet, then up. */
export const ottoTransform = (p: OttoPose) =>
  `translate(0 ${n(p.offsetY * 512)}) rotate(${p.rotation.toFixed(2)} 256 512) translate(256 512) scale(${p.scaleX.toFixed(4)} ${p.scaleY.toFixed(4)}) translate(-256 -512)`;
