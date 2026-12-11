/**
 * The instance's own things on the Activity map, built from what it really has (nothing here is
 * specific to one instance):
 * - the task board: the tasks of the chosen period in columns by state (queued, running, in
 *   review, done, failed), a tile each in its agent's colour, sliding to its new column when its
 *   state changes;
 * - the missions: a tower each, a floor per task, lit as its tasks finish;
 * - the data sources: a building each, as tall as its data is heavy;
 * - the connectors: a pylon each, lit while an agent uses it;
 * - the approvals waiting for a person: a pile of papers;
 * - the files: a stack of folders per root (the workspace, .polpo, storage volumes), as tall as it is heavy;
 * - the skills: a bookshelf, a book each, thicker the more agents use it;
 * - the automations: a clock per schedule, a hook per trigger, lit when they fire.
 * The places stand on the front arc of the disc, facing the viewer; only the ones the instance has
 * are built (the task board always is).
 */
import * as THREE from "three";
import type { SceneTheme, SceneToken, Rgb } from "./scene-theme";
import { mixRgb } from "./scene-theme";
import { Paint, col, disposeObject, fit, rr, tag, type WorldPick } from "./kit";

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export type ColumnKey = "queue" | "running" | "review" | "done" | "failed";

export const TASK_COLUMNS: ReadonlyArray<{ key: ColumnKey; title: string; token: SceneToken; statuses: readonly string[] }> = [
  { key: "queue", title: "Queued", token: "muted-foreground", statuses: ["draft", "pending", "assigned", "awaiting_approval", "paused"] },
  { key: "running", title: "Running", token: "primary", statuses: ["in_progress"] },
  { key: "review", title: "In review", token: "warning", statuses: ["review"] },
  { key: "done", title: "Done", token: "success", statuses: ["done"] },
  { key: "failed", title: "Failed", token: "destructive", statuses: ["failed", "cancelled"] },
];

export function columnOf(status: string): ColumnKey {
  return TASK_COLUMNS.find((c) => c.statuses.includes(status))?.key ?? "queue";
}

export interface MapTask { id: string; title: string; status: string; agent: string; missionId?: string; at: number }
export interface MapMission { id: string; name: string; status: string; tasks: ReadonlyArray<{ status: string }> }
export interface MapData { id: string; name: string; kind: string; sizeBytes?: number; tables?: number }
export interface MapConnector { id: string; name: string; enabled: boolean }
export interface MapFileRoot { id: string; name: string; files?: number; size?: number; volume: boolean }
export interface MapSkill { name: string; agents: number }
export interface MapAutomation { kind: "schedule" | "trigger"; id: string; name: string; enabled: boolean; failed: boolean }

export interface PlacesInput {
  tasks: MapTask[];
  missions: MapMission[];
  data: MapData[];
  connectors: MapConnector[];
  /** Approvals waiting for a person. */
  approvals: number;
  files: MapFileRoot[];
  skills: MapSkill[];
  automations: MapAutomation[];
  /** The period the board shows ("last 24 hours"). */
  period: string;
}

export type PlaceKey = "tasks" | "missions" | "data" | "connectors" | "approvals" | "files" | "skills" | "automations";

export const PLACE_TITLE: Record<PlaceKey, string> = {
  tasks: "Tasks", missions: "Missions", data: "Data", connectors: "Connectors", approvals: "Approvals",
  files: "Files", skills: "Skills", automations: "Automations",
};

/** Most of each thing drawn (the rest is in the panels and the search). */
export const PLACE_MAX = { missions: 6, data: 6, connectors: 8, perColumn: 36, files: 6, skills: 48, automations: 10 } as const;

export function emptyPlaces(): PlacesInput { return { tasks: [], missions: [], data: [], connectors: [], approvals: 0, files: [], skills: [], automations: [], period: "" }; }

export function formatBytes(n: number | undefined): string {
  if (n === undefined) return "—";
  const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0; let x = n;
  while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; }
  return `${x >= 100 || i === 0 ? Math.round(x) : x.toFixed(1)} ${u[i]}`;
}

const BOARD = { w: 12, h: 5.4, base: 0.6, head: 0.85, cols: 5, across: 3, rows: 12, tw: 0.66, th: 0.3, gx: 0.08, gy: 0.06 } as const;

/** How wide each place is along the arc. */
function widths(input: PlacesInput): Array<{ key: PlaceKey; w: number }> {
  const out: Array<{ key: PlaceKey; w: number }> = [{ key: "tasks", w: BOARD.w + 1.5 }];
  const nm = Math.min(PLACE_MAX.missions, input.missions.length); if (nm) out.push({ key: "missions", w: nm * 2.3 + 1.6 });
  out.push({ key: "approvals", w: 4.2 });
  const nd = Math.min(PLACE_MAX.data, input.data.length); if (nd) out.push({ key: "data", w: nd * 2.6 + 1.6 });
  const nc = Math.min(PLACE_MAX.connectors, input.connectors.length); if (nc) out.push({ key: "connectors", w: nc * 1.9 + 1.6 });
  const nf = Math.min(PLACE_MAX.files, input.files.length); if (nf) out.push({ key: "files", w: nf * 2.4 + 1.6 });
  if (input.skills.length) out.push({ key: "skills", w: 6.2 });
  const na = Math.min(PLACE_MAX.automations, input.automations.length); if (na) out.push({ key: "automations", w: na * 1.7 + 1.6 });
  return out;
}

/** The front arc runs on both sides of the costs board: from the far left round to the far right. */
const ARC = { a0: Math.PI * 0.95, gapHi: Math.PI * 0.6, gapLo: Math.PI * 0.4, a1: Math.PI * 0.05 } as const;
const GAP = 1.4;
const inset = 6.8;

/** The disc radius the places need on the front arc. */
export function placesRadius(input: PlacesInput): number {
  const total = widths(input).reduce((s, x) => s + x.w + GAP, 0);
  const span = (ARC.a0 - ARC.gapHi) + (ARC.gapLo - ARC.a1);
  return total / (span * 0.9) + inset;
}

interface Spot { key: PlaceKey; g: THREE.Group; pos: THREE.Vector3; w: number; h: number; card: THREE.Sprite | null }
interface Item { kind: "mission" | "data" | "connector" | "approvals" | "files" | "schedule" | "trigger"; id: string; g: THREE.Group; pos: THREE.Vector3; h: number; hold: number; k: number; glow?: THREE.MeshStandardMaterial }

/** One tile on the board. */
interface Tile { id: string; i: number; cur: THREE.Vector3; tgt: THREE.Vector3; rgb: Rgb; running: boolean; moving: boolean }

export class Places {
  readonly group = new THREE.Group();
  private theme: SceneTheme;
  private paint: Paint;
  private agentRgb: (name: string) => Rgb;
  private input: PlacesInput = emptyPlaces();
  private spots = new Map<PlaceKey, Spot>();
  private items = new Map<string, Item>();
  private structure = "";
  private R = 30;
  // the board
  private tiles = new Map<string, Tile>();
  private free: number[] = [];
  private tileMesh: THREE.InstancedMesh | null = null;
  private pickIds: WorldPick[] = [];
  private head: { c: HTMLCanvasElement; tex: THREE.CanvasTexture } | null = null;
  private boardGroup: THREE.Group | null = null;
  private dirty = false;
  private focusId: string | null = null;
  private hoverId: string | null = null;
  private m4 = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private s = new THREE.Vector3();
  private c = new THREE.Color();
  private paper: { g: THREE.Group; n: number } | null = null;

  constructor(theme: SceneTheme, paint: Paint, agentRgb: (name: string) => Rgb) {
    this.theme = theme; this.paint = paint; this.agentRgb = agentRgb;
  }

  /** Every pickable object of the places. */
  pickables(): THREE.Object3D[] { return [this.group]; }

  /** The places face the viewer in front of the disc (where the camera starts), not the office. */
  private frontAngle(at: THREE.Vector3): number { return Math.atan2(-at.x, this.R * 3 - at.z); }

  private tok(t: SceneToken): Rgb { return this.theme.rgb[t]; }
  private css(t: SceneToken): string { return this.theme.css[t]; }
  private surface(t: number): Rgb { return mixRgb(this.theme.rgb.background, this.theme.rgb.foreground, t); }
  private mat(c: Rgb, o: THREE.MeshStandardMaterialParameters = {}) { return new THREE.MeshStandardMaterial({ color: col(c), roughness: 0.8, ...o }); }

  /** What makes the places' shapes (a change rebuilds them; the rest updates in place). */
  private shapeOf(i: PlacesInput): string {
    const mi = i.missions.slice(0, PLACE_MAX.missions).map((m) => `${m.id}:${m.name}:${m.tasks.map((t) => t.status[0]).join("")}`).join(",");
    const da = i.data.slice(0, PLACE_MAX.data).map((d) => `${d.id}:${d.name}:${d.sizeBytes ?? "?"}:${d.tables ?? "?"}`).join(",");
    const co = i.connectors.slice(0, PLACE_MAX.connectors).map((c) => `${c.id}:${c.enabled ? 1 : 0}`).join(",");
    const fi = i.files.slice(0, PLACE_MAX.files).map((f) => `${f.id}:${f.name}:${f.size ?? "?"}`).join(",");
    const sk = i.skills.slice(0, PLACE_MAX.skills).map((k) => `${k.name}:${k.agents}`).join(",");
    const au = i.automations.slice(0, PLACE_MAX.automations).map((a) => `${a.kind}:${a.id}:${a.enabled ? 1 : 0}:${a.failed ? 1 : 0}`).join(",");
    return `${this.R}|${mi}|${da}|${co}|${Math.min(12, i.approvals)}|${i.period}|${fi}|${sk}|${au}`;
  }

  /** Build (or rebuild) on a disc of radius R. */
  build(R: number, input: PlacesInput): void {
    this.R = R; this.input = input;
    this.clear();
    this.structure = this.shapeOf(input);
    const list = widths(input);
    const RS = R - inset;
    // walk the arc outwards from the costs board: the first places (the task board) closest to the
    // middle, on the left; then the right side once the left is full
    let a = ARC.gapHi; let side: "left" | "right" = "left";
    for (const { key, w } of list) {
      const da = (w + GAP) / RS;
      if (side === "left" && a + da > ARC.a0) { side = "right"; a = ARC.gapLo; }
      const mid = side === "left" ? a + da / 2 : a - da / 2;
      a = side === "left" ? a + da : a - da;
      const pos = new THREE.Vector3(Math.cos(mid) * RS, 0, Math.sin(mid) * RS);
      const g = new THREE.Group(); g.position.copy(pos); g.rotation.y = this.frontAngle(pos); this.group.add(g); g.updateMatrixWorld(true);
      const floor = new THREE.Mesh(new THREE.PlaneGeometry(w, 4.6).rotateX(-Math.PI / 2), this.mat(mixRgb(this.tok("card"), this.tok("primary"), 0.06)));
      floor.position.y = 0.011; floor.receiveShadow = true; g.add(floor); tag(floor, "place", key);
      const spot: Spot = { key, g, pos, w, h: key === "tasks" ? BOARD.base + BOARD.h : 4, card: null };
      this.spots.set(key, spot);
      if (key === "tasks") this.buildBoard(g);
      else if (key === "missions") this.buildMissions(g, w);
      else if (key === "data") this.buildData(g, w);
      else if (key === "connectors") this.buildConnectors(g, w);
      else if (key === "files") this.buildFiles(g);
      else if (key === "skills") this.buildSkills(g);
      else if (key === "automations") this.buildAutomations(g);
      else this.buildApprovals(g);
      this.setCard(spot);
    }
    this.setTasks(input.tasks);
  }

  private clear(): void {
    for (const ch of [...this.group.children]) { this.group.remove(ch); disposeObject(ch); }
    this.spots.clear(); this.items.clear(); this.tiles.clear(); this.free = []; this.tileMesh = null; this.pickIds = [];
    this.head = null; this.boardGroup = null; this.paper = null;
  }

  /** New data: shapes rebuild only when what they show changes; the board's tiles move in place. */
  update(input: PlacesInput): void {
    const shape = this.shapeOf(input);
    const radiusOk = placesRadius(input) <= this.R + 0.01;
    this.input = input;
    if (!radiusOk) return; // the scene rebuilds with a bigger disc (see MapScene.setPlaces)
    if (shape !== this.structure) { this.build(this.R, input); return; }
    this.setTasks(input.tasks);
    const spot = this.spots.get("tasks"); if (spot) this.setCard(spot);
  }

  /** The current input fits the disc built with radius R. */
  fits(R: number): boolean { return placesRadius(this.input) <= R + 0.01; }

  private setCard(spot: Spot): void {
    if (spot.card) { spot.g.remove(spot.card); disposeObject(spot.card); }
    const i = this.input;
    const sub = spot.key === "tasks" ? `${i.tasks.length} · ${i.period || "now"}`
      : spot.key === "missions" ? `${i.missions.length} active`
      : spot.key === "data" ? `${i.data.length} source${i.data.length === 1 ? "" : "s"} · ${formatBytes(i.data.reduce((s, d) => s + (d.sizeBytes ?? 0), 0))}`
      : spot.key === "connectors" ? `${i.connectors.filter((c) => c.enabled).length} on of ${i.connectors.length}`
      : spot.key === "files" ? `${i.files.reduce((s, f) => s + (f.files ?? 0), 0).toLocaleString("en-US")} files · ${formatBytes(i.files.reduce((s, f) => s + (f.size ?? 0), 0))}`
      : spot.key === "skills" ? `${i.skills.length} · ${i.skills.filter((k) => k.agents > 0).length} in use`
      : spot.key === "automations" ? [plural(i.automations.filter((a) => a.kind === "schedule").length, "schedule"), plural(i.automations.filter((a) => a.kind === "trigger").length, "trigger")].join(" · ")
      : i.approvals ? `${i.approvals} waiting for you` : "nothing waiting";
    const token: SceneToken = spot.key === "approvals" ? (i.approvals ? "destructive" : "muted-foreground") : spot.key === "data" ? "info" : spot.key === "connectors" ? "chart-2"
      : spot.key === "files" ? "chart-3" : spot.key === "skills" ? "chart-5" : spot.key === "automations" ? "chart-1" : "primary";
    spot.card = this.paint.card(PLACE_TITLE[spot.key], sub, this.css(token), 1.2);
    spot.card.position.set(0, spot.h + 1.3, 0); spot.g.add(spot.card); tag(spot.card, "place", spot.key);
  }

  // ── task board ──

  private buildBoard(g: THREE.Group): void {
    const B = BOARD; const bg = new THREE.Group(); g.add(bg); this.boardGroup = bg;
    const leg = this.mat(this.surface(0.22));
    for (const x of [-B.w / 2 + 0.4, B.w / 2 - 0.4]) { const l = new THREE.Mesh(new THREE.BoxGeometry(0.16, B.base + 0.4, 0.16), leg); l.position.set(x, (B.base + 0.4) / 2, -0.15); l.castShadow = true; bg.add(l); }
    const back = new THREE.Mesh(new THREE.BoxGeometry(B.w + 0.3, B.h + 0.3, 0.12), this.mat(this.surface(0.14)));
    back.position.set(0, B.base + B.h / 2, -0.08); back.castShadow = true; back.receiveShadow = true; bg.add(back); tag(back, "place", "tasks");
    const cw = 2400, ch = Math.round((2400 * B.h) / B.w);
    const c = document.createElement("canvas"); c.width = cw; c.height = ch;
    const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8;
    const face = new THREE.Mesh(new THREE.PlaneGeometry(B.w, B.h), new THREE.MeshBasicMaterial({ map: tex }));
    face.position.set(0, B.base + B.h / 2, -0.015); bg.add(face); tag(face, "place", "tasks");
    this.head = { c, tex };
    const cap = B.cols * PLACE_MAX.perColumn;
    const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(B.tw, B.th, 0.06), new THREE.MeshStandardMaterial({ color: col({ r: 1, g: 1, b: 1 }), roughness: 0.6 }), cap);
    mesh.castShadow = false; mesh.receiveShadow = false;
    this.m4.makeScale(0, 0, 0);
    for (let i = 0; i < cap; i++) { mesh.setMatrixAt(i, this.m4); mesh.setColorAt(i, col(this.tok("card"))); this.free.push(cap - 1 - i); }
    mesh.frustumCulled = false; bg.add(mesh);
    mesh.userData.pickIds = this.pickIds; this.tileMesh = mesh;
  }

  /** Where tile j of column ci sits, in the board's own frame. */
  private slot(ci: number, j: number): THREE.Vector3 {
    const B = BOARD; const colW = (B.w - 0.6) / B.cols;
    const cx = -B.w / 2 + 0.3 + (ci + 0.5) * colW;
    const across = j % B.across, row = Math.floor(j / B.across);
    return new THREE.Vector3(cx + (across - (B.across - 1) / 2) * (B.tw + B.gx), B.base + B.h - B.head - 0.2 - row * (B.th + B.gy), 0.06);
  }

  private setTasks(tasks: MapTask[]): void {
    if (!this.tileMesh) return;
    const byCol = new Map<ColumnKey, MapTask[]>(TASK_COLUMNS.map((c) => [c.key, []]));
    for (const t of tasks) byCol.get(columnOf(t.status))!.push(t);
    const shown = new Set<string>();
    const counts: Array<{ n: number; more: number }> = [];
    TASK_COLUMNS.forEach((colDef, ci) => {
      const list = byCol.get(colDef.key)!.sort((a, b) => b.at - a.at);
      const vis = list.slice(0, PLACE_MAX.perColumn);
      counts.push({ n: list.length, more: list.length - vis.length });
      vis.forEach((t, j) => {
        shown.add(t.id);
        let tile = this.tiles.get(t.id);
        const tgt = this.slot(ci, j);
        const base = this.agentRgb(t.agent);
        const rgb = colDef.key === "done" ? mixRgb(base, this.tok("card"), 0.35) : colDef.key === "queue" ? mixRgb(base, this.tok("card"), 0.55)
          : colDef.key === "failed" ? mixRgb(base, this.tok("destructive"), 0.45) : base;
        if (!tile) {
          const i = this.free.pop(); if (i === undefined) return;
          // a new tile drops in from above its slot
          tile = { id: t.id, i, cur: tgt.clone().add(new THREE.Vector3(0, 0.8, 0.6)), tgt, rgb, running: false, moving: true };
          this.tiles.set(t.id, tile);
        }
        if (!tile.tgt.equals(tgt)) { tile.tgt.copy(tgt); tile.moving = true; }
        tile.rgb = rgb; tile.running = colDef.key === "running";
        this.pickIds[tile.i] = { kind: "task", id: t.id };
      });
    });
    for (const [id, tile] of this.tiles) {
      if (shown.has(id)) continue;
      this.m4.makeScale(0, 0, 0); this.tileMesh.setMatrixAt(tile.i, this.m4);
      delete this.pickIds[tile.i]; this.free.push(tile.i); this.tiles.delete(id);
    }
    this.tileMesh.instanceMatrix.needsUpdate = true;
    this.dirty = true;
    this.drawHead(counts);
  }

  private drawHead(counts: Array<{ n: number; more: number }>): void {
    const h = this.head; if (!h) return; const g = h.c.getContext("2d"); if (!g) return;
    const W = h.c.width, H = h.c.height, k = W / BOARD.w;
    g.fillStyle = this.css("card"); g.fillRect(0, 0, W, H);
    const colW = ((BOARD.w - 0.6) / BOARD.cols) * k;
    TASK_COLUMNS.forEach((c, i) => {
      const x = 0.3 * k + i * colW;
      g.fillStyle = this.css("muted"); rr(g, x + 10, 14, colW - 20, H - 28, 26); g.fill();
      g.fillStyle = this.css(c.token); rr(g, x + 10, 14, colW - 20, 14, 7); g.fill();
      g.textBaseline = "top"; g.fillStyle = this.css("foreground"); g.font = this.paint.font(700, 52);
      g.fillText(fit(g, c.title, colW - 160), x + 34, 48);
      const cnt = counts[i]; const label = cnt ? String(cnt.n) : "0";
      g.font = this.paint.font(700, 52); g.fillStyle = this.css(c.token); g.textAlign = "right"; g.fillText(label, x + colW - 34, 48); g.textAlign = "left";
      if (cnt && cnt.more > 0) { g.fillStyle = this.css("muted-foreground"); g.font = this.paint.font(500, 34, true); g.fillText(`+${cnt.more} more`, x + 34, H - 70); }
    });
    h.tex.needsUpdate = true;
  }

  /** The tile a pick points at, in world coordinates (null: not on the board). */
  tileWorld(id: string): THREE.Vector3 | null {
    const tile = this.tiles.get(id); if (!tile || !this.boardGroup) return null;
    return this.boardGroup.localToWorld(tile.cur.clone());
  }

  setFocus(p: WorldPick | null): void { this.focusId = p?.kind === "task" ? p.id : null; this.dirty = true; }
  setHover(p: WorldPick | null): void { const id = p?.kind === "task" ? p.id : null; if (id !== this.hoverId) { this.hoverId = id; this.dirty = true; } }

  // ── missions, data, connectors, approvals ──

  private row(n: number, step: number): number[] { return Array.from({ length: n }, (_, i) => (i - (n - 1) / 2) * step); }

  private buildMissions(g: THREE.Group, _w: number): void {
    const list = this.input.missions.slice(0, PLACE_MAX.missions);
    const xs = this.row(list.length, 2.3);
    const floorGeo = new THREE.BoxGeometry(1.2, 0.26, 1.2);
    list.forEach((m, i) => {
      const t = new THREE.Group(); t.position.set(xs[i], 0, 0); g.add(t); tag(t, "mission", m.id);
      const base = new THREE.Mesh(new THREE.CylinderGeometry(0.95, 1.05, 0.25, 32), this.mat(this.tok("card"))); base.position.y = 0.125; base.castShadow = true; t.add(base);
      const order = (s: string) => (s === "done" ? 0 : s === "failed" || s === "cancelled" ? 1 : s === "in_progress" ? 2 : s === "review" ? 3 : 4);
      const tasks = [...m.tasks].sort((a, b) => order(a.status) - order(b.status));
      const n = Math.max(1, Math.min(14, tasks.length)); const per = tasks.length / n || 1;
      let glow: THREE.MeshStandardMaterial | undefined;
      for (let f = 0; f < n; f++) {
        const s = tasks[Math.floor(f * per)]?.status ?? "pending";
        const tokn: SceneToken = s === "done" ? "success" : s === "failed" || s === "cancelled" ? "destructive" : s === "in_progress" ? "primary" : s === "review" ? "warning" : "muted";
        const lit = tokn !== "muted";
        const mat = this.mat(lit ? this.tok(tokn) : this.surface(0.12), lit ? { emissive: col(this.tok(tokn)), emissiveIntensity: tokn === "primary" ? 0.35 : 0.08 } : {});
        if (tokn === "primary") glow = mat;
        const fl = new THREE.Mesh(floorGeo, mat); fl.position.y = 0.4 + f * 0.3; fl.castShadow = true; t.add(fl);
      }
      const top = 0.4 + n * 0.3;
      const done = m.tasks.filter((x) => x.status === "done").length;
      const lab = this.paint.pill(`${m.name.length > 22 ? m.name.slice(0, 21) + "…" : m.name} · ${done}/${m.tasks.length}`, this.css(glow ? "primary" : done === m.tasks.length && m.tasks.length ? "success" : "muted-foreground"), 0.42);
      lab.position.y = top + 0.6; t.add(lab);
      this.items.set(`mission:${m.id}`, { kind: "mission", id: m.id, g: t, pos: g.localToWorld(new THREE.Vector3(xs[i], 0, 0)), h: top, hold: 0, k: 0, glow });
    });
    const spot = this.spots.get("missions"); if (spot) spot.h = Math.max(3, ...[...this.items.values()].filter((x) => x.kind === "mission").map((x) => x.h + 0.6));
  }

  private buildData(g: THREE.Group, _w: number): void {
    const list = this.input.data.slice(0, PLACE_MAX.data);
    const xs = this.row(list.length, 2.6);
    let tallest = 2;
    list.forEach((d, i) => {
      const t = new THREE.Group(); t.position.set(xs[i], 0, 0); g.add(t); tag(t, "data", d.id);
      const known = d.sizeBytes !== undefined;
      const height = known ? Math.max(1.2, Math.min(6.5, 1.2 + Math.log10(Math.max(1, d.sizeBytes! / 1e4)) * 0.9)) : 1.6;
      const c = this.tok("info");
      const n = 3; const seg = height / n;
      let glow: THREE.MeshStandardMaterial | undefined;
      for (let k = 0; k < n; k++) {
        const mat = this.mat(mixRgb(c, this.tok("card"), known ? k * 0.25 : 0.6), { emissive: col(c), emissiveIntensity: 0.02 });
        if (k === n - 1) glow = mat;
        const cy = new THREE.Mesh(new THREE.CylinderGeometry(0.85, 0.85, seg - 0.08, 36), mat); cy.position.y = seg * k + seg / 2 + 0.02; cy.castShadow = true; t.add(cy);
      }
      const lab = this.paint.card(d.name, known ? `${formatBytes(d.sizeBytes)}${d.tables !== undefined ? ` · ${d.tables} table${d.tables === 1 ? "" : "s"}` : ""}` : `${d.kind} · measuring…`, this.css("info"), 0.75);
      lab.position.y = height + 0.8; t.add(lab);
      tallest = Math.max(tallest, height + 1.2);
      this.items.set(`data:${d.id}`, { kind: "data", id: d.id, g: t, pos: g.localToWorld(new THREE.Vector3(xs[i], 0, 0)), h: height, hold: 0, k: 0, glow });
    });
    const spot = this.spots.get("data"); if (spot) spot.h = tallest;
  }

  private buildConnectors(g: THREE.Group, _w: number): void {
    const list = this.input.connectors.slice(0, PLACE_MAX.connectors);
    const xs = this.row(list.length, 1.9);
    const c = this.tok("chart-2");
    list.forEach((cn, i) => {
      const t = new THREE.Group(); t.position.set(xs[i], 0, 0); g.add(t); tag(t, "connector", cn.id);
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.5, 2.2, 0.5), this.mat(this.surface(cn.enabled ? 0.25 : 0.12))); post.position.y = 1.1; post.castShadow = true; t.add(post);
      const glow = this.mat(cn.enabled ? c : this.surface(0.2), { emissive: col(c), emissiveIntensity: cn.enabled ? 0.12 : 0 });
      const head = new THREE.Mesh(new THREE.SphereGeometry(0.42, 20, 16), glow); head.position.y = 2.6; head.castShadow = true; t.add(head);
      const lab = this.paint.pill(cn.name.length > 18 ? cn.name.slice(0, 17) + "…" : cn.name, this.css(cn.enabled ? "chart-2" : "muted-foreground"), 0.36);
      lab.position.y = 3.4; t.add(lab);
      this.items.set(`connector:${cn.id}`, { kind: "connector", id: cn.id, g: t, pos: g.localToWorld(new THREE.Vector3(xs[i], 0, 0)), h: 3, hold: 0, k: 0, glow });
    });
    const spot = this.spots.get("connectors"); if (spot) spot.h = 3.2;
  }

  private buildApprovals(g: THREE.Group): void {
    const desk = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.9, 1.2), this.mat(this.tok("card"))); desk.position.y = 0.45; desk.castShadow = true; g.add(desk); tag(desk, "place", "approvals");
    const pile = new THREE.Group(); pile.position.y = 0.9; g.add(pile); tag(pile, "place", "approvals");
    const n = Math.min(12, this.input.approvals);
    const geo = new THREE.BoxGeometry(0.7, 0.05, 0.95);
    for (let i = 0; i < n; i++) {
      const p = new THREE.Mesh(geo, this.mat(i === n - 1 ? mixRgb(this.tok("card"), this.tok("destructive"), 0.25) : this.tok("card")));
      p.position.set(Math.sin(i * 7.1) * 0.05, 0.03 + i * 0.06, Math.cos(i * 5.3) * 0.05); p.rotation.y = Math.sin(i * 3.7) * 0.15; p.castShadow = true; pile.add(p);
    }
    this.paper = { g: pile, n };
    const spot = this.spots.get("approvals"); if (spot) spot.h = 2.2;
    this.items.set("approvals:", { kind: "approvals", id: "", g: pile, pos: g.localToWorld(new THREE.Vector3(0, 0, 0)), h: 1.2 + n * 0.06, hold: 0, k: 0 });
  }

  private buildFiles(g: THREE.Group): void {
    const list = this.input.files.slice(0, PLACE_MAX.files);
    const xs = this.row(list.length, 2.4);
    const c = this.tok("chart-3");
    let tallest = 2;
    const geo = new THREE.BoxGeometry(1.5, 1, 1.1);
    list.forEach((f, i) => {
      const t = new THREE.Group(); t.position.set(xs[i], 0, 0); g.add(t); tag(t, "files", f.id);
      // a folder per order of magnitude of its weight: 1 under 1 MB, up to 8 from 100 GB
      const known = f.size !== undefined;
      const n = known ? Math.max(1, Math.min(8, Math.round(Math.log10(Math.max(1, f.size! / 1e5))) + 1)) : 1;
      let glow: THREE.MeshStandardMaterial | undefined;
      for (let k = 0; k < n; k++) {
        const mat = this.mat(mixRgb(c, this.tok("card"), f.volume ? 0.45 : k % 2 ? 0.3 : 0.15), { emissive: col(c), emissiveIntensity: 0.02 });
        if (k === n - 1) glow = mat;
        const box = new THREE.Mesh(geo, mat); box.scale.y = 0.42; box.position.set(Math.sin(k * 2.3) * 0.06, 0.23 + k * 0.46, Math.cos(k * 1.7) * 0.05); box.rotation.y = Math.sin(k * 3.1) * 0.08; box.castShadow = true; t.add(box);
      }
      const h = 0.25 + n * 0.46;
      const lab = this.paint.card(f.name, known ? `${(f.files ?? 0).toLocaleString("en-US")} files · ${formatBytes(f.size)}` : f.volume ? "storage volume" : "counting…", this.css("chart-3"), 0.7);
      lab.position.y = h + 0.75; t.add(lab);
      tallest = Math.max(tallest, h + 1.1);
      this.items.set(`files:${f.id}`, { kind: "files", id: f.id, g: t, pos: g.localToWorld(new THREE.Vector3(xs[i], 0, 0)), h, hold: 0, k: 0, glow });
    });
    const spot = this.spots.get("files"); if (spot) spot.h = tallest;
  }

  private buildSkills(g: THREE.Group): void {
    const list = [...this.input.skills].sort((a, b) => b.agents - a.agents || a.name.localeCompare(b.name)).slice(0, PLACE_MAX.skills);
    const W = 5.4, shelves = 3, perShelf = Math.ceil(PLACE_MAX.skills / shelves);
    const wood = this.mat(this.surface(0.18));
    for (let k = 0; k <= shelves; k++) { const b = new THREE.Mesh(new THREE.BoxGeometry(W, 0.08, 0.7), wood); b.position.set(0, 0.2 + k * 0.85, 0); b.castShadow = true; b.receiveShadow = true; g.add(b); tag(b, "place", "skills"); }
    for (const x of [-W / 2, W / 2]) { const sd = new THREE.Mesh(new THREE.BoxGeometry(0.08, shelves * 0.85 + 0.1, 0.7), wood); sd.position.set(x, 0.2 + (shelves * 0.85) / 2, 0); sd.castShadow = true; g.add(sd); tag(sd, "place", "skills"); }
    const hues: SceneToken[] = ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "primary", "info"];
    list.forEach((sk, i) => {
      const shelf = Math.floor(i / perShelf), j = i % perShelf;
      const thick = 0.07 + Math.min(4, sk.agents) * 0.012;
      const tall = 0.5 + ((i * 37) % 5) * 0.05;
      const tint = sk.agents ? this.tok(hues[i % hues.length]) : this.surface(0.3);
      const book = new THREE.Mesh(new THREE.BoxGeometry(thick, tall, 0.5), this.mat(mixRgb(tint, this.tok("card"), sk.agents ? 0.15 : 0.4)));
      book.position.set(-W / 2 + 0.2 + j * 0.105, 0.24 + shelf * 0.85 + tall / 2, 0.02); book.rotation.z = j % 7 === 6 ? 0.12 : 0;
      book.castShadow = true; g.add(book); tag(book, "place", "skills");
    });
    const spot = this.spots.get("skills"); if (spot) spot.h = shelves * 0.85 + 0.6;
  }

  private buildAutomations(g: THREE.Group): void {
    const list = this.input.automations.slice(0, PLACE_MAX.automations);
    const xs = this.row(list.length, 1.7);
    list.forEach((a, i) => {
      const t = new THREE.Group(); t.position.set(xs[i], 0, 0); g.add(t); tag(t, a.kind, a.id);
      const tok: SceneToken = a.failed ? "destructive" : a.enabled ? "chart-1" : "muted-foreground";
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.09, 1.6, 12), this.mat(this.surface(0.25))); post.position.y = 0.8; post.castShadow = true; t.add(post);
      const glow = this.mat(a.enabled ? this.tok(tok) : this.surface(0.22), { emissive: col(this.tok(tok)), emissiveIntensity: a.enabled ? 0.1 : 0 });
      if (a.kind === "schedule") {
        // a clock: face, rim and two hands
        const face = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.55, 0.08, 36).rotateX(Math.PI / 2), this.mat(this.tok("card"))); face.position.y = 2.05; t.add(face);
        const rim = new THREE.Mesh(new THREE.TorusGeometry(0.55, 0.06, 10, 36), glow); rim.position.y = 2.05; t.add(rim);
        const hand = this.mat(this.tok("foreground"));
        const h1 = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.38, 0.03), hand); h1.geometry.translate(0, 0.17, 0); h1.position.set(0, 2.05, 0.06); h1.rotation.z = -0.9 - i; t.add(h1);
        const h2 = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.26, 0.03), hand); h2.geometry.translate(0, 0.11, 0); h2.position.set(0, 2.05, 0.07); h2.rotation.z = 1.2 + i * 0.7; t.add(h2);
        h1.userData.spin = 1;
      } else {
        // a hook: an open ring on the post
        const hook = new THREE.Mesh(new THREE.TorusGeometry(0.34, 0.08, 10, 30, Math.PI * 1.5), glow); hook.position.y = 2.0; hook.rotation.z = Math.PI * 0.75; hook.castShadow = true; t.add(hook);
      }
      const lab = this.paint.pill(a.name.length > 18 ? a.name.slice(0, 17) + "…" : a.name, this.css(tok), 0.34);
      lab.position.y = 2.95; t.add(lab);
      this.items.set(`${a.kind}:${a.id}`, { kind: a.kind, id: a.id, g: t, pos: g.localToWorld(new THREE.Vector3(xs[i], 0, 0)), h: 2.6, hold: 0, k: 0, glow });
    });
    const spot = this.spots.get("automations"); if (spot) spot.h = 3;
  }

  // ── what the live events do ──

  /** An agent used a data source / a connector / asked for approval: light it; returns where a beam should land. */
  ping(kind: "data" | "connector" | "approvals" | "files" | "schedule" | "trigger" | "skills", id?: string): THREE.Vector3 | null {
    let it: Item | undefined;
    if (kind === "approvals") it = this.items.get("approvals:");
    else if (id) it = this.items.get(`${kind}:${id}`);
    else it = [...this.items.values()].find((x) => x.kind === kind);
    if (!it) { const s = this.spots.get(kind === "approvals" ? "approvals" : kind === "data" ? "data" : kind === "files" ? "files" : kind === "skills" ? "skills" : kind === "connector" ? "connectors" : "automations"); return s ? s.pos.clone().setY(s.h) : null; }
    it.hold = 1.8;
    return it.pos.clone().setY(it.h + 0.2);
  }

  /** The connector a tool belongs to ("mcp__<connector>__<tool>"), if it is on the map. */
  connectorOf(tool: string): string | null {
    const m = /^mcp__([^_].*?)__/.exec(tool); if (!m) return null;
    return this.items.has(`connector:${m[1]}`) ? m[1] : null;
  }

  /** Where a pick stands (foot point, ring radius, top), null when it is not here. */
  anchorOf(p: WorldPick): { p: THREE.Vector3; r: number; h: number } | null {
    if (p.kind === "place") { const s = this.spots.get(p.id as PlaceKey); return s ? { p: s.pos.clone(), r: s.w / 2, h: s.h + 2 } : null; }
    if (p.kind === "task") { const w = this.tileWorld(p.id); return w ? { p: new THREE.Vector3(w.x, 0, w.z), r: 0.55, h: w.y + 0.2 } : null; }
    if (p.kind === "mission" || p.kind === "data" || p.kind === "connector" || p.kind === "files" || p.kind === "schedule" || p.kind === "trigger") {
      const it = this.items.get(`${p.kind}:${p.id}`); return it ? { p: it.pos.clone(), r: p.kind === "connector" || p.kind === "schedule" || p.kind === "trigger" ? 0.8 : 1.2, h: it.h + 0.4 } : null;
    }
    return null;
  }

  /** The point to look at a place from the office side. */
  facing(p: WorldPick): number | null {
    const a = this.anchorOf(p); if (!a) return null;
    const s = p.kind === "place" ? this.spots.get(p.id as PlaceKey) : p.kind === "task" ? this.spots.get("tasks") : null;
    return this.frontAngle(s ? s.pos : a.p);
  }

  tick(dt: number, t: number): void {
    for (const it of this.items.values()) {
      it.hold = Math.max(0, it.hold - dt); it.k += ((it.hold > 0 ? 1 : 0) - it.k) * Math.min(1, dt * 4);
      if (it.glow) it.glow.emissiveIntensity = (it.kind === "mission" ? 0.3 + Math.sin(t * 3) * 0.12 : 0.08) + it.k * 0.9;
      if (it.kind === "schedule") for (const ch of it.g.children) if (ch.userData.spin) ch.rotation.z -= dt * (0.4 + it.k * 6);
      if (it.kind === "connector" && it.k > 0.01) it.g.position.y = Math.sin(t * 12) * 0.03 * it.k;
    }
    if (this.paper && this.input.approvals) this.paper.g.rotation.y = Math.sin(t * 1.5) * 0.05;
    const M = this.tileMesh; if (!M) return;
    const k = 1 - Math.pow(1 - 0.12, dt * 60);
    let any = false;
    for (const tile of this.tiles.values()) {
      const hot = tile.running || tile.id === this.focusId || tile.id === this.hoverId;
      if (!tile.moving && !hot && !this.dirty) continue;
      if (tile.moving) {
        tile.cur.lerp(tile.tgt, k);
        const d = tile.cur.distanceTo(tile.tgt);
        tile.cur.z = tile.tgt.z + Math.min(0.9, d * 0.4);
        if (d < 0.004) { tile.cur.copy(tile.tgt); tile.moving = false; }
      }
      const sel = tile.id === this.focusId, hov = tile.id === this.hoverId;
      const sc = sel ? 1.28 + Math.sin(t * 4) * 0.05 : hov ? 1.14 : 1;
      this.s.set(sc, sc, sc); this.m4.compose(tile.cur, this.q, this.s); M.setMatrixAt(tile.i, this.m4);
      const rgb = sel ? this.tok("primary") : tile.rgb;
      const lift = tile.running ? 0.2 + Math.sin(t * 5 + tile.i) * 0.15 : hov ? 0.2 : 0;
      this.c.setRGB(rgb.r + (1 - rgb.r) * lift, rgb.g + (1 - rgb.g) * lift, rgb.b + (1 - rgb.b) * lift);
      M.setColorAt(tile.i, this.c);
      any = true;
    }
    this.dirty = false;
    if (any) { M.instanceMatrix.needsUpdate = true; if (M.instanceColor) M.instanceColor.needsUpdate = true; }
  }

  /** A tile picked up by an agent: where it is, to throw it to the agent. */
  tileFor(taskId: string): THREE.Vector3 | null { return this.tileWorld(taskId); }

  dispose(): void { this.clear(); }
}
