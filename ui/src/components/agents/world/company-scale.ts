/**
 * How big an instance is next to real companies: one agent counts as one person, and every company
 * is a circle whose area is its headcount (radius ∝ √people), centred on the instance's disc. The
 * disc itself is the instance's own circle, so at a glance "10,000 more agents" reads as "about as
 * big as Netflix".
 *
 * Headcounts: the latest public figure at the time of writing (company filings where available),
 * rounded; tiers are the EU size classes (Recommendation 2003/361/EC).
 */
import * as THREE from "three";
import type { SceneTheme, SceneToken } from "./scene-theme";
import { Paint, col, disposeObject } from "./kit";

export interface ScaleRef {
  id: string;
  name: string;
  people: number;
  /** When the figure was true, and where it comes from. */
  asOf: string;
  source: string;
  /** A size class (micro, small, medium) or a real company. */
  tier?: boolean;
}

export const SCALE_REFS: readonly ScaleRef[] = [
  { id: "micro", name: "Micro company", people: 9, asOf: "EU class", source: "fewer than 10 people", tier: true },
  { id: "small", name: "Small company", people: 49, asOf: "EU class", source: "fewer than 50 people", tier: true },
  { id: "medium", name: "Medium company", people: 249, asOf: "EU class", source: "fewer than 250 people", tier: true },
  { id: "anthropic", name: "Anthropic", people: 3_300, asOf: "Apr 2026", source: "Epoch AI" },
  { id: "openai", name: "OpenAI", people: 4_400, asOf: "Feb 2026", source: "Epoch AI" },
  { id: "ferrari", name: "Ferrari", people: 5_000, asOf: "2025", source: "company, 2025 bonus" },
  { id: "spotify", name: "Spotify", people: 7_323, asOf: "Dec 2025", source: "Q4 2025 shareholder deck" },
  { id: "netflix", name: "Netflix", people: 16_000, asOf: "Dec 2025", source: "StockAnalysis" },
  { id: "eni", name: "Eni", people: 32_349, asOf: "2025", source: "Mediobanca" },
  { id: "nvidia", name: "Nvidia", people: 42_000, asOf: "Jan 2026", source: "FY2026 10-K" },
  { id: "enel", name: "Enel", people: 61_634, asOf: "2025", source: "Mediobanca" },
  { id: "meta", name: "Meta", people: 76_834, asOf: "Dec 2025", source: "FY2025" },
  { id: "apple", name: "Apple", people: 166_000, asOf: "Sep 2025", source: "FY2025 10-K" },
  { id: "alphabet", name: "Alphabet", people: 190_820, asOf: "Dec 2025", source: "FY2025 10-K" },
  { id: "microsoft", name: "Microsoft", people: 228_000, asOf: "Jun 2025", source: "FY2025 10-K" },
  { id: "amazon", name: "Amazon", people: 1_576_000, asOf: "Dec 2025", source: "FY2025 10-K" },
  { id: "walmart", name: "Walmart", people: 2_100_000, asOf: "Jan 2026", source: "FY2026 annual report" },
];

export const formatPeople = (n: number) => Math.round(n).toLocaleString("en-US");

/** The radius of n people on a disc of radius R that holds `mine` (area ∝ people). */
export function scaleRadius(R: number, mine: number, n: number): number {
  return R * Math.sqrt(Math.max(1, n) / Math.max(1, mine));
}

/** Where n people sit among the references: the largest at or below, the smallest above. */
export function placeAmong(n: number, refs: readonly ScaleRef[] = SCALE_REFS): { below?: ScaleRef; above?: ScaleRef } {
  let below: ScaleRef | undefined; let above: ScaleRef | undefined;
  for (const r of refs) {
    if (r.people <= n && (!below || r.people > below.people)) below = r;
    if (r.people > n && (!above || r.people < above.people)) above = r;
  }
  return { below, above };
}

/** "about as many people as Spotify" / "between Netflix and Eni" / "bigger than Walmart". */
export function describeScale(n: number): string {
  const { below, above } = placeAmong(n);
  const close = (r?: ScaleRef) => !!r && Math.abs(n - r.people) / r.people < 0.15;
  if (close(below)) return `about as big as ${below!.tier ? `a ${below!.name.toLowerCase()}` : below!.name}`;
  if (close(above)) return `about as big as ${above!.tier ? `a ${above!.name.toLowerCase()}` : above!.name}`;
  if (!below) return `smaller than ${above!.tier ? `a ${above!.name.toLowerCase()}` : above!.name}`;
  if (!above) return `bigger than ${below.name}`;
  const label = (r: ScaleRef) => (r.tier ? `a ${r.name.toLowerCase()}` : r.name);
  return `between ${label(below)} and ${label(above)}`;
}

export interface ScaleSetting { mine: number; extra: number }

/** The view's option: circles on or off, and the agents to imagine on top (kept per browser). */
export interface ScaleState { on: boolean; extra: number }
const SCALE_KEY = "polpo.agents.world.scale";

export function readScale(): ScaleState {
  try {
    const v = JSON.parse(localStorage.getItem(SCALE_KEY) ?? "null") as Partial<ScaleState> | null;
    return { on: !!v?.on, extra: Math.max(0, Math.min(10_000_000, Math.round(Number(v?.extra) || 0))) };
  } catch { return { on: false, extra: 0 }; }
}

export function writeScale(s: ScaleState): void {
  try { localStorage.setItem(SCALE_KEY, JSON.stringify(s)); } catch { /* private mode */ }
}

interface Ring { r: number; a: number; fill: THREE.Mesh; edge: THREE.Mesh; label: THREE.Sprite; base: THREE.Vector3; fillBase: number; mine?: boolean }

const smooth = (a: number, b: number, x: number) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/**
 * The circles on the map: a soft fill fading to transparent towards the centre, a thin edge and a
 * card. Cards show only for the circles that fit the view (not tiny dots, not ones far past the
 * screen's edge), so zooming out reveals the next company up.
 */
export class ScaleRings {
  readonly group = new THREE.Group();
  private rings: Ring[] = [];
  private tex: THREE.DataTexture;
  /** The biggest circle drawn (to let the camera back far enough). */
  maxR = 0;

  private theme: SceneTheme;
  private paint: Paint;

  constructor(theme: SceneTheme, paint: Paint) {
    this.theme = theme; this.paint = paint;
    // white, transparent at the centre, strongest just inside the rim: tinted per ring by the material colour
    const N = 256; const px = new Uint8Array(N * N * 4);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const d = Math.hypot(x + 0.5 - N / 2, y + 0.5 - N / 2) / (N / 2);
      const a = d >= 1 ? 0 : d < 0.7 ? d * 0.07 : 0.05 + smooth(0.7, 0.97, d) * 0.45 * (1 - smooth(0.97, 1, d));
      const k = (y * N + x) * 4; px[k] = px[k + 1] = px[k + 2] = 255; px[k + 3] = Math.round(a * 255);
    }
    this.tex = new THREE.DataTexture(px, N, N, THREE.RGBAFormat);
    this.tex.magFilter = THREE.LinearFilter; this.tex.minFilter = THREE.LinearFilter; this.tex.needsUpdate = true;
  }

  private css(t: SceneToken) { return this.theme.css[t]; }

  set(R: number, s: ScaleSetting | null): void {
    for (const ch of [...this.group.children]) { this.group.remove(ch); disposeObject(ch); }
    this.rings = []; this.maxR = 0;
    if (!s) return;
    const mine = Math.max(1, s.mine);
    const add = (n: number, title: string, sub: string, token: SceneToken, a: number, opts: { mine?: boolean; fill?: number } = {}) => {
      const r = scaleRadius(R, mine, n);
      const c = col(this.theme.rgb[token]);
      const fillBase = opts.fill ?? 0.35;
      const fill = new THREE.Mesh(new THREE.CircleGeometry(r, 160).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({ map: this.tex, color: c, transparent: true, opacity: fillBase, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }));
      fill.position.y = 0.02; fill.renderOrder = -1;
      const edge = new THREE.Mesh(new THREE.RingGeometry(r * (opts.mine ? 0.99 : 0.996), r, 256).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: c, transparent: true, opacity: opts.mine ? 0.9 : 0.55, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -8 }));
      edge.position.y = 0.03;
      // the card keeps the same size on screen (scaled in tick), at angle a on the circle's front
      const label = this.paint.card(title, sub, this.css(token), 1);
      (label.material as THREE.SpriteMaterial).transparent = true;
      (label.material as THREE.SpriteMaterial).depthTest = false;
      label.renderOrder = 10;
      this.group.add(fill, edge, label);
      this.rings.push({ r, a, fill, edge, label, base: label.scale.clone(), fillBase, mine: opts.mine });
      this.maxR = Math.max(this.maxR, r);
    };
    // the cards sit on the far side (the top of the view), so the near rim never hides them
    const refs = SCALE_REFS.filter((ref) => Math.abs(ref.people - mine) / mine >= 0.02); // the instance's size: its own circle says it
    // neighbours alternate sides so close sizes (Amazon, Walmart) never share a spot
    const angle = (i: number) => Math.PI + (i % 2 ? 1 : -1) * (0.15 + (1.3 * i) / Math.max(1, refs.length - 1));
    refs.forEach((ref, i) => add(ref.people, ref.name, `${formatPeople(ref.people)} people · ${ref.asOf}`, ref.tier ? "muted-foreground" : "chart-4", angle(i)));
    add(mine, "You", `${formatPeople(mine)} agent${mine === 1 ? "" : "s"}`, "primary", Math.PI, { mine: true, fill: 0.25 });
    if (s.extra > 0) {
      const n = mine + s.extra;
      add(n, `You with +${formatPeople(s.extra)}`, `${formatPeople(n)} agents · ${describeScale(n)}`, "primary", Math.PI, { mine: true, fill: 0.6 });
    }
  }

  /** Cards and fills by how well each circle fits the view from this distance. */
  tick(dist: number): void {
    const k = Math.max(1, dist * 0.028);
    for (const g of this.rings) {
      const q = g.r / Math.max(1, dist);
      // a card for the circles that sit well in the view: not dots at the centre, not past the edges
      const fit = smooth(0.16, 0.28, q) * (1 - smooth(0.95, 1.5, q));
      const m = g.label.material as THREE.SpriteMaterial;
      m.opacity = g.mine ? Math.max(fit, smooth(0.04, 0.1, q) * (1 - smooth(1.5, 3, q))) : fit;
      g.label.visible = m.opacity > 0.02;
      if (g.label.visible) {
        g.label.scale.copy(g.base).multiplyScalar(k);
        g.label.position.set(Math.sin(g.a) * g.r, k * 0.75, Math.cos(g.a) * g.r);
      }
      (g.fill.material as THREE.MeshBasicMaterial).opacity = g.fillBase * (0.3 + 0.7 * smooth(0.05, 0.3, q) * (1 - smooth(1.5, 4, q)));
    }
  }

  dispose(): void { this.set(0, null); this.tex.dispose(); }
}
