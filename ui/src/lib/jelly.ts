/**
 * The creature of an agent without a picture: a soft jelly with two eyes, its shape picked from the
 * agent's name and its colour the agent's own. The same creature, with the same moves, as in the
 * iPhone app (polpo-ios: PolpoDesign JellyAvatar.swift and Jelly.metal): same seed, shapes, eyes,
 * rhythm and clock, so an agent looks and moves alike on every screen. Change both together.
 *
 * Pure geometry, no DOM: outlines are sampled in a unit square (y down), posed and written as SVG
 * paths in a 100 × 100 box.
 */

type Point = readonly [number, number];

export const JELLY_SHAPES = ["drop", "gem", "bubble", "pill", "cloud", "ball"] as const;
export type JellyShape = (typeof JELLY_SHAPES)[number];
export const JELLY_EYES = ["calm", "calm2", "cross"] as const;
export type JellyEyes = (typeof JELLY_EYES)[number];

/** A stable number for a name: djb2 over its code points, 64 bits as in the app. */
export function jellySeed(name: string): number {
  let hash = 5381n;
  for (const char of name.toLowerCase()) hash = BigInt.asUintN(64, hash * 33n) ^ BigInt(char.codePointAt(0)!);
  return Number(hash % 100_003n);
}

export function jellyLook(name: string): { seed: number; shape: JellyShape; eyes: JellyEyes } {
  const seed = jellySeed(name);
  return {
    seed,
    shape: JELLY_SHAPES[Math.floor(seed / 7) % JELLY_SHAPES.length]!,
    eyes: JELLY_EYES[Math.floor(seed / 3) % JELLY_EYES.length]!,
  };
}

// ── Outlines (every one clockwise, so overlapping parts add up in one filled path) ──

const TAU = Math.PI * 2;

function ellipse(cx: number, cy: number, width: number, height: number, steps = 40): Point[] {
  return Array.from({ length: steps }, (_, i) => {
    const a = (i / steps) * TAU;
    return [cx + (width / 2) * Math.cos(a), cy + (height / 2) * Math.sin(a)] as const;
  });
}

/** A polygon whose corners are rounded by `radius`; the sides are sampled too, so they can bend. */
function roundedPolygon(corners: Point[], radius: number, sideSteps = 6, arcSteps = 6): Point[] {
  const out: Point[] = [];
  const n = corners.length;
  const fillets = corners.map((p, i) => {
    const a = corners[(i + n - 1) % n]!, b = corners[(i + 1) % n]!;
    const la = Math.hypot(a[0] - p[0], a[1] - p[1]), lb = Math.hypot(b[0] - p[0], b[1] - p[1]);
    const u: Point = [(a[0] - p[0]) / la, (a[1] - p[1]) / la];
    const v: Point = [(b[0] - p[0]) / lb, (b[1] - p[1]) / lb];
    const half = Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1]))) / 2;
    const cut = radius / Math.tan(half);
    const bisector: Point = [u[0] + v[0], u[1] + v[1]];
    const k = radius / Math.sin(half) / Math.hypot(bisector[0], bisector[1]);
    return {
      from: [p[0] + u[0] * cut, p[1] + u[1] * cut] as Point,
      to: [p[0] + v[0] * cut, p[1] + v[1] * cut] as Point,
      centre: [p[0] + bisector[0] * k, p[1] + bisector[1] * k] as Point,
    };
  });
  fillets.forEach((f, i) => {
    const start = Math.atan2(f.from[1] - f.centre[1], f.from[0] - f.centre[0]);
    let sweep = Math.atan2(f.to[1] - f.centre[1], f.to[0] - f.centre[0]) - start;
    if (sweep < 0) sweep += TAU;
    for (let s = 0; s <= arcSteps; s++) {
      const a = start + (sweep * s) / arcSteps;
      out.push([f.centre[0] + radius * Math.cos(a), f.centre[1] + radius * Math.sin(a)]);
    }
    const next = fillets[(i + 1) % n]!.from;
    for (let s = 1; s < sideSteps; s++) {
      out.push([f.to[0] + ((next[0] - f.to[0]) * s) / sideSteps, f.to[1] + ((next[1] - f.to[1]) * s) / sideSteps]);
    }
  });
  return out;
}

function capsule(cx: number, cy: number, width: number, height: number, arcSteps = 10): Point[] {
  const r = Math.min(width, height) / 2;
  const out: Point[] = [];
  // four quarter turns; between them the sides, sampled so they can bend
  const [dx, dy] = [width / 2 - r, height / 2 - r];
  const quarters: Array<[number, number, number]> = [[dx, dy, 0], [-dx, dy, 1], [-dx, -dy, 2], [dx, -dy, 3]];
  quarters.forEach(([x, y, q], i) => {
    for (let s = 0; s <= arcSteps; s++) {
      const a = ((q + s / arcSteps) * Math.PI) / 2;
      out.push([cx + x + r * Math.cos(a), cy + y + r * Math.sin(a)]);
    }
    const [nx, ny] = quarters[(i + 1) % 4]!;
    const last = out.at(-1)!;
    if (Math.hypot(nx - x, ny - y) > 1e-6) for (let s = 1; s < 6; s++) out.push([last[0] + ((nx - x) * s) / 6, last[1] + ((ny - y) * s) / 6]);
  });
  return out;
}

const BODIES: Record<JellyShape, Point[][]> = {
  drop: [roundedPolygon([[0.5, 0.06], [0.97, 0.86], [0.03, 0.86]], 0.16, 10)],
  gem: [roundedPolygon(Array.from({ length: 6 }, (_, i) => {
    const a = (i * Math.PI) / 3 - Math.PI / 2;
    return [0.5 + 0.46 * Math.cos(a), 0.5 + 0.46 * Math.sin(a)] as const;
  }), 0.12)],
  // the tail hangs from the ellipse's bottom right corner
  bubble: [
    ellipse(0.5, 0.5, 0.96, 0.66, 48),
    roundedPolygon(([[0.2, 0], [1, 0], [0.9, 1]] as Point[]).map(([x, y]) => [0.58 + 0.22 * x, 0.71 + 0.22 * y] as const), 0.022, 3, 3),
  ],
  pill: [capsule(0.5, 0.5, 0.98, 0.6)],
  cloud: [ellipse(0.46, 0.36, 0.56, 0.56, 32), ellipse(0.22, 0.54, 0.4, 0.4, 24), ellipse(0.76, 0.48, 0.44, 0.44, 24), capsule(0.5, 0.64, 0.9, 0.42, 8)],
  ball: [ellipse(0.5, 0.5, 0.9, 0.9, 48)],
};

/** Where the eyes sit, from the centre. */
const EYE_OFFSET: Record<JellyShape, Point> = {
  drop: [0.04, 0.08], gem: [0.06, -0.08], bubble: [0.08, -0.06], pill: [0.1, -0.04], cloud: [0.06, 0], ball: [0.12, -0.12],
};

const rad = (degrees: number) => (degrees * Math.PI) / 180;

/** An eye around the origin, upright ovals leaning a little, or slanted like a frown. */
function eye(tilt: number): Point[] {
  const [c, s] = [Math.cos(rad(tilt)), Math.sin(rad(tilt))];
  return capsule(0, 0, 0.07, 0.15, 3).map(([x, y]) => [x * c - y * s, x * s + y * c] as const);
}

// the two eyes, 0.1 apart
const EYES: Record<JellyEyes, Point[][]> = (() => {
  const pair = (left: number, right: number) => [
    eye(left).map(([x, y]) => [x - 0.085, y] as const),
    eye(right).map(([x, y]) => [x + 0.085, y] as const),
  ];
  return { calm: pair(-10, -10), calm2: pair(-10, -10), cross: pair(28, -28) };
})();

// ── Motion ──

export interface JellyMotion {
  stretchX: number;
  stretchY: number;
  /** Share of the size, negative is up. */
  hop: number;
  glance: number;
  blink: boolean;
  /** Degrees. */
  lean: number;
  wobble: number;
}

export const JELLY_STILL: JellyMotion = { stretchX: 1, stretchY: 1, hop: 0, glance: 0, blink: false, lean: 0, wobble: 0 };

/** One hop in a loop of `period` seconds: squash to take off, up and stretched, down, squash on landing. */
function hopAt(t: number, period: number): { lift: number; stretch: number } {
  const x = (t % period) / Math.min(0.8, period * 0.95);
  if (x < 0 || x >= 1) return { lift: 0, stretch: 0 };
  if (x < 0.18) return { lift: 0, stretch: -0.12 * Math.sin((x / 0.18) * Math.PI) };
  if (x < 0.72) {
    const k = (x - 0.18) / 0.54;
    return { lift: Math.sin(k * Math.PI), stretch: 0.09 * Math.cos(k * Math.PI) };
  }
  return { lift: 0, stretch: -0.09 * Math.sin(((x - 0.72) / 0.28) * Math.PI) };
}

/** Where the creature is at `time` (seconds): each agent has its own phase and rhythm. */
export function jellyMotion(time: number, seed: number, working: boolean): JellyMotion {
  const phase = ((seed % 97) / 97) * TAU;
  const breath = Math.sin(time * (working ? 5 : 2.3) + phase);
  const amount = working ? 0.07 : 0.05;
  const jump = hopAt(time + (seed % 13) * 0.37, working ? 0.85 : 4.2 + (seed % 4) * 0.6);
  return {
    stretchY: (1 - amount * breath) * (1 + jump.stretch),
    stretchX: (1 + amount * breath) * (1 - jump.stretch * 0.8),
    hop: -jump.lift * (working ? 0.1 : 0.16),
    lean: Math.sin(time * 1.1 + phase) * (working ? 6 : 5),
    wobble: working ? 0.08 : 0.06,
    glance: Math.sin(time * 0.7 + phase) * 0.05,
    blink: (time + (seed % 11)) % (3.4 + (seed % 5) * 0.55) < 0.13,
  };
}

/** The app's clock (seconds since 2001), so an agent is at the same point of its loop everywhere. */
export const jellyClock = () => Date.now() / 1000 - 978_307_200;

/** The body and the eyes at one moment, as SVG path data in a 100 × 100 box (moves may leave it). */
export function jellyFrame(shape: JellyShape, eyes: JellyEyes, m: JellyMotion, time = 0): { body: string; eyes: string } {
  const [cos, sin] = [Math.cos(rad(m.lean)), Math.sin(rad(m.lean))];
  const place = ([px, py]: Point): string => {
    // squash and lean around the feet, hop, then the outline swells in two travelling waves
    const x = (px - 0.5) * m.stretchX, y = (py - 1) * m.stretchY;
    let dx = x * cos - y * sin, dy = x * sin + y * cos + 0.5 + m.hop;
    if (m.wobble) {
      const a = Math.atan2(dy, dx);
      const k = 1 + m.wobble * (0.55 * Math.sin(a * 3 + time * 2.9) + 0.45 * Math.sin(a * 2 - time * 2.1));
      dx *= k;
      dy *= k;
    }
    return `${(50 + dx * 100).toFixed(1)} ${(50 + dy * 100).toFixed(1)}`;
  };
  const path = (outlines: Point[][]) => outlines.map((o) => `M${o.map(place).join("L")}Z`).join("");
  const [ex, ey] = EYE_OFFSET[shape];
  const lid = m.blink ? 0.12 : 1;
  return {
    body: path(BODIES[shape]),
    eyes: path(EYES[eyes].map((o) => o.map(([x, y]) => [0.5 + ex + m.glance + x, 0.5 + ey + y * lid] as const))),
  };
}
