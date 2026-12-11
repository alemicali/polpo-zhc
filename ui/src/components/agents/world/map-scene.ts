/**
 * Activity map: the whole instance as one world, built from what it really has. A round platform;
 * the computer park in the back (one desk per computer, a mini PC with its vendor's badge, the
 * screen lit in the colour of the agent working on it, black when the computer sleeps); the office
 * ring in front with the instance's logo; on the front arc its own things (places.ts): the task
 * board, the missions, the data sources, the connectors, the approvals; a deliveries tray and a
 * scoreboard with tokens and costs.
 *
 * Driven by the live model (world-model.ts): every run is a figure that picks its task off the
 * board and walks to its computer and back; a tool call on a data source or a connector draws a
 * beam to it; agents talking draw a beam between them; questions go to the approvals; deliveries
 * land on the tray. Consulting the past puts a ghost of the agent back on the computer a run used.
 * The atmosphere (background, rim lamps, sparkles) follows how busy the team is and how the last
 * runs ended. All colours come from the theme tokens.
 */
import * as THREE from "three";
import type { SceneTheme, SceneToken, Rgb } from "./scene-theme";
import { mixRgb } from "./scene-theme";
import type { Pace, SceneCue, ToolCategory } from "./world-model";
import { formatTokens } from "./world-model";
import { Places, emptyPlaces, placesRadius, type PlacesInput } from "./places";
import { ScaleRings, scaleRadius, type ScaleSetting } from "./company-scale";
import {
  Halo, Paint, attachOrbit, canvasTex, col, disposeObject, loadImage, makeOrbit, makePicker, makeRenderer, medallionHead, nearAngle, paintFace, pickKey, rr,
  startLoop, stepOrbit, tag, type Orbit, type WorldPick,
} from "./kit";

/** What a scene tells the page: a click (on something or on nothing) and what the pointer is on. */
export interface SceneEvents {
  onPick: (p: WorldPick | null) => void;
  onHover: (p: WorldPick | null, x: number, y: number) => void;
  /** Close in on a computer's screen: where its screen is on the canvas (px), null while flying or away. */
  onScreenRect?: (r: { x: number; y: number; w: number; h: number } | null) => void;
  /** The person moved away from the screen (drag, wheel): back to the computer. */
  onScreenLeave?: () => void;
}

/** A computer's monitor, in the computer's own frame: centre and half size of the screen. */
const SCREEN = { x: 0.12, y: 1.3, z: -0.28 + 0.0185 + 0.003, hw: 0.49, hh: 0.28 } as const;
/** The whole map: far enough and centred a little forward, so the places on the front arc are in view too. */
const HOME = { r: 2.15, phi: 0.85, z: 0.22 } as const;

/** How far from the screen the camera stops at the second zoom level. */
const SCREEN_R = 1.4;

/** Where a picked thing stands: its foot point, the radius of its floor ring, the height of its top. */
export interface Anchor { p: THREE.Vector3; r: number; h: number }

export interface MapAgent {
  name: string;
  color: Rgb;
  avatarUrl?: string;
}

export interface MapComputer {
  id: string;
  name: string;
  kind: string;
  status: string;
}

export interface BoardColumn { label: string; value: string; sub: string; token: SceneToken }
export interface Board { title: string; subtitle: string; columns: BoardColumn[]; foot: string }

export interface MapInput {
  theme: SceneTheme;
  agents: MapAgent[];
  computers: MapComputer[];
  instanceName: string;
  instanceSub: string;
  logoUrl?: string;
  places?: PlacesInput;
}

/** A past (or current) run shown on the map: a ghost of its agent on the computer it used. */
export interface Replay { key: string; agent: string; computerId?: string; label: string; when: string; taskId?: string }

export const CAT_TOKEN: Record<ToolCategory, SceneToken> = {
  pc: "primary", web: "chart-2", site: "success", data: "info", vault: "warning", out: "primary", team: "chart-4", skill: "chart-3", you: "destructive",
};

/** The family of a computer id ("fy-nina-03" → "fy-nina"). */
export function computerFamily(id: string): string {
  const m = id.match(/^(.*?)-?\d+$/);
  return m && m[1] ? m[1] : id;
}

interface CompView {
  id: string; i: number; g: THREE.Group; glow: THREE.Mesh; glowMat: THREE.MeshBasicMaterial; cone: THREE.Mesh; coneMat: THREE.MeshBasicMaterial;
  status: string; users: Set<string>; pos: THREE.Vector3; seat: THREE.Vector3; lane: number; on: number; fx: number;
  lab: THREE.Sprite | null;
}

/** The computer park drawn with one instanced mesh per part: a few draw calls whatever the number of computers. */
interface Park { desk: THREE.InstancedMesh; screen: THREE.InstancedMesh; led: THREE.InstancedMesh }

/** How close the camera goes for each kind of thing, and from how high (polar angle). */
/** The picks that stand on the front arc (drawn by Places). */
const PLACE_KINDS = new Set<WorldPick["kind"]>(["task", "mission", "data", "connector", "place", "files", "schedule", "trigger"]);

const FOCUS: Record<WorldPick["kind"], { r: number; phi: number; lift: number }> = {
  agent: { r: 13.5, phi: 1.0, lift: 1.2 }, run: { r: 13.5, phi: 1.0, lift: 1.2 }, computer: { r: 8.5, phi: 0.98, lift: 1.0 },
  instance: { r: 17, phi: 1.0, lift: 2.6 }, board: { r: 15, phi: 1.12, lift: 2.4 },
  tray: { r: 9.5, phi: 0.98, lift: 0.8 }, team: { r: 16, phi: 0.95, lift: 1 },
  // a task is a tile on the board: close and level with it (lift: the tile's own height)
  task: { r: 11, phi: 1.22, lift: -1 }, exec: { r: 12.5, phi: 1.0, lift: 1.2 },
  mission: { r: 11, phi: 1.05, lift: 2 }, data: { r: 14, phi: 1.05, lift: 2 }, connector: { r: 9, phi: 1.05, lift: 1.8 },
  files: { r: 19, phi: 1.0, lift: 1.6 }, schedule: { r: 8, phi: 1.05, lift: 1.8 }, trigger: { r: 8, phi: 1.05, lift: 1.8 },
  place: { r: 20, phi: 1.05, lift: 2.6 },
};

const setMix = (c: THREE.Color, a: Rgb, b: Rgb, t: number): THREE.Color => c.setRGB(a.r + (b.r - a.r) * t, a.g + (b.g - a.g) * t, a.b + (b.b - a.b) * t);

interface Figure {
  key: string; agent: string; g: THREE.Group; body: THREE.Mesh; head: THREE.Group; ring: THREE.MeshBasicMaterial; ringMesh: THREE.Mesh; pill: THREE.Sprite;
  pos: THREE.Vector3; face: number; mode: "home" | "walk" | "work" | "back" | "gone"; path: THREE.Vector3[]; pi: number;
  comp: CompView | null; bub: THREE.Sprite | null; sit: number; lastCat: ToolCategory | null; home: THREE.Vector3;
  asking: boolean; heard: number; token: { m: THREE.Mesh; curve: THREE.QuadraticBezierCurve3; p: number } | null;
}

interface Flyer { m: THREE.Object3D; a: THREE.Vector3; b: THREE.Vector3; c: THREE.Vector3; p: number; dur: number; then?: () => void }
interface Beam { m: THREE.Mesh; curve: THREE.QuadraticBezierCurve3; dots: THREE.Mesh[]; life: number; t: number }
interface Pop { m: THREE.Sprite; parent: THREE.Object3D; t: number; y: number }
interface Confetto { m: THREE.Mesh; v: THREE.Vector3; t: number; spin: number }

export class MapScene {
  private theme: SceneTheme;
  private paint: Paint;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(36, 1, 0.1, 600);
  private renderer: ReturnType<typeof makeRenderer>;
  private orbit: Orbit;
  private offOrbit: () => void;
  private stopLoop: () => void;
  private dead = false;
  private halo!: Halo;
  private hoverPick: WorldPick | null = null;
  private focusPick: WorldPick | null = null;
  private park: Park | null = null;
  private bulbs: THREE.InstancedMesh | null = null;
  private pickables: THREE.Object3D[] = [];
  private tmp = new THREE.Color();
  private shade = { screenOff: { r: 0, g: 0, b: 0 }, deskOff: { r: 0, g: 0, b: 0 }, lampOff: { r: 0, g: 0, b: 0 }, white: { r: 1, g: 1, b: 1 } };
  private R = 30;
  private aisleZ = -0.8;
  private plaza = new THREE.Vector3(0, 0, 10);
  private hemi!: THREE.HemisphereLight;
  private sun!: THREE.DirectionalLight;
  private edge!: THREE.MeshStandardMaterial;
  private spark!: THREE.Points;
  private sparkMat!: THREE.PointsMaterial;
  private sparkV: number[] = [];
  private comps = new Map<string, CompView>();
  private places!: Places;
  private scale!: ScaleRings;
  private floor: THREE.Mesh | null = null;
  private scaleSetting: ScaleSetting | null = null;
  private viewDist = 0;
  // the live desktop drawn on a computer's monitor, and the "at the screen" zoom level
  private feed: { id: string; canvas: HTMLCanvasElement; tex: THREE.CanvasTexture | null; mesh: THREE.Mesh | null; w: number; h: number; next: number } | null = null;
  private screenId: string | null = null;
  private screenTT = 0;
  private screenShown = false;
  /** Labels hidden while at a screen (they would float in front of it). */
  private hiddenLabels: THREE.Object3D[] = [];
  private corners = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  private replay: { key: string; taskId?: string; f: Figure; link: THREE.Mesh | null } | null = null;
  private replayWanted: Replay | null = null;
  private agents = new Map<string, MapAgent>();
  private homes = new Map<string, Figure>();
  private workers = new Map<string, Figure>();
  private flyers: Flyer[] = [];
  private beams: Beam[] = [];
  private pops: Pop[] = [];
  private confetti: Confetto[] = [];
  private tray!: { g: THREE.Group; n: number; pos: THREE.Vector3 };
  private board!: { c: HTMLCanvasElement; tex: THREE.CanvasTexture };
  private boardData: Board | null = null;
  private pace: Pace = { energy: 0, efficacy: 1, level: "calm", callsPerMinute: 0 };
  private energy = 0;
  private computersKey = "";
  private staticGroup = new THREE.Group();
  private streak = 0;

  private input: MapInput;
  private events: SceneEvents;

  constructor(cv: HTMLCanvasElement, host: HTMLElement, input: MapInput, events: SceneEvents) {
    this.input = input; this.events = events;
    this.theme = input.theme;
    this.paint = new Paint(this.theme);
    this.renderer = makeRenderer(cv, host, this.camera);
    for (const a of input.agents) this.agents.set(a.name, a);
    this.buildWorld();
    this.orbit = makeOrbit(0.05, HOME.phi, this.R * HOME.r, new THREE.Vector3(0, 0.5, this.R * HOME.z), 6, 260);
    const picker = makePicker(cv, this.camera, (): THREE.Object3D[] => [
      ...[...this.homes.values(), ...this.workers.values()].map((f) => f.g), ...(this.replay ? [this.replay.f.g] : []), ...this.pickables, this.places.group,
    ]);
    this.offOrbit = attachOrbit(cv, this.orbit, {
      pick: picker,
      onPick: (p) => this.events.onPick(p),
      onHover: (p, x, y) => { this.hoverPick = p; this.places.setHover(p); this.events.onHover(p, x, y); },
    });
    this.stopLoop = startLoop(cv, this.renderer.r, this.frame);
  }

  // ── public ──

  setAgents(list: MapAgent[]): void {
    for (const a of list) {
      const known = this.agents.get(a.name);
      this.agents.set(a.name, a);
      if (!known) this.placeHomes();
    }
  }

  /** New computer list: statuses update in place; a different set of computers rebuilds the park. */
  setComputers(list: MapComputer[]): void {
    const key = list.map((c) => c.id).sort().join("|");
    if (key !== this.computersKey) {
      this.input = { ...this.input, computers: list };
      this.rebuild();
      return;
    }
    for (const c of list) { const v = this.comps.get(c.id); if (v) v.status = c.status; }
  }

  setBoard(b: Board): void { this.boardData = b; this.drawBoard(); }

  /** The instance's tasks, missions, data, connectors and approvals (a bigger set may widen the disc). */
  setPlaces(p: PlacesInput): void {
    this.input = { ...this.input, places: p };
    if (placesRadius(p) > this.R + 0.01) { this.rebuild(); return; }
    this.places.update(p);
  }

  /** Draw a live desktop (the noVNC canvas) on a computer's monitor, or stop (null). */
  setScreenFeed(id: string | null, canvas: HTMLCanvasElement | null): void {
    if (this.feed && (this.feed.id !== id || this.feed.canvas !== canvas)) this.dropFeed();
    if (!id || !canvas || this.feed) return;
    this.feed = { id, canvas, tex: null, mesh: null, w: 0, h: 0, next: 0 };
    this.placeFeed();
  }

  private dropFeed(): void {
    const f = this.feed; if (!f) return;
    if (f.mesh) { f.mesh.removeFromParent(); f.mesh.geometry.dispose(); (f.mesh.material as THREE.Material).dispose(); }
    f.tex?.dispose(); this.feed = null;
  }

  /** (Re)build the feed's plane on its computer's screen (after the world is rebuilt too). */
  private placeFeed(): void {
    const f = this.feed; if (!f) return;
    if (f.mesh) { f.mesh.removeFromParent(); f.mesh.geometry.dispose(); (f.mesh.material as THREE.Material).dispose(); f.mesh = null; }
    f.tex?.dispose(); f.tex = null; f.w = f.h = 0;
    const c = this.comps.get(f.id); if (!c) return;
    const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ toneMapped: false }));
    m.position.set(c.pos.x + SCREEN.x, SCREEN.y, c.pos.z + SCREEN.z); m.visible = false;
    this.scene.add(m); f.mesh = m;
  }

  /** Copy the desktop into the texture (about 12 times a second, a few when far), fitting it in the screen. */
  private tickFeed(t: number): void {
    const f = this.feed; if (!f?.mesh) return;
    const cw = f.canvas.width, ch = f.canvas.height;
    if (!cw || !ch || !f.canvas.isConnected) { f.mesh.visible = false; return; }
    if (t < f.next) return;
    const c = this.comps.get(f.id);
    const near = c ? this.camera.position.distanceTo(c.pos) < 12 : false;
    f.next = t + (near ? 1 / 12 : 1 / 3);
    if (!f.tex || cw !== f.w || ch !== f.h) {
      f.tex?.dispose();
      f.tex = new THREE.CanvasTexture(f.canvas); f.tex.colorSpace = THREE.SRGBColorSpace; f.tex.minFilter = THREE.LinearFilter; f.tex.generateMipmaps = false;
      (f.mesh.material as THREE.MeshBasicMaterial).map = f.tex; (f.mesh.material as THREE.MeshBasicMaterial).needsUpdate = true;
      f.w = cw; f.h = ch;
      const k = Math.min((SCREEN.hw * 2) / cw, (SCREEN.hh * 2) / ch);
      f.mesh.scale.set(cw * k, ch * k, 1);
    }
    f.tex.needsUpdate = true; f.mesh.visible = true;
  }

  /** The second zoom level: right in front of a computer's screen (null: back to the computer). */
  setScreen(id: string | null): void {
    if (id === this.screenId) return;
    const O = this.orbit;
    if (!id) {
      this.screenId = null; O.minR = 6; this.hideLabels(false); this.emitScreen(null);
      if (this.focusPick?.kind === "computer") this.focus(this.focusPick);
      return;
    }
    const c = this.comps.get(id); if (!c) return;
    this.screenId = id; this.screenShown = false;
    this.hideLabels(true);
    O.minR = SCREEN_R * 0.75; O.auto = false;
    O.goal.set(c.pos.x + SCREEN.x, SCREEN.y, c.pos.z + SCREEN.z);
    O.tt = nearAngle(O.tt, 0); this.screenTT = O.tt; O.tp = Math.PI / 2 - 0.03; O.tr = SCREEN_R;
  }

  private hideLabels(on: boolean): void {
    if (!on) { for (const o of this.hiddenLabels) o.visible = true; this.hiddenLabels = []; return; }
    this.scene.traverse((o) => { if (o instanceof THREE.Sprite && o.visible) { o.visible = false; this.hiddenLabels.push(o); } });
  }

  private emitScreen(r: { x: number; y: number; w: number; h: number } | null): void {
    if (!r && !this.screenShown) return;
    this.screenShown = !!r; this.events.onScreenRect?.(r);
  }

  /** At the screen: where it is on the canvas once the camera has arrived; leave when the person moves away. */
  private tickScreen(): void {
    const id = this.screenId; if (!id) return;
    const O = this.orbit; const c = this.comps.get(id);
    if (!c || Math.abs(O.tt - this.screenTT) > 0.12 || O.tr > SCREEN_R * 1.6 || Math.abs(O.tp - (Math.PI / 2 - 0.03)) > 0.2) {
      this.screenId = null; O.minR = 6; this.hideLabels(false); this.emitScreen(null); this.events.onScreenLeave?.();
      if (c && this.focusPick?.kind === "computer") this.focus(this.focusPick);
      return;
    }
    if (O.moving || Math.abs(O.rad - O.tr) > 0.03) { this.emitScreen(null); return; }
    const W = this.renderer.r.domElement.clientWidth, H = this.renderer.r.domElement.clientHeight;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    this.corners.forEach((v, i) => {
      v.set(c.pos.x + SCREEN.x + (i & 1 ? SCREEN.hw : -SCREEN.hw), SCREEN.y + (i & 2 ? SCREEN.hh : -SCREEN.hh), c.pos.z + SCREEN.z).project(this.camera);
      const px = ((v.x + 1) / 2) * W, py = ((1 - v.y) / 2) * H;
      x0 = Math.min(x0, px); x1 = Math.max(x1, px); y0 = Math.min(y0, py); y1 = Math.max(y1, py);
    });
    this.emitScreen({ x: Math.round(x0), y: Math.round(y0), w: Math.round(x1 - x0), h: Math.round(y1 - y0) });
  }

  /** Circles of real companies around the disc (one agent = one person), or none (null). */
  setScale(s: ScaleSetting | null): void {
    const had = !!this.scaleSetting;
    this.scaleSetting = s;
    this.scale.set(this.R, s);
    if (this.floor) this.floor.visible = !s;
    this.orbit.maxR = s ? Math.max(260, this.scale.maxR * 2.8) : 260;
    if (!s && had && this.orbit.tr > 260) { this.orbit.tr = this.R * HOME.r; this.orbit.tp = HOME.phi; this.orbit.goal.set(0, 0.5, this.R * HOME.z); }
    this.viewDist = 0; // re-fit fog and clip planes on the next frame
  }

  /** Back the camera off until the circle of n people fills the view, and light it up. */
  showScale(n: number): void {
    if (!this.scaleSetting) return;
    const r = scaleRadius(this.R, Math.max(1, this.scaleSetting.mine), n);
    this.focusPick = null; this.places.setFocus(null); this.scale.highlight(n);
    const O = this.orbit; O.goal.set(0, 0.5, -r * 0.1); O.tp = 0.5; O.tt = nearAngle(O.tt, 0); O.tr = Math.min(O.maxR, Math.max(this.R * 1.9, r * 2.5));
  }

  /** Light up the circle of n people (null: none), e.g. the company picked in the list or the tour. */
  highlightScale(n: number | null): void { this.scale.highlight(n); }

  /** Fog and clip planes follow the distance, so far circles fade into the background and close ones stay sharp. */
  private fitDepth(): void {
    const d = this.orbit.rad;
    if (Math.abs(d - this.viewDist) < this.viewDist * 0.04) return;
    this.viewDist = d;
    const fog = this.scene.fog as THREE.Fog | null;
    const far = this.scaleSetting ? Math.max(600, d * 12) : 600;
    const near = this.scaleSetting ? Math.max(0.1, d / 500) : 0.1;
    if (fog) { fog.near = this.scaleSetting ? Math.max(110, d * 0.9) : 110; fog.far = this.scaleSetting ? Math.max(240, d * 3.5) : 240; }
    if (this.camera.far !== far || this.camera.near !== near) { this.camera.far = far; this.camera.near = near; this.camera.updateProjectionMatrix(); }
  }

  /** Jump the camera to where it is gliding (no glide): for the first frame shown, once the world has settled. */
  settleCamera(): void {
    const O = this.orbit; O.theta = O.tt; O.phi = O.tp; O.rad = O.tr; O.target.copy(O.goal);
  }

  /** Show where a run happened (a ghost of its agent on its computer), or nothing (null). */
  setReplay(r: Replay | null): void {
    this.replayWanted = r;
    if (this.replay && r && this.replay.key === r.key) return;
    this.clearReplay();
    if (r) this.placeReplay(r);
  }

  private clearReplay(): void {
    const rp = this.replay; if (!rp) return;
    this.scene.remove(rp.f.g); disposeObject(rp.f.g);
    if (rp.link) { this.scene.remove(rp.link); disposeObject(rp.link); }
    this.replay = null;
  }

  private placeReplay(r: Replay): void {
    const c = r.computerId ? this.comps.get(r.computerId) : undefined;
    const at = c ? c.seat.clone().add(new THREE.Vector3(0.55, 0, 0.1)) : new THREE.Vector3(0, 0, 15.6);
    const f = this.makeFigure(`replay:${r.key}`, r.agent, at, r.agent);
    tag(f.g, "exec", r.key);
    f.mode = "work"; f.face = c ? Math.PI : 0;
    f.g.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      for (const x of Array.isArray(m) ? m : m ? [m] : []) { x.transparent = true; x.opacity = Math.min(x.opacity, 0.62); x.depthWrite = false; }
    });
    this.setBubble(f, r.when, c ? `on ${c.id}` : r.computerId ? `on ${r.computerId}` : "where it ran", this.css("muted-foreground"));
    let link: THREE.Mesh | null = null;
    const tp = r.taskId ? this.places.tileFor(r.taskId) : null;
    if (tp) {
      const to = at.clone().setY(1.8); const mid = tp.clone().add(to).multiplyScalar(0.5); mid.y = Math.max(tp.y, to.y) + 3 + tp.distanceTo(to) * 0.12;
      link = new THREE.Mesh(new THREE.TubeGeometry(new THREE.QuadraticBezierCurve3(tp, mid, to), 48, 0.04, 6, false),
        new THREE.MeshBasicMaterial({ color: col(this.tok("primary")), transparent: true, opacity: 0.55, depthWrite: false }));
      this.scene.add(link);
    }
    this.replay = { key: r.key, taskId: r.taskId, f, link };
  }
  setPace(p: Pace): void { this.pace = p; }

  /** The part of the canvas a panel covers (pixels from the right and from the bottom). */
  setInset(right: number, bottom: number): void { this.renderer.inset(right, bottom); }

  /** Fly to a thing (and keep following it while it moves), or back to the whole map (null). */
  focus(p: WorldPick | null): void {
    this.focusPick = p;
    if (this.screenId && !(p?.kind === "computer" && p.id === this.screenId)) { this.screenId = null; this.orbit.minR = 6; this.hideLabels(false); this.emitScreen(null); }
    if (this.screenId) return; // at the screen already: stay there
    const O = this.orbit;
    if (!p) { this.places.setFocus(null); O.tr = this.R * HOME.r; O.tp = HOME.phi; O.goal.set(0, 0.5, this.R * HOME.z); return; }
    this.places.setFocus(p);
    // a task whose tile is not drawn (its column is full): where it ran, else the board
    if (p.kind === "task" && !this.places.tileFor(p.id)) {
      const rp = this.replay;
      p = rp && rp.taskId === p.id ? { kind: "exec", id: rp.key } : { kind: "place", id: "tasks" };
    }
    const a = this.anchorOf(p); if (!a) return;
    const f = FOCUS[p.kind];
    O.tr = f.r; O.tp = f.phi; O.auto = false;
    O.goal.copy(a.p).setY(f.lift < 0 ? a.h - 0.2 : f.lift);
    const face = this.faceAngle(p, a.p);
    if (face !== null) O.tt = nearAngle(O.tt, face);
  }

  /** Where a picked thing is now (null when it is gone). */
  anchorOf(p: WorldPick): Anchor | null {
    if (p.kind === "agent") { const f = this.figureByAgent(p.id); return f ? { p: f.pos, r: 0.78, h: 2.7 } : null; }
    if (p.kind === "run") { const w = this.workers.get(p.id); if (w && w.mode !== "gone") return { p: w.pos, r: 0.78, h: 2.7 }; return null; }
    if (p.kind === "computer") { const c = this.comps.get(p.id); return c ? { p: new THREE.Vector3(c.pos.x, 0, c.pos.z + 0.35), r: 1.55, h: 2.3 } : null; }
    if (p.kind === "exec") { const rp = this.replay; return rp && rp.key === p.id ? { p: rp.f.pos, r: 0.78, h: 2.7 } : null; }
    if (PLACE_KINDS.has(p.kind)) return this.places.anchorOf(p);
    if (p.kind === "instance") return { p: this.plaza, r: 2.1, h: 7.2 };
    if (p.kind === "board") return { p: new THREE.Vector3(0, 0, 20.2), r: 5.9, h: 4.6 };
    if (p.kind === "tray") return { p: this.tray.pos.clone().setY(0), r: 1.6, h: 3.3 };
    return null;
  }

  /** The side to look at a thing from (null: keep the current angle). */
  private faceAngle(p: WorldPick, at: THREE.Vector3): number | null {
    if (p.kind === "computer") return 0.35;
    if (p.kind === "board" || p.kind === "instance") return 0;
    if (p.kind === "tray") return 0.25;
    if (p.kind === "exec") return 0.35;
    if (PLACE_KINDS.has(p.kind)) return this.places.facing(p) ?? Math.atan2(this.plaza.x - at.x, this.plaza.z - at.z);
    return null;
  }

  setTheme(theme: SceneTheme): void {
    this.theme = theme; this.paint = new Paint(theme);
    this.rebuild();
  }

  /** Runs going now (from the live model): a figure per run, on its computer. */
  syncRuns(runs: Array<{ taskId: string; agent: string; computerId?: string; title: string; lastCat: ToolCategory | null; lastText?: string; lastTool?: string; asking: boolean }>): void {
    const live = new Set(runs.map((r) => r.taskId));
    for (const r of runs) {
      let w = this.workers.get(r.taskId);
      if (!w) { w = this.spawnWorker(r.taskId, r.agent, r.computerId, r.title); }
      w.asking = r.asking;
      if (r.lastCat && w.mode === "work" && !w.bub && r.lastTool) this.setBubble(w, r.lastTool, r.lastText ?? "", this.catCss(r.lastCat));
    }
    for (const [taskId, w] of this.workers) if (!live.has(taskId) && w.mode !== "back" && w.mode !== "gone") this.sendBack(w, null);
    this.refreshHomes();
  }

  /** Animate what just happened. */
  play(cues: readonly SceneCue[]): void {
    for (const c of cues) {
      if (c.kind === "step") this.step(c.taskId, c.cat, c.tool, c.text);
      else if (c.kind === "deliver") this.deliver(c.taskId, c.agent);
      else if (c.kind === "ask") this.ask(c.taskId);
      else if (c.kind === "talk") this.talk(c.from, c.to);
      else if (c.kind === "finish") this.finish(c.taskId, c.outcome, c.tokens);
    }
  }

  dispose(): void {
    this.dead = true;
    this.clearReplay();
    this.dropFeed();
    this.stopLoop();
    this.offOrbit();
    disposeObject(this.scene);
    this.renderer.dispose();
  }

  // ── world ──

  private rebuild(): void {
    const runs = [...this.workers.values()].filter((w) => w.mode !== "gone" && w.mode !== "back").map((w) => ({ key: w.key, agent: w.agent, comp: w.comp?.id }));
    this.clearReplay();
    this.places.dispose();
    this.scale.dispose();
    disposeObject(this.scene);
    this.scene.clear();
    this.comps.clear(); this.homes.clear(); this.workers.clear(); this.pickables = []; this.park = null; this.bulbs = null;
    this.flyers = []; this.beams = []; this.pops = []; this.confetti = []; this.sparkV = [];
    this.staticGroup = new THREE.Group();
    const R0 = this.R;
    this.buildWorld();
    // the world grew (or shrank) and nothing is zoomed in on: frame the new one whole
    const O = this.orbit;
    if (!this.focusPick && !this.scaleSetting && this.R !== R0) { O.tr = this.R * HOME.r; O.tp = HOME.phi; O.goal.set(0, 0.5, this.R * HOME.z); }
    for (const r of runs) {
      const w = this.spawnWorker(r.key, r.agent, r.comp, "");
      if (w.comp) { w.pos.copy(w.comp.seat); w.path = []; w.mode = "work"; w.face = Math.PI; w.comp.users.add(w.key); }
    }
    this.refreshHomes();
    this.drawBoard();
    if (this.replayWanted) this.placeReplay(this.replayWanted);
    if (this.focusPick) this.places.setFocus(this.focusPick);
  }

  private mat(c: Rgb, o: THREE.MeshStandardMaterialParameters = {}) { return new THREE.MeshStandardMaterial({ color: col(c), roughness: 0.8, ...o }); }
  private tok(t: SceneToken): Rgb { return this.theme.rgb[t]; }
  private css(t: SceneToken): string { return this.theme.css[t]; }
  private catCss(cat: ToolCategory): string { return this.css(CAT_TOKEN[cat]); }
  private surface(t: number): Rgb { return mixRgb(this.tok("background"), this.tok("foreground"), t); }

  private buildWorld(): void {
    const T = this.theme; const scene = this.scene; scene.add(this.staticGroup);
    const S = this.staticGroup;
    this.computersKey = this.input.computers.map((c) => c.id).sort().join("|");
    this.halo = new Halo(T); scene.add(this.halo.group);
    this.shade.screenOff = T.dark ? mixRgb(this.tok("background"), { r: 0, g: 0, b: 0 }, 0.5) : this.surface(0.9);
    this.shade.deskOff = this.surface(0.1);
    this.shade.lampOff = mixRgb(this.tok("card"), this.tok("foreground"), 0.08);
    scene.background = col(this.surface(0.06));
    scene.fog = new THREE.Fog(col(this.surface(0.06)), 110, 240);
    this.hemi = new THREE.HemisphereLight(col({ r: 1, g: 1, b: 1 }), col(this.surface(0.15)), T.dark ? 0.7 : 1.1); scene.add(this.hemi);
    this.sun = new THREE.DirectionalLight(col({ r: 1, g: 1, b: 1 }), T.dark ? 0.9 : 1.2);
    this.sun.position.set(24, 44, 30); this.sun.castShadow = true; this.sun.shadow.mapSize.set(2048, 2048);
    Object.assign(this.sun.shadow.camera, { left: -60, right: 60, top: 60, bottom: -60, near: 1, far: 180 }); this.sun.shadow.bias = -0.0004;
    scene.add(this.sun);

    const mesh = (geo: THREE.BufferGeometry, m: THREE.Material | THREE.Material[], x: number, y: number, z: number, parent: THREE.Object3D = S) => {
      const o = new THREE.Mesh(geo, m); o.position.set(x, y, z); o.castShadow = true; o.receiveShadow = true; parent.add(o); return o;
    };
    const flat = (geo: THREE.BufferGeometry, m: THREE.Material, x: number, y: number, z: number) => {
      geo.rotateX(-Math.PI / 2); const o = new THREE.Mesh(geo, m); o.position.set(x, y, z); o.receiveShadow = true; S.add(o); return o;
    };

    // ── computer park, packed into the back half of the disc
    const fam = new Map<string, MapComputer[]>();
    for (const c of this.input.computers) { const k = c.kind === "host" ? "this server" : computerFamily(c.id); fam.set(k, [...(fam.get(k) ?? []), c]); }
    const keys = [...fam.keys()].sort((a, b) => Number(a === "this server") - Number(b === "this server") || (fam.get(b)!.length - fam.get(a)!.length) || a.localeCompare(b));
    const SX = 2.5, SZ = 2.9, GAPX = 2.6, GAPZ = 3.6, Z0 = -2.5;
    type Q = { k: string; n: number; cols: number; rows: number; w: number };
    const pack = (R: number) => {
      const rows: Array<{ row: Q[]; z: number; depth: number }> = []; let row: Q[] = []; let rw = 0, z = Z0, depth = 0;
      const lim = (zz: number) => 2 * Math.sqrt(Math.max(0, R * R - zz * zz)) - 8;
      for (const k of keys) {
        const n = fam.get(k)!.length; const cols = Math.min(4, n); const q: Q = { k, n, cols, rows: Math.ceil(n / cols), w: cols * SX }; const d = q.rows * SZ;
        if (row.length && rw + q.w > lim(z - Math.max(depth, d))) { rows.push({ row, z, depth }); z -= depth + GAPZ; row = []; rw = 0; depth = 0; }
        if (q.w > lim(z - d)) return null;
        row.push(q); rw += q.w + GAPX; depth = Math.max(depth, d);
      }
      if (row.length) rows.push({ row, z, depth });
      return rows;
    };
    const places = this.input.places ?? emptyPlaces();
    let R = Math.max(26, Math.ceil(placesRadius(places))); let rows = pack(R); while (!rows && R < 120) { R += 2; rows = pack(R); }
    this.R = R;
    const G = {
      desk: new THREE.BoxGeometry(1.5, 0.07, 0.85), leg: new THREE.BoxGeometry(0.07, 0.72, 0.07), mon: new THREE.BoxGeometry(1.06, 0.64, 0.035),
      neck: new THREE.BoxGeometry(0.1, 0.34, 0.04), foot: new THREE.BoxGeometry(0.34, 0.02, 0.24), mini: miniPcGeometry(), badge: new THREE.PlaneGeometry(0.4, 0.4).rotateX(-Math.PI / 2),
      screen: new THREE.PlaneGeometry(0.98, 0.56),
      seat: new THREE.BoxGeometry(0.6, 0.08, 0.6), back: new THREE.BoxGeometry(0.6, 0.6, 0.08), led: new THREE.SphereGeometry(0.07, 10, 10),
      glow: new THREE.CircleGeometry(1.25, 32).rotateX(-Math.PI / 2), cone: new THREE.CylinderGeometry(0.15, 1.1, 4.5, 24, 1, true),
    };
    const card = this.tok("card");
    const MT = {
      leg: this.mat(this.surface(0.22)),
      alu: new THREE.MeshStandardMaterial({ color: col(mixRgb(card, this.tok("muted"), 0.4)), metalness: 0.12, roughness: 0.38 }),
      frame: new THREE.MeshStandardMaterial({ color: col(this.surface(0.18)), metalness: 0.12, roughness: 0.4 }),
      chair: this.mat(this.surface(0.12)),
    };
    const badges = new Map<string, THREE.MeshBasicMaterial>();
    const badge = (kind: string) => {
      let m = badges.get(kind);
      if (m) return m;
      const [bg, fg, label] = kind === "daytona" ? [this.css("foreground"), this.css("background"), "daytona"]
        : kind === "e2b" ? [this.css("warning"), this.css("foreground"), "e2b"]
        : kind === "host" ? [this.css("primary"), this.css("primary-foreground"), "polpo"]
        : [this.css("muted-foreground"), this.css("background"), kind];
      m = new THREE.MeshBasicMaterial({ transparent: true, map: canvasTex(256, 256, (g) => {
        rr(g, 6, 6, 244, 244, 52); g.fillStyle = bg; g.fill(); g.fillStyle = fg; g.textAlign = "center"; g.textBaseline = "middle";
        g.font = this.paint.font(700, label.length > 4 ? 50 : 84); g.fillText(label, 128, 132);
      }) });
      badges.set(kind, m); return m;
    };
    const placed: Array<{ c: MapComputer; x: number; z: number }> = [];
    const vendorName = (k: string) => (k === "daytona" ? "Daytona" : k === "e2b" ? "E2B" : k === "host" ? "this server" : k);
    for (const rw of rows ?? []) {
      const tw = rw.row.reduce((s, q) => s + q.w, 0) + GAPX * (rw.row.length - 1); let x0 = -tw / 2;
      for (const q of rw.row) {
        const list = fam.get(q.k)!;
        flat(new THREE.PlaneGeometry(q.w + 0.6, q.rows * SZ + 0.4), this.mat(this.surface(0.035)), x0 + q.w / 2, 0.012, rw.z - (q.rows * SZ) / 2);
        const vend = [...new Set(list.map((c) => vendorName(c.kind)))].join(" + ");
        const lab = this.paint.card(q.k, `${q.n} computer${q.n === 1 ? "" : "s"} · ${vend}`, this.css("primary"), 1.1);
        lab.position.set(x0 + q.w / 2, 2.4, rw.z - q.rows * SZ - 0.3); S.add(lab);
        list.forEach((c, i) => {
          const x = x0 + SX / 2 + (i % q.cols) * SX, z = rw.z - SZ / 2 - Math.floor(i / q.cols) * SZ - 0.2;
          const g = new THREE.Group(); g.position.set(x, 0, z); S.add(g);
          const glowMat = new THREE.MeshBasicMaterial({ color: col(this.tok("success")), transparent: true, opacity: 0, depthWrite: false }); const glow = new THREE.Mesh(G.glow, glowMat); glow.position.set(0, 0.02, 0.3); glow.visible = false; g.add(glow);
          const coneMat = new THREE.MeshBasicMaterial({ color: col(this.tok("primary")), transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide }); const cone = new THREE.Mesh(G.cone, coneMat); cone.position.set(0, 2.6, 0.1); cone.visible = false; g.add(cone);
          this.comps.set(c.id, { id: c.id, i: placed.length, g, glow, glowMat, cone, coneMat, status: c.status, users: new Set(), pos: new THREE.Vector3(x, 0, z), seat: new THREE.Vector3(x, 0, z + 0.95), lane: x + SX / 2, on: 0, fx: 0, lab: null });
          placed.push({ c, x, z });
        });
        x0 += q.w + GAPX;
      }
    }

    this.buildPark(placed, G, MT, badge);

    // ── the disc, the aisle, the office ring
    flat(new THREE.CircleGeometry(R, 128), this.mat(card), 0, 0, 0);
    this.edge = new THREE.MeshStandardMaterial({ color: col(this.surface(0.2)), emissive: col(this.tok("primary")), emissiveIntensity: 0 });
    flat(new THREE.RingGeometry(R - 0.35, R, 128), this.edge, 0, 0.006, 0);
    this.floor = flat(new THREE.PlaneGeometry(600, 600), this.mat(this.surface(0.1), { roughness: 1 }), 0, -0.3, 0);
    this.floor.visible = !this.scaleSetting; // with the companies' circles the floor would be a grey sheet under them
    flat(new THREE.PlaneGeometry(2 * Math.sqrt(R * R - 1) - 6, 1.6), this.mat(this.surface(0.04)), 0, 0.008, this.aisleZ);
    flat(new THREE.CircleGeometry(7.2, 64), this.mat(mixRgb(card, this.tok("primary"), 0.08)), 0, 0.01, 10);
    flat(new THREE.RingGeometry(7.0, 7.2, 64), this.mat(mixRgb(card, this.tok("primary"), 0.3)), 0, 0.012, 10);
    const plinth = new THREE.Group(); plinth.position.set(0, 0, 10); S.add(plinth); tag(plinth, "instance", "instance"); this.pickables.push(plinth);
    mesh(new THREE.CylinderGeometry(1.7, 1.85, 0.5, 48), this.mat(card), 0, 0.25, 0, plinth);
    mesh(new THREE.CylinderGeometry(0.12, 0.16, 1.4, 16), MT.leg, 0, 1.2, 0, plinth);
    const logoM = new THREE.MeshStandardMaterial({ color: col(card), roughness: 0.45, side: THREE.DoubleSide });
    const logo = new THREE.Mesh(new THREE.CircleGeometry(1.25, 64), logoM); logo.position.y = 3.0; plinth.add(logo);
    const rim = new THREE.Mesh(new THREE.TorusGeometry(1.27, 0.07, 12, 64), this.mat(this.tok("primary"), { emissive: col(this.tok("primary")), emissiveIntensity: 0.25 })); rim.position.y = 3.0; plinth.add(rim);
    if (this.input.logoUrl) {
      loadImage(this.input.logoUrl, (img) => {
        if (this.dead) return;
        try {
          const map = canvasTex(512, 512, (g) => {
            g.fillStyle = this.css("card"); g.fillRect(0, 0, 512, 512);
            const s = Math.min(img.naturalWidth, img.naturalHeight) || 1;
            g.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 76, 76, 360, 360);
            g.getImageData(0, 0, 1, 1); // throws when the logo cannot be read
          });
          logoM.map = map; logoM.needsUpdate = true;
        } catch { /* unreadable logo: the plain disc stays */ }
      });
    }
    const iname = this.paint.card(this.input.instanceName, this.input.instanceSub, this.css("primary"), 1.3); iname.position.set(0, 6.3, 0); plinth.add(iname);
    const office = this.paint.card("Office", "agents between runs", this.css("primary"), 1.1); office.position.set(-6.5, 3.2, 13.5); S.add(office);

    // ── deliveries tray
    const tray = new THREE.Group(); tray.position.set(3.3, 0, 12.6); tray.rotation.y = -0.6; S.add(tray); tag(tray, "tray", "tray"); this.pickables.push(tray);
    mesh(new THREE.BoxGeometry(1.9, 0.6, 1.2), this.mat(card), 0, 0.3, 0, tray);
    mesh(new THREE.BoxGeometry(1.9, 0.08, 1.2), this.mat(mixRgb(card, this.tok("primary"), 0.12)), 0, 0.64, 0, tray);
    const tl = this.paint.card("Deliveries", "files, images, links", this.css("success"), 1.0); tl.position.set(0, 2.6, 0); tray.add(tl);
    this.tray = { g: tray, n: 0, pos: new THREE.Vector3(3.3, 0.7, 12.6) };

    // ── scoreboard
    const bw = 1800, bh = 560; const bc = document.createElement("canvas"); bc.width = bw; bc.height = bh;
    const bTex = new THREE.CanvasTexture(bc); bTex.colorSpace = THREE.SRGBColorSpace; bTex.anisotropy = 8;
    const board = new THREE.Group(); board.position.set(0, 0, 20.2); S.add(board); tag(board, "board", "board"); this.pickables.push(board);
    mesh(new THREE.BoxGeometry(0.16, 2.6, 0.16), MT.leg, -4.6, 1.3, -0.4, board); mesh(new THREE.BoxGeometry(0.16, 2.6, 0.16), MT.leg, 4.6, 1.3, -0.4, board);
    const panel = new THREE.Mesh(new THREE.PlaneGeometry(11, (11 * bh) / bw), new THREE.MeshBasicMaterial({ map: bTex })); panel.position.set(0, 2.55, 0); panel.rotation.x = -0.55; board.add(panel);
    const back = new THREE.Mesh(new THREE.BoxGeometry(11.3, (11.3 * bh) / bw + 0.25, 0.1), this.mat(this.surface(0.12))); back.position.set(0, 2.55, -0.07); back.rotation.x = -0.55; board.add(back);
    this.board = { c: bc, tex: bTex };
    this.drawBoard();

    // ── the instance's own things on the front arc
    this.places = new Places(this.theme, this.paint, (name) => this.agents.get(name)?.color ?? this.tok("primary"));
    scene.add(this.places.group);
    this.places.build(R, places);

    // ── real companies' circles (off unless asked for)
    this.scale = new ScaleRings(this.theme, this.paint);
    scene.add(this.scale.group);
    this.scale.set(R, this.scaleSetting);
    if (this.orbit && this.scaleSetting) this.orbit.maxR = Math.max(260, this.scale.maxR * 2.8);
    this.viewDist = 0;
    this.placeFeed();

    // ── rim lamps (the atmosphere gauge)
    const NL = 48; const m4 = new THREE.Matrix4();
    const posts = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.06, 0.08, 1.6, 8), MT.leg, NL); posts.castShadow = true;
    const bulbs = new THREE.InstancedMesh(new THREE.SphereGeometry(0.22, 16, 12), new THREE.MeshBasicMaterial({ color: col(this.shade.white) }), NL);
    for (let i = 0; i < NL; i++) {
      const a = (i / NL) * Math.PI * 2; const x = Math.cos(a) * (R - 1.1), z = Math.sin(a) * (R - 1.1);
      posts.setMatrixAt(i, m4.makeTranslation(x, 0.8, z)); bulbs.setMatrixAt(i, m4.makeTranslation(x, 1.7, z)); bulbs.setColorAt(i, col(this.shade.lampOff));
    }
    posts.computeBoundingSphere(); bulbs.computeBoundingSphere(); S.add(posts, bulbs); this.bulbs = bulbs;
    // ── sparkles
    const NP = 600; const pp = new Float32Array(NP * 3);
    for (let i = 0; i < NP; i++) {
      const a = Math.random() * Math.PI * 2, d = Math.sqrt(Math.random()) * (R - 2);
      pp[i * 3] = Math.cos(a) * d; pp[i * 3 + 1] = Math.random() * 8 + 0.5; pp[i * 3 + 2] = Math.sin(a) * d; this.sparkV.push(0.3 + Math.random() * 0.8);
    }
    const pg = new THREE.BufferGeometry(); pg.setAttribute("position", new THREE.BufferAttribute(pp, 3));
    this.sparkMat = new THREE.PointsMaterial({ color: col(this.tok("warning")), size: 0.22, transparent: true, opacity: 0, depthWrite: false });
    this.spark = new THREE.Points(pg, this.sparkMat); scene.add(this.spark);

    this.placeHomes();
  }

  private buildPark(
    placed: Array<{ c: MapComputer; x: number; z: number }>,
    G: Record<"desk" | "leg" | "mon" | "neck" | "foot" | "mini" | "badge" | "screen" | "seat" | "back" | "led", THREE.BufferGeometry>,
    MT: Record<"leg" | "alu" | "frame" | "chair", THREE.Material>,
    badge: (kind: string) => THREE.Material,
  ): void {
    const n = placed.length; if (!n) return;
    const S = this.staticGroup; const m4 = new THREE.Matrix4(); const white = col(this.shade.white);
    const all: THREE.InstancedMesh[] = [];
    const inst = (geo: THREE.BufferGeometry, mat: THREE.Material, count: number, casts = true) => {
      const m = new THREE.InstancedMesh(geo, mat, count); m.castShadow = casts; m.receiveShadow = true; S.add(m); all.push(m); return m;
    };
    const desk = inst(G.desk, new THREE.MeshStandardMaterial({ color: white, roughness: 0.8 }), n);
    const legs = inst(G.leg, MT.leg, n * 4);
    const mini = inst(G.mini, MT.alu, n);
    const neck = inst(G.neck, MT.frame, n); const foot = inst(G.foot, MT.frame, n, false);
    const mon = inst(G.mon, MT.frame, n);
    const screen = inst(G.screen, new THREE.MeshBasicMaterial({ color: white }), n, false);
    const seat = inst(G.seat, MT.chair, n); const back = inst(G.back, MT.chair, n);
    const led = inst(G.led, new THREE.MeshBasicMaterial({ color: white }), n, false);
    const proxy = inst(new THREE.BoxGeometry(2.3, 2.4, 2.6), new THREE.MeshBasicMaterial({ visible: false }), n, false);
    const kinds = new Map<string, number[]>();
    placed.forEach(({ c }, i) => kinds.set(c.kind, [...(kinds.get(c.kind) ?? []), i]));
    const badges = new Map<string, { m: THREE.InstancedMesh; j: number }>();
    for (const [k, ids] of kinds) badges.set(k, { m: inst(G.badge, badge(k), ids.length, false), j: 0 });
    const pickIds: WorldPick[] = [];
    const LEGS = [[-0.68, -0.36], [0.68, -0.36], [-0.68, 0.36], [0.68, 0.36]];
    placed.forEach(({ c, x, z }, i) => {
      const at = (m: THREE.InstancedMesh, j: number, dx: number, dy: number, dz: number, s = 1) => { m4.makeScale(s, s, s).setPosition(x + dx, dy, z + dz); m.setMatrixAt(j, m4); };
      at(desk, i, 0, 0.74, 0); LEGS.forEach(([px, pz], k) => at(legs, i * 4 + k, px, 0.37, pz));
      at(mini, i, -0.42, 0.775, 0.12); at(neck, i, 0.12, 0.95, -0.3); at(foot, i, 0.12, 0.79, -0.26);
      at(mon, i, 0.12, 1.3, -0.28); at(screen, i, 0.12, 1.3, -0.28 + 0.0185);
      at(seat, i, 0, 0.46, 0.95); at(back, i, 0, 0.78, 1.25); at(led, i, -0.42, 0.85, 0.42, 0.55); at(proxy, i, 0, 1.2, 0.4);
      const b = badges.get(c.kind); if (b) at(b.m, b.j++, -0.42, 0.932, 0.12);
      desk.setColorAt(i, col(this.shade.deskOff)); screen.setColorAt(i, col(this.shade.screenOff)); led.setColorAt(i, col(this.tok("muted-foreground")));
      pickIds[i] = { kind: "computer", id: c.id };
    });
    for (const m of all) { m.instanceMatrix.needsUpdate = true; m.computeBoundingSphere(); }
    proxy.userData.pickIds = pickIds; this.pickables.push(proxy);
    this.park = { desk, screen, led };
  }

  // ── figures ──

  private makeFigure(key: string, agentName: string, home: THREE.Vector3, label: string): Figure {
    const a = this.agents.get(agentName) ?? { name: agentName, color: this.tok("primary") };
    const g = new THREE.Group(); tag(g, key.startsWith("home:") ? "agent" : "run", key.startsWith("home:") ? agentName : key);
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.32, 0.48, 6, 16), this.mat(a.color)); body.position.y = 0.72; body.castShadow = true; g.add(body);
    const head = new THREE.Group(); head.position.y = 1.5; g.add(head);
    const H = medallionHead(0.92); head.add(H.g);
    H.shell.color = col(mixRgb(a.color, { r: 1, g: 1, b: 1 }, 0.5));
    H.ring.color = col(a.color);
    paintFace(H.face, a.avatarUrl, this.theme, this.css("primary"), () => this.dead);
    const ringMat = new THREE.MeshBasicMaterial({ color: col(this.surface(0.2)), transparent: true, opacity: 0.85 });
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.5, 0.62, 40), ringMat); ring.rotation.x = -Math.PI / 2; ring.position.y = 0.03; g.add(ring);
    const pill = this.paint.pill(label, this.css("primary"), 0.5); pill.position.y = 2.35; g.add(pill);
    g.position.copy(home); this.scene.add(g);
    return { key, agent: agentName, g, body, head, ring: ringMat, ringMesh: ring, pill, pos: home.clone(), face: Math.atan2(-home.x, 9 - home.z), mode: "home", path: [], pi: 0, comp: null, bub: null, sit: 0, lastCat: null, home: home.clone(), asking: false, heard: 0, token: null };
  }

  private homeSpot(name: string): THREE.Vector3 {
    const names = [...this.agents.keys()].sort();
    const i = Math.max(0, names.indexOf(name)); const n = Math.max(1, names.length);
    const a = (i / n) * Math.PI * 2 + 0.3; const r = n > 14 ? 5.6 : 4.6;
    return new THREE.Vector3(Math.cos(a) * r, 0, 10 + Math.sin(a) * r);
  }

  private placeHomes(): void {
    for (const name of this.agents.keys()) {
      const spot = this.homeSpot(name);
      const f = this.homes.get(name);
      if (f) { f.home.copy(spot); if (f.mode === "home") f.pos.copy(spot); continue; }
      this.homes.set(name, this.makeFigure(`home:${name}`, name, spot, name));
    }
    this.refreshHomes();
  }

  /** An agent stands in the office only while none of its runs is out. */
  private refreshHomes(): void {
    const out = new Set([...this.workers.values()].filter((w) => w.mode !== "gone").map((w) => w.agent));
    for (const [name, f] of this.homes) f.g.visible = !out.has(name);
  }

  private spawnWorker(taskId: string, agent: string, computerId: string | undefined, title: string): Figure {
    if (!this.agents.has(agent)) { this.agents.set(agent, { name: agent, color: this.tok("primary") }); this.placeHomes(); }
    const home = this.homes.get(agent)?.pos ?? this.homeSpot(agent);
    const label = title ? `${agent} · ${title.length > 28 ? title.slice(0, 27) + "…" : title}` : agent;
    const w = this.makeFigure(taskId, agent, home, label);
    const c = computerId ? this.comps.get(computerId) : undefined;
    this.workers.set(taskId, w);
    // the agent takes its task off the board
    const tile = this.places.tileFor(taskId);
    if (tile) this.launch("out", tile, home.clone().setY(1.8));
    if (c) {
      w.comp = c; c.users.add(taskId);
      const seat = c.seat.clone(); const n = c.users.size - 1; seat.x += n * 0.55 - (n > 0 ? 0.25 : 0);
      w.path = [new THREE.Vector3(w.pos.x * 0.6, 0, this.aisleZ + 2.5), new THREE.Vector3(c.lane, 0, this.aisleZ), new THREE.Vector3(c.lane, 0, seat.z), seat];
      w.pi = 0; w.mode = "walk";
      this.setBubble(w, `→ ${c.id}`, "goes to its computer", this.css("foreground"));
    } else {
      w.mode = "work"; w.face = Math.atan2(-home.x, 10 - home.z);
      this.setBubble(w, "run", title || "starts working", this.css("primary"));
    }
    this.refreshHomes();
    return w;
  }

  private sendBack(w: Figure, outcomeCss: string | null): void {
    if (w.token) { this.scene.remove(w.token.m); w.token = null; }
    const c = w.comp;
    if (c) {
      c.users.delete(w.key); w.comp = null;
      w.path = [new THREE.Vector3(c.lane, 0, c.seat.z), new THREE.Vector3(c.lane, 0, this.aisleZ), new THREE.Vector3(w.home.x * 0.6, 0, this.aisleZ + 2.5), w.home.clone()];
    } else w.path = [w.home.clone()];
    w.pi = 0; w.mode = "back";
    if (outcomeCss) this.setBubble(w, "done", "back to the office", outcomeCss); else this.setBubble(w, null, "", "");
  }

  private setBubble(f: Figure, code: string | null, text: string, color: string): void {
    if (f.bub) { f.g.remove(f.bub); disposeObject(f.bub); f.bub = null; }
    if (code) { f.bub = this.paint.bubble(code, text, color); f.bub.position.y = 3.25; f.g.add(f.bub); }
  }

  private figureOf(taskId: string): Figure | undefined { return this.workers.get(taskId); }
  private headOf(f: Figure): THREE.Vector3 { return f.pos.clone().setY(1.7); }
  private figureByAgent(name: string): Figure | undefined {
    return [...this.workers.values()].find((w) => w.agent === name && w.mode !== "gone" && w.mode !== "back") ?? this.homes.get(name);
  }

  // ── cues ──

  private step(taskId: string, cat: ToolCategory, tool: string, text: string): void {
    const f = this.figureOf(taskId); if (!f) return;
    f.lastCat = cat;
    const color = this.catCss(cat);
    if (f.heard <= 0) this.setBubble(f, tool, text, color);
    if (f.comp) f.comp.fx = 1;
    const head = this.headOf(f); const from = f.comp ? f.comp.pos.clone().setY(1.4) : head;
    const conn = this.places.connectorOf(tool);
    if (conn) { const to = this.places.ping("connector", conn); if (to) this.beam(from, to, this.css("chart-2"), 1.3, 2); return; }
    if (cat === "data") {
      const to = this.places.ping("data");
      if (to) this.launch("data", head, to, () => { this.places.ping("data"); this.launch("data", to, this.headOf(f)); });
      return;
    }
    if (cat === "you") { this.ask(taskId); return; }
    if (cat === "skill") { const to = this.places.ping("skills"); if (to) this.launch("skill", head, to); else this.popBadge(f.g, "skill", color, 2.9); return; }
    if (cat === "team") this.popBadge(f.g, "team", color, 2.9);
  }

  private ask(taskId: string): void {
    const f = this.figureOf(taskId); if (!f) return;
    const to = this.places.ping("approvals");
    if (to) this.launch("you", this.headOf(f), to, () => { this.places.ping("approvals"); });
    this.pop(f.g, "asks you", this.css("destructive"), 3.9);
  }

  private deliver(taskId: string, agent: string): void {
    const f = this.figureOf(taskId) ?? this.figureByAgent(agent); if (!f) return;
    this.streak += 1;
    const streak = this.streak;
    this.launch("out", this.headOf(f), this.tray.pos.clone().setY(1.2), () => {
      this.stack();
      this.burst(this.tray.pos.clone().setY(1.4), [this.css("primary"), this.css("chart-2"), this.css("warning"), this.css("card")]);
      if (streak > 1 && streak % 3 === 0) this.pop(this.tray.g, `streak ×${streak}`, this.css("success"), 4.2);
    });
  }

  private talk(from: string, to: string): void {
    const a = this.figureByAgent(from), b = this.figureByAgent(to); if (!a || !b) return;
    const color = this.css(CAT_TOKEN.team);
    this.beam(this.headOf(a), b.pos.clone().setY(1.7), color, 3.5, 4);
    this.launch("team", this.headOf(a), b.pos.clone().setY(1.9), () => { this.setBubble(b, `message from ${from}`, "reads and replies", color); b.heard = 2.5; });
  }

  private finish(taskId: string, outcome: "ok" | "failed", tokens: number): void {
    const f = this.figureOf(taskId); if (!f) return;
    if (outcome === "failed") this.streak = 0;
    if (tokens > 0) this.pop(f.g, `+${formatTokens(tokens)} tokens`, this.css("muted-foreground"), 4.6);
    const c = outcome === "ok" ? this.css("success") : this.css("destructive");
    this.pop(f.g, outcome === "ok" ? "done ✓" : "failed", c, 3.9);
    this.sendBack(f, c);
  }

  // ── effects ──

  private glyph(kind: ToolCategory): THREE.Object3D {
    const c = this.tok(CAT_TOKEN[kind]);
    const em = (o: THREE.MeshStandardMaterialParameters = {}) => this.mat(c, { emissive: col(c), emissiveIntensity: 0.4, ...o });
    if (kind === "out") {
      const g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.03, 0.62), this.mat(this.tok("card"))));
      const b = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.034, 0.12), this.mat(c)); b.position.z = -0.25; g.add(b); return g;
    }
    if (kind === "data") return new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 0.5, 20), em({ emissiveIntensity: 0.3 }));
    if (kind === "vault") { const g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.TorusGeometry(0.18, 0.07, 8, 20), em())); const s = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.08, 0.08), this.mat(c)); s.position.x = 0.36; g.add(s); return g; }
    if (kind === "you") return new THREE.Mesh(new THREE.OctahedronGeometry(0.35), em({ emissiveIntensity: 0.6 }));
    const m = new THREE.Mesh(new THREE.ConeGeometry(0.22, 0.7, 3), em({ emissiveIntensity: 0.3 })); m.rotation.x = Math.PI / 2;
    const g = new THREE.Group(); g.add(m); return g;
  }

  private launch(kind: ToolCategory, from: THREE.Vector3, to: THREE.Vector3, then?: () => void): void {
    const m = this.glyph(kind); m.position.copy(from); this.scene.add(m);
    const mid = from.clone().add(to).multiplyScalar(0.5); mid.y = Math.max(from.y, to.y) + 2 + from.distanceTo(to) * 0.12;
    this.flyers.push({ m, a: from.clone(), b: mid, c: to.clone(), p: 0, dur: 0.8 + from.distanceTo(to) * 0.025, then });
  }

  private beam(from: THREE.Vector3, to: THREE.Vector3, color: string, life: number, dots: number): void {
    const mid = from.clone().add(to).multiplyScalar(0.5); mid.y = Math.max(from.y, to.y) + 1.5 + from.distanceTo(to) * 0.15;
    const curve = new THREE.QuadraticBezierCurve3(from.clone(), mid, to.clone());
    const m = new THREE.Mesh(new THREE.TubeGeometry(curve, 32, 0.045, 6, false), new THREE.MeshBasicMaterial({ color: new THREE.Color(color), transparent: true, opacity: 0.75, depthWrite: false }));
    this.scene.add(m);
    const ds: THREE.Mesh[] = [];
    for (let i = 0; i < dots; i++) { const d = new THREE.Mesh(new THREE.SphereGeometry(0.14, 12, 10), new THREE.MeshBasicMaterial({ color: new THREE.Color(color) })); this.scene.add(d); ds.push(d); }
    this.beams.push({ m, curve, dots: ds, life, t: 0 });
  }

  private pop(parent: THREE.Object3D, text: string, color: string, y: number): void {
    const s = this.paint.badge(text, color, this.css("primary-foreground")); s.position.y = y; parent.add(s);
    this.pops.push({ m: s, parent, t: 0, y });
  }

  private popBadge(parent: THREE.Object3D, text: string, color: string, y: number): void { this.pop(parent, text, color, y); }

  private burst(pos: THREE.Vector3, colors: string[]): void {
    const geo = new THREE.PlaneGeometry(0.18, 0.1);
    for (let i = 0; i < 26; i++) {
      const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: new THREE.Color(colors[i % colors.length]), side: THREE.DoubleSide, transparent: true }));
      m.position.copy(pos); this.scene.add(m);
      const a = Math.random() * Math.PI * 2;
      this.confetti.push({ m, v: new THREE.Vector3(Math.cos(a) * (1 + Math.random() * 2), 3 + Math.random() * 3, Math.sin(a) * (1 + Math.random() * 2)), t: 0, spin: Math.random() * 10 });
    }
  }

  private stack(): void {
    const sh = this.tray; if (sh.n >= 60) return;
    const i = sh.n++; const b = this.glyph("out"); const pile = i % 3;
    b.position.set(-0.6 + pile * 0.6, 0.7 + Math.floor(i / 3) * 0.04, 0); b.rotation.y = Math.sin(i * 7.3) * 0.12; sh.g.add(b);
  }

  private drawBoard(): void {
    const b = this.board; if (!b) return; const g = b.c.getContext("2d"); if (!g) return;
    const W = b.c.width, H = b.c.height; const d = this.boardData;
    g.fillStyle = this.css("card"); g.fillRect(0, 0, W, H);
    g.textBaseline = "top";
    g.fillStyle = this.css("foreground"); g.font = this.paint.font(700, 54); g.fillText(d?.title ?? "Costs and tokens", 60, 44);
    g.fillStyle = this.css("muted-foreground"); g.font = this.paint.font(500, 30, true); g.fillText(d?.subtitle ?? "loading…", 520, 60);
    (d?.columns ?? []).slice(0, 4).forEach((c, i) => {
      const x = 60 + i * 430;
      g.fillStyle = this.css("muted"); rr(g, x, 140, 400, 250, 28); g.fill();
      g.fillStyle = this.css("muted-foreground"); g.font = this.paint.font(600, 34); g.fillText(c.label, x + 30, 166);
      g.fillStyle = this.css(c.token); g.font = this.paint.font(700, 84); g.fillText(c.value, x + 30, 212);
      g.fillStyle = this.css("muted-foreground"); g.font = this.paint.font(500, 22, true); g.fillText(c.sub, x + 30, 334);
    });
    if (d?.foot) { g.fillStyle = this.css("muted-foreground"); g.font = this.paint.font(500, 26, true); g.fillText(d.foot, 60, 450); }
    b.tex.needsUpdate = true;
  }

  // ── frame ──

  private frame = (dt: number, t: number): void => {
    if (this.dead) return;
    for (const w of [...this.homes.values(), ...this.workers.values()]) this.tickFigure(w, dt, t);
    if (this.replay) this.tickFigure(this.replay.f, dt, t);
    for (const [k, w] of this.workers) if (w.mode === "gone") { this.scene.remove(w.g); disposeObject(w.g); this.workers.delete(k); this.refreshHomes(); }
    this.tickComps(dt, t); this.tickFx(dt);
    this.places.tick(dt, t);
    this.tickFeed(t);
    // at a screen the agents sitting there would stand in the way
    for (const w of this.workers.values()) w.g.visible = !(this.screenId && w.comp?.id === this.screenId);
    if (this.replay) { const sc = this.screenId ? this.comps.get(this.screenId) : undefined; this.replay.f.g.visible = !(sc && this.replay.f.pos.distanceTo(sc.pos) < 2); }
    this.fitDepth();
    if (this.scaleSetting) this.scale.tick(this.orbit.rad);
    this.atmos(dt, t);
    const fp = this.focusPick; const fa = fp ? this.anchorOf(fp) : null;
    if (fp && fa && (fp.kind === "agent" || fp.kind === "run")) this.orbit.goal.copy(fa.p).setY(FOCUS[fp.kind].lift);
    const hp = this.hoverPick && pickKey(this.hoverPick) !== pickKey(fp) ? this.anchorOf(this.hoverPick) : null;
    this.halo.update(hp, fa, t, dt);
    this.renderer.tick(dt);
    stepOrbit(this.orbit, this.camera, dt);
    this.tickScreen();
    this.renderer.r.render(this.scene, this.camera);
  };

  private tickFigure(a: Figure, dt: number, t: number): void {
    let walking = false;
    if (a.mode === "walk" || a.mode === "back") {
      const tgt = a.path[a.pi];
      if (!tgt) a.pi = a.path.length;
      else {
        const d = tgt.clone().sub(a.pos); const dist = d.length(); const stp = 6 * dt;
        if (dist <= stp) { a.pos.copy(tgt); a.pi++; } else { a.pos.add(d.multiplyScalar(stp / dist)); a.face = Math.atan2(tgt.x - a.pos.x, tgt.z - a.pos.z); walking = true; }
      }
      if (a.pi >= a.path.length) {
        if (a.mode === "walk") {
          a.mode = "work"; a.face = Math.PI;
          if (a.comp) {
            this.setBubble(a, a.comp.id, a.comp.status === "running" ? "sits at the computer" : "wakes the computer", this.css("foreground"));
          }
        } else a.mode = "gone";
      }
    } else if (a.mode === "home") {
      a.face = Math.atan2(-a.home.x, 10 - a.home.z) + Math.sin(t * 0.3 + a.home.x) * 0.5;
    }
    if (a.token) { a.token.p = (a.token.p + dt * 0.35) % 1; const p = a.token.p < 0.5 ? a.token.p * 2 : 2 - a.token.p * 2; a.token.m.position.copy(a.token.curve.getPoint(p)); }
    if (a.heard > 0) { a.heard -= dt; a.head.rotation.y = 0.4 * Math.sin(t * 3); }
    const seated = a.mode === "work" && !!a.comp; a.sit += ((seated ? 1 : 0) - a.sit) * 0.15;
    a.g.position.set(a.pos.x, (walking ? Math.abs(Math.sin(t * 9)) * 0.12 : 0) - a.sit * 0.28, a.pos.z);
    let df = a.face - a.g.rotation.y; while (df > Math.PI) df -= 2 * Math.PI; while (df < -Math.PI) df += 2 * Math.PI; a.g.rotation.y += df * 0.15;
    a.body.rotation.x = walking ? 0.12 : a.mode === "work" ? 0.15 : 0;
    if (a.heard <= 0) a.head.rotation.x = a.mode === "work" ? Math.sin(t * 5) * 0.06 + 0.1 : 0;
    const fp = this.focusPick;
    const followed = !!fp && ((fp.kind === "agent" && fp.id === a.agent) || (fp.kind === "run" && fp.id === a.key) || (fp.kind === "exec" && a.key === `replay:${fp.id}`));
    const ringRgb = followed ? this.tok("primary") : a.asking ? this.tok("destructive") : a.mode === "work" && a.lastCat ? this.tok(CAT_TOKEN[a.lastCat]) : this.shade.lampOff;
    a.ring.color.setRGB(ringRgb.r, ringRgb.g, ringRgb.b);
    const rs = followed || a.asking ? 1.3 + Math.sin(t * 4) * 0.08 : 1; a.ring.opacity = 0.85;
    a.ringMesh.scale.setScalar(rs);
  }

  private tickComps(dt: number, t: number): void {
    const P = this.park; const tmp = this.tmp;
    for (const c of this.comps.values()) {
      let seated: Figure | undefined;
      for (const k of c.users) { const w = this.workers.get(k); if (w && w.mode === "work") { seated = w; break; } }
      const on = c.status === "running" || !!seated;
      c.fx = Math.max(0, c.fx - dt * 2.5); c.on += ((on ? 1 : 0) - c.on) * Math.min(1, dt * 5);
      if (P) {
        const userRgb = seated ? (this.agents.get(seated.agent)?.color ?? this.tok("primary")) : this.tok("primary");
        const k = c.on * (seated ? 0.72 + c.fx * 0.25 + Math.sin(t * 18) * 0.03 : 0.42 + c.fx * 0.3);
        P.screen.setColorAt(c.i, setMix(tmp, this.shade.screenOff, userRgb, Math.min(1, k)));
        const led = on ? this.tok("success") : c.status === "paused" ? this.tok("warning") : c.status === "error" ? this.tok("destructive") : this.tok("muted-foreground");
        P.led.setColorAt(c.i, tmp.setRGB(led.r, led.g, led.b));
        P.desk.setColorAt(c.i, setMix(tmp, this.shade.deskOff, this.tok("card"), c.on));
      }
      c.glow.visible = c.cone.visible = c.on > 0.02;
      c.glowMat.opacity = c.on * 0.35; c.coneMat.opacity = c.on * (0.08 + c.fx * 0.12);
      const showLab = on && !seated;
      if (showLab && !c.lab) { c.lab = this.paint.pill(c.id, this.css("success"), 0.42); c.lab.position.set(0, 2.05, 0); c.g.add(c.lab); }
      if (!showLab && c.lab) { c.g.remove(c.lab); disposeObject(c.lab); c.lab = null; }
    }
    if (P) for (const m of [P.screen, P.led, P.desk]) if (m.instanceColor) m.instanceColor.needsUpdate = true;
  }

  private tickFx(dt: number): void {
    const q = new THREE.Vector3();
    this.flyers = this.flyers.filter((f) => {
      f.p += dt / f.dur; const p = Math.min(1, f.p); const u = 1 - p;
      q.copy(f.a).multiplyScalar(u * u).addScaledVector(f.b, 2 * u * p).addScaledVector(f.c, p * p);
      f.m.lookAt(q); f.m.position.copy(q); f.m.rotation.z += dt * 3;
      if (p >= 1) { this.scene.remove(f.m); disposeObject(f.m); f.then?.(); return false; }
      return true;
    });
    this.beams = this.beams.filter((b) => {
      b.t += dt; const f = b.t / b.life;
      (b.m.material as THREE.MeshBasicMaterial).opacity = 0.75 * Math.max(0, 1 - Math.max(0, f - 0.6) / 0.4);
      b.dots.forEach((d, i) => { d.position.copy(b.curve.getPoint((b.t * 0.9 + i / b.dots.length) % 1)); d.visible = f < 0.95; });
      if (f >= 1) { this.scene.remove(b.m); disposeObject(b.m); for (const d of b.dots) { this.scene.remove(d); disposeObject(d); } return false; }
      return true;
    });
    this.pops = this.pops.filter((p) => {
      p.t += dt; p.m.position.y = p.y + p.t * 1.2; p.m.material.opacity = Math.max(0, 1 - p.t / 1.6);
      if (p.t > 1.6) { p.parent.remove(p.m); disposeObject(p.m); return false; }
      return true;
    });
    this.confetti = this.confetti.filter((c) => {
      c.t += dt; c.v.y -= 9 * dt; c.m.position.addScaledVector(c.v, dt); c.m.rotation.x += c.spin * dt; c.m.rotation.y += c.spin * dt * 0.7;
      (c.m.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 1 - c.t / 1.8);
      if (c.t > 1.8) { this.scene.remove(c.m); (c.m.material as THREE.Material).dispose(); return false; }
      return true;
    });
  }

  private atmos(dt: number, t: number): void {
    this.energy += (this.pace.energy - this.energy) * Math.min(1, dt * 0.8);
    const E = this.energy, F = this.pace.efficacy;
    const calm = this.surface(this.theme.dark ? 0.04 : 0.12);
    const mid = mixRgb(this.surface(0.05), this.tok("primary"), 0.1);
    const hot = mixRgb(this.surface(0.05), this.tok("warning"), 0.22);
    const bg = E < 0.5 ? mixRgb(calm, mid, E * 2) : mixRgb(mid, hot, (E - 0.5) * 2);
    (this.scene.background as THREE.Color).setRGB(bg.r, bg.g, bg.b); (this.scene.fog as THREE.Fog).color.setRGB(bg.r, bg.g, bg.b);
    const base = this.theme.dark ? 0.7 : 0.95;
    this.hemi.intensity = base + E * 0.5; this.sun.intensity = base + E * 0.75; this.sun.color.setRGB(1, 1 - E * 0.07, 1 - E * 0.18);
    const lc = F > 0.75 ? this.tok("success") : F > 0.45 ? this.tok("warning") : this.tok("destructive");
    const B = this.bulbs;
    if (B) {
      const lit = Math.round(E * B.count);
      for (let i = 0; i < B.count; i++) {
        if (i < lit) setMix(this.tmp, lc, this.shade.white, 0.12 + Math.sin(t * 3 + i * 0.4) * 0.12 * E); else this.tmp.setRGB(this.shade.lampOff.r, this.shade.lampOff.g, this.shade.lampOff.b);
        B.setColorAt(i, this.tmp);
      }
      if (B.instanceColor) B.instanceColor.needsUpdate = true;
    }
    this.edge.emissive.setRGB(lc.r, lc.g, lc.b); this.edge.color.setRGB(lc.r, lc.g, lc.b); this.edge.emissiveIntensity = 0.2 + E * 1.2;
    this.sparkMat.opacity = Math.max(0, E - 0.15) * 0.9;
    const sc = F > 0.6 ? this.tok("warning") : this.tok("destructive"); this.sparkMat.color.setRGB(sc.r, sc.g, sc.b);
    this.spark.visible = this.sparkMat.opacity > 0.01;
    const pa = this.spark.geometry.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pa.count; i++) { let y = pa.getY(i) + dt * this.sparkV[i] * (0.3 + E); if (y > 9) y = 0.5; pa.setY(i, y); }
    pa.needsUpdate = true;
  }
}

function miniPcGeometry(): THREE.BufferGeometry {
  const s = new THREE.Shape(); const w = 0.56, r = 0.11, h = w / 2;
  s.moveTo(-h + r, -h); s.lineTo(h - r, -h); s.quadraticCurveTo(h, -h, h, -h + r); s.lineTo(h, h - r); s.quadraticCurveTo(h, h, h - r, h);
  s.lineTo(-h + r, h); s.quadraticCurveTo(-h, h, -h, h - r); s.lineTo(-h, -h + r); s.quadraticCurveTo(-h, -h, -h + r, -h);
  const g = new THREE.ExtrudeGeometry(s, { depth: 0.13, bevelEnabled: true, bevelThickness: 0.025, bevelSize: 0.025, bevelSegments: 3, curveSegments: 8 });
  g.rotateX(-Math.PI / 2);
  return g;
}
