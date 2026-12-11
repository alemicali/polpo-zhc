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
import { Paint, col, disposeObject, fit, rr } from "./kit";
import { COMPANY_LOGOS } from "@/generated/company-logos";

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
  { id: "linear", name: "Linear", people: 170, asOf: "Nov 2025", source: "Latka estimate" },
  { id: "cursor", name: "Cursor (Anysphere)", people: 300, asOf: "Dec 2025", source: "Fortune" },
  { id: "supabase", name: "Supabase", people: 350, asOf: "2025", source: "Revelio Labs estimate" },
  { id: "huggingface", name: "Hugging Face", people: 400, asOf: "2025", source: "Revelio Labs estimate" },
  { id: "mistral", name: "Mistral AI", people: 830, asOf: "2025", source: "Revelio Labs estimate" },
  { id: "vercel", name: "Vercel", people: 870, asOf: "2025", source: "Revelio Labs estimate" },
  { id: "notion", name: "Notion", people: 1_000, asOf: "Dec 2025", source: "Forbes estimate" },
  { id: "figma", name: "Figma", people: 1_886, asOf: "Dec 2025", source: "FY2025 10-K" },
  { id: "lamborghini", name: "Lamborghini", people: 3_000, asOf: "H1 2025", source: "Il Sole 24 Ore" },
  { id: "anthropic", name: "Anthropic", people: 3_300, asOf: "Apr 2026", source: "Epoch AI" },
  { id: "openai", name: "OpenAI", people: 4_400, asOf: "Feb 2026", source: "Epoch AI" },
  { id: "ferrari", name: "Ferrari", people: 5_000, asOf: "2025", source: "company, 2025 bonus" },
  { id: "cloudflare", name: "Cloudflare", people: 5_156, asOf: "Dec 2025", source: "FY2025 10-K" },
  { id: "spotify", name: "Spotify", people: 7_323, asOf: "Dec 2025", source: "Q4 2025 shareholder deck" },
  { id: "shopify", name: "Shopify", people: 7_600, asOf: "Dec 2025", source: "FY2025 10-K" },
  { id: "airbnb", name: "Airbnb", people: 8_200, asOf: "Dec 2025", source: "FY2025 10-K" },
  { id: "stripe", name: "Stripe", people: 10_400, asOf: "Jun 2026", source: "Revelio Labs estimate" },
  { id: "atlassian", name: "Atlassian", people: 13_813, asOf: "Jun 2025", source: "FY2025" },
  { id: "netflix", name: "Netflix", people: 16_000, asOf: "Dec 2025", source: "StockAnalysis" },
  { id: "spacex", name: "SpaceX", people: 22_000, asOf: "Mar 2026", source: "S-1 filing" },
  { id: "eni", name: "Eni", people: 32_349, asOf: "2025", source: "Mediobanca" },
  { id: "uber", name: "Uber", people: 34_000, asOf: "Dec 2025", source: "FY2025 10-K" },
  { id: "nvidia", name: "Nvidia", people: 42_000, asOf: "Jan 2026", source: "FY2026 10-K" },
  { id: "enel", name: "Enel", people: 61_634, asOf: "2025", source: "Mediobanca" },
  { id: "meta", name: "Meta", people: 76_834, asOf: "Dec 2025", source: "FY2025" },
  { id: "salesforce", name: "Salesforce", people: 83_334, asOf: "Jan 2026", source: "FY2026 10-K" },
  { id: "tesla", name: "Tesla", people: 134_785, asOf: "Dec 2025", source: "FY2025 10-K" },
  { id: "apple", name: "Apple", people: 166_000, asOf: "Sep 2025", source: "FY2025 10-K" },
  { id: "alphabet", name: "Google (Alphabet)", people: 190_820, asOf: "Dec 2025", source: "FY2025 10-K" },
  { id: "microsoft", name: "Microsoft", people: 228_000, asOf: "Jun 2025", source: "FY2025 10-K" },
  { id: "samsung", name: "Samsung Electronics", people: 259_149, asOf: "Dec 2025", source: "Samsung facts & figures" },
  { id: "toyota", name: "Toyota", people: 383_853, asOf: "Mar 2025", source: "Toyota company profile" },
  { id: "accenture", name: "Accenture", people: 779_000, asOf: "Aug 2025", source: "FY2025 annual report" },
  { id: "amazon", name: "Amazon", people: 1_576_000, asOf: "Dec 2025", source: "FY2025 10-K" },
  { id: "walmart", name: "Walmart", people: 2_100_000, asOf: "Jan 2026", source: "FY2026 annual report" },
];

export const formatPeople = (n: number) => Math.round(n).toLocaleString("en-US");

/** How many times bigger (or smaller) than the instance: "×1,600", "×4.2", "÷3". */
export function formatRatio(people: number, mine: number): string {
  const k = people / Math.max(1, mine);
  if (k >= 1) return `×${k < 10 ? k.toFixed(1).replace(/\.0$/, "") : formatPeople(k)}`;
  const d = 1 / k;
  return `÷${d < 10 ? d.toFixed(1).replace(/\.0$/, "") : formatPeople(d)}`;
}

/** A company's official mark as an SVG data URL (mono marks recoloured), or null if there is none. */
export function logoUrl(id: string, mono?: string): string | null {
  const l = COMPANY_LOGOS[id]; if (!l) return null;
  let svg = l.svg;
  if (l.mono && mono) svg = svg.replace(/fill="#[0-9a-fA-F]{3,8}"/g, `fill="${mono}"`).replace("<svg ", `<svg fill="${mono}" `);
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
export const hasLogo = (id: string) => !!COMPANY_LOGOS[id];
export const isMonoLogo = (id: string) => !!COMPANY_LOGOS[id]?.mono;

const logoCache = new Map<string, Promise<HTMLImageElement | null>>();
/** The mark decoded into an image, for drawing on a canvas. */
function logoImage(id: string, mono: string): Promise<HTMLImageElement | null> {
  const url = logoUrl(id, mono); if (!url) return Promise.resolve(null);
  let p = logoCache.get(url);
  if (!p) {
    p = new Promise((res) => { const img = new Image(); img.onload = () => res(img); img.onerror = () => res(null); img.src = url; });
    logoCache.set(url, p);
  }
  return p;
}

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

/** The steps of the tour: you, then every reference from the smallest up. */
export function tourSteps(mine: number): Array<{ id: string; name: string; people: number; asOf?: string }> {
  return [{ id: "you", name: "You", people: Math.max(1, mine) }, ...[...SCALE_REFS].sort((a, b) => a.people - b.people)];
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

interface Ring { n: number; r: number; a: number; c: THREE.Color; fill: THREE.Mesh; edge: THREE.Mesh; label: THREE.Sprite; base: THREE.Vector3; fillBase: number; edgeBase: number; mine?: boolean }

interface CardSpec { title: string; sub: string; ratio?: string; color: string; logo?: string }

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
  private gen = 0;
  /** The circle picked in the list or the tour (its headcount): lit up, the others dimmed. */
  private lit: number | null = null;
  private glow: THREE.Mesh | null = null;

  /** A ring's card: the company's mark, its name, its headcount and how many times you it is. */
  private card(spec: CardSpec, img: HTMLImageElement | null): THREE.Sprite {
    const w = 900, h = 170;
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8;
    const draw = (logo: HTMLImageElement | null) => {
      const g = c.getContext("2d"); if (!g) return;
      const T = this.theme.css; const font = (wt: number, px: number, mono = false) => this.paint.font(wt, px, mono);
      g.clearRect(0, 0, w, h);
      rr(g, 3, 3, w - 6, h - 6, 30); g.fillStyle = T.card; g.fill(); g.lineWidth = 4; g.strokeStyle = spec.color; g.stroke();
      let x = 34;
      if (logo) {
        const box = 104, k = Math.min(box / logo.naturalWidth, box / logo.naturalHeight);
        const lw = logo.naturalWidth * k, lh = logo.naturalHeight * k;
        g.drawImage(logo, x + (box - lw) / 2, (h - lh) / 2, lw, lh); x += box + 26;
      } else { g.fillStyle = spec.color; rr(g, x, 40, 18, h - 80, 9); g.fill(); x += 44; }
      g.textBaseline = "middle";
      let right = w - 34;
      if (spec.ratio) {
        g.font = font(800, 58); const rw = g.measureText(spec.ratio).width;
        g.fillStyle = spec.color; g.textAlign = "right"; g.fillText(spec.ratio, right, h / 2 + 2); g.textAlign = "left";
        right -= rw + 28;
      }
      g.fillStyle = T.foreground; g.font = font(700, 50); g.fillText(fit(g, spec.title, right - x), x, 62);
      g.fillStyle = T["muted-foreground"]; g.font = font(500, 30, true); g.fillText(fit(g, spec.sub, right - x), x, 118);
      tex.needsUpdate = true;
    };
    draw(img);
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
    s.scale.set((1.05 * w) / h, 1.05, 1); s.renderOrder = 10;
    if (spec.logo && !img) {
      const gen = this.gen;
      void logoImage(spec.logo, this.css("foreground")).then((im) => { if (im && gen === this.gen) draw(im); });
    }
    return s;
  }

  set(R: number, s: ScaleSetting | null): void {
    for (const ch of [...this.group.children]) { this.group.remove(ch); disposeObject(ch); }
    this.rings = []; this.maxR = 0; this.gen++;
    if (!s) return;
    const mine = Math.max(1, s.mine);
    const add = (n: number, title: string, sub: string, token: SceneToken, a: number, opts: { mine?: boolean; fill?: number; ratio?: string; logo?: string } = {}) => {
      const r = scaleRadius(R, mine, n);
      const c = col(this.theme.rgb[token]);
      const fillBase = opts.fill ?? 0.35;
      const fill = new THREE.Mesh(new THREE.CircleGeometry(r, 160).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({ map: this.tex, color: c, transparent: true, opacity: fillBase, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }));
      fill.position.y = 0.02; fill.renderOrder = -1;
      const edgeBase = opts.mine ? 0.9 : 0.55;
      const edge = new THREE.Mesh(new THREE.RingGeometry(r * (opts.mine ? 0.99 : 0.996), r, 256).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: c, transparent: true, opacity: edgeBase, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -8 }));
      edge.position.y = 0.03;
      // the card keeps the same size on screen (scaled in tick), at angle a on the circle's front
      const label = this.card({ title, sub, ratio: opts.ratio, color: this.css(token), logo: opts.logo }, null);
      this.group.add(fill, edge, label);
      this.rings.push({ n, r, a, c, fill, edge, label, base: label.scale.clone(), fillBase, edgeBase, mine: opts.mine });
      this.maxR = Math.max(this.maxR, r);
    };
    // the cards sit on the far side (the top of the view), so the near rim never hides them
    const refs = SCALE_REFS.filter((ref) => Math.abs(ref.people - mine) / mine >= 0.02); // the instance's size: its own circle says it
    // neighbours alternate sides so close sizes (Amazon, Walmart) never share a spot
    const angle = (i: number) => Math.PI + (i % 2 ? 1 : -1) * (0.15 + (1.3 * i) / Math.max(1, refs.length - 1));
    refs.forEach((ref, i) => add(ref.people, ref.name, `${formatPeople(ref.people)} people · ${ref.asOf}`, ref.tier ? "muted-foreground" : "chart-4", angle(i),
      { ratio: formatRatio(ref.people, mine), logo: hasLogo(ref.id) ? ref.id : undefined }));
    add(mine, "You", `${formatPeople(mine)} agent${mine === 1 ? "" : "s"}`, "primary", Math.PI, { mine: true, fill: 0.25 });
    if (s.extra > 0) {
      const n = mine + s.extra;
      add(n, `You with +${formatPeople(s.extra)}`, `${formatPeople(n)} agents · ${describeScale(n)}`, "primary", Math.PI, { mine: true, fill: 0.6, ratio: formatRatio(n, mine) });
    }
    this.highlight(this.lit);
  }

  /** Light up the circle of n people (a band along its rim, its card always shown, the rest dimmed); null clears. */
  highlight(n: number | null): void {
    if (this.glow) { this.group.remove(this.glow); disposeObject(this.glow); this.glow = null; }
    this.lit = n;
    const g = n === null ? undefined : this.ring(n);
    if (!g) return;
    this.glow = new THREE.Mesh(new THREE.RingGeometry(g.r * 0.955, g.r * 1.004, 256).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: g.c, transparent: true, opacity: 0.8, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -6, polygonOffsetUnits: -12 }));
    this.glow.position.y = 0.04;
    this.group.add(this.glow);
  }

  /** The circle for n people: a company's, else yours. */
  private ring(n: number): Ring | undefined {
    return this.rings.find((g) => g.n === n && !g.mine) ?? this.rings.find((g) => g.n === n);
  }

  /** Cards and fills by how well each circle fits the view from this distance. */
  tick(dist: number): void {
    const k = Math.max(1, dist * 0.028);
    const lit = this.lit === null ? undefined : this.ring(this.lit);
    for (const g of this.rings) {
      const q = g.r / Math.max(1, dist);
      const on = g === lit, dim = lit && !on ? 0.3 : 1;
      // a card for the circles that sit well in the view: not dots at the centre, not past the edges
      const fit = smooth(0.16, 0.28, q) * (1 - smooth(0.95, 1.5, q));
      const m = g.label.material as THREE.SpriteMaterial;
      m.opacity = on ? Math.max(fit, smooth(0.02, 0.06, q)) : (g.mine ? Math.max(fit, smooth(0.04, 0.1, q) * (1 - smooth(1.5, 3, q))) : fit) * dim;
      g.label.visible = m.opacity > 0.02;
      g.label.renderOrder = on ? 11 : 10;
      if (g.label.visible) {
        g.label.scale.copy(g.base).multiplyScalar(on ? k * 1.15 : k);
        g.label.position.set(Math.sin(g.a) * g.r, k * 0.75, Math.cos(g.a) * g.r);
      }
      (g.fill.material as THREE.MeshBasicMaterial).opacity = (on ? Math.max(0.6, g.fillBase * 1.8) : g.fillBase * dim) * (0.3 + 0.7 * smooth(0.05, 0.3, q) * (1 - smooth(1.5, 4, q)));
      (g.edge.material as THREE.MeshBasicMaterial).opacity = on ? 1 : g.edgeBase * dim;
    }
    // the lit circle's rim breathes so the eye finds it
    if (this.glow) (this.glow.material as THREE.MeshBasicMaterial).opacity = 0.55 + 0.35 * Math.sin(performance.now() / 260);
  }

  dispose(): void { this.set(0, null); this.tex.dispose(); }
}
