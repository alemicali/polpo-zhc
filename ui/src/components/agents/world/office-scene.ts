/**
 * Office: every agent at its desk, grouped by team. Working agents type (the laptop lit in their
 * colour, a bubble with the tool they are using and what it means), an agent asking you raises its
 * hand, idle agents lean back. Agents talking draw an arc between their desks. The wall carries
 * the instance's logo and name. All colours come from the theme tokens.
 */
import * as THREE from "three";
import type { SceneTheme, Rgb } from "./scene-theme";
import { mixRgb } from "./scene-theme";
import type { SceneCue, ToolCategory } from "./world-model";
import { CAT_TOKEN, type Anchor, type SceneEvents } from "./map-scene";
import {
  Halo, Paint, attachOrbit, canvasTex, col, disposeObject, faceOf, loadImage, makeOrbit, makePerson, makePicker, makeRenderer, paintFace, pickKey, pose, rr,
  setRing, startLoop, stepOrbit, tag, type Orbit, type Person, type WorldPick, type Pose,
} from "./kit";

export interface OfficeAgent { name: string; color: Rgb; avatarUrl?: string }
export interface OfficeTeam { name: string; agents: OfficeAgent[] }
export interface OfficeInput { theme: SceneTheme; teams: OfficeTeam[]; instanceName: string; instanceSub: string; logoUrl?: string }

export type DeskState = "working" | "asking" | "idle";
export interface DeskStatus { state: DeskState; code?: string; text?: string; cat?: ToolCategory; runs: number }

interface Desk {
  name: string; x: number; z: number; person: Person; chair: THREE.Group; screen: THREE.MeshStandardMaterial; led: THREE.Mesh;
  ledMat: THREE.MeshBasicMaterial; label: THREE.Sprite | null; labelKey: string; bubble: THREE.Sprite | null; bubbleKey: string;
  status: DeskStatus; ph: number; color: Rgb; heard: number;
}
interface Arc { tube: THREE.Mesh; dot: THREE.Mesh; curve: THREE.QuadraticBezierCurve3; t: number; life: number }

const COLS = 3, DX = 4.2, DZ = 4.0, ZONE_GAP = 2.4;

export class OfficeScene {
  private theme: SceneTheme;
  private paint: Paint;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(36, 1, 0.1, 300);
  private renderer: ReturnType<typeof makeRenderer>;
  private orbit: Orbit;
  private offOrbit: () => void;
  private stopLoop: () => void;
  private dead = false;
  private halo!: Halo;
  private hoverPick: WorldPick | null = null;
  private focusPick: WorldPick | null = null;
  private zones = new Map<string, { x: number; z: number; w: number; d: number }>();
  private signAt = new THREE.Vector3();
  private pickables: THREE.Object3D[] = [];
  private desks = new Map<string, Desk>();
  private arcs: Arc[] = [];
  private statuses = new Map<string, DeskStatus>();
  private size = { w: 24, d: 16 };

  private input: OfficeInput;
  private events: SceneEvents;

  constructor(cv: HTMLCanvasElement, host: HTMLElement, input: OfficeInput, events: SceneEvents) {
    this.input = input; this.events = events;
    this.theme = input.theme; this.paint = new Paint(this.theme);
    this.renderer = makeRenderer(cv, host, this.camera);
    this.build();
    const r = Math.max(22, Math.max(this.size.w, this.size.d) * 1.05);
    this.orbit = makeOrbit(0.42, 0.98, r, new THREE.Vector3(0, 0.8, 0.4), 10, 90);
    const picker = makePicker(cv, this.camera, () => this.pickables);
    this.offOrbit = attachOrbit(cv, this.orbit, {
      pick: picker,
      onPick: (p) => this.events.onPick(p),
      onHover: (p, x, y) => { this.hoverPick = p; this.events.onHover(p, x, y); },
    });
    this.stopLoop = startLoop(cv, this.renderer.r, this.frame);
  }

  setTeams(teams: OfficeTeam[]): void {
    const key = (ts: OfficeTeam[]) => ts.map((t) => `${t.name}:${t.agents.map((a) => a.name).join(",")}`).join("|");
    if (key(teams) === key(this.input.teams)) return;
    this.input = { ...this.input, teams };
    this.rebuild();
  }

  setTheme(theme: SceneTheme): void { this.theme = theme; this.paint = new Paint(theme); this.rebuild(); }

  setStatuses(map: Map<string, DeskStatus>): void {
    this.statuses = map;
    for (const d of this.desks.values()) this.applyStatus(d, map.get(d.name) ?? { state: "idle", runs: 0 });
  }

  /** The part of the canvas a panel covers (pixels from the right and from the bottom). */
  setInset(right: number, bottom: number): void { this.renderer.inset(right, bottom); }

  /** Fly to a desk, a team's zone or the sign; null: the whole office. */
  focus(p: WorldPick | null): void {
    this.focusPick = p;
    const O = this.orbit;
    const a = p ? this.anchorOf(p) : null;
    if (!p || !a) { O.goal.set(0, 0.8, 0.4); O.tr = Math.max(22, Math.max(this.size.w, this.size.d) * 1.05); O.tp = 0.98; return; }
    O.auto = false;
    O.goal.copy(a.p).setY(p.kind === "instance" ? 1.8 : 1);
    O.tr = p.kind === "team" ? Math.max(14, a.r * 2.6) : p.kind === "instance" ? 12 : 9.5;
    O.tp = p.kind === "team" ? 0.9 : 1.02;
    if (p.kind === "instance") O.tt = 0.25;
  }

  anchorOf(p: WorldPick): Anchor | null {
    if (p.kind === "agent" || p.kind === "run") { const d = this.desks.get(p.id); return d ? { p: new THREE.Vector3(d.x, 0, d.z - 0.5), r: 1.85, h: 3.1 } : null; }
    if (p.kind === "team") { const z = this.zones.get(p.id); return z ? { p: new THREE.Vector3(z.x, 0, z.z), r: Math.max(z.w, z.d) / 2 + 0.6, h: 1 } : null; }
    if (p.kind === "instance") return { p: this.signAt.clone().setY(0).setZ(this.signAt.z + 1.2), r: 2.6, h: 3.2 };
    return null;
  }

  play(cues: readonly SceneCue[]): void {
    for (const c of cues) {
      if (c.kind === "talk") this.talk(c.from, c.to);
    }
  }

  dispose(): void {
    this.dead = true; this.stopLoop(); this.offOrbit(); disposeObject(this.scene); this.renderer.dispose();
  }

  // ── build ──

  private rebuild(): void {
    disposeObject(this.scene); this.scene.clear(); this.desks.clear(); this.arcs = []; this.pickables = []; this.zones.clear();
    this.build();
    this.setStatuses(this.statuses);
  }

  private mat(c: Rgb, o: THREE.MeshStandardMaterialParameters = {}) { return new THREE.MeshStandardMaterial({ color: col(c), roughness: 0.82, ...o }); }
  private surface(t: number): Rgb { return mixRgb(this.theme.rgb.background, this.theme.rgb.foreground, t); }

  private build(): void {
    const T = this.theme; const scene = this.scene; const card = T.rgb.card;
    const teams = this.input.teams.filter((t) => t.agents.length > 0);
    // zones side by side, each COLS desks wide
    const zones = teams.map((t) => ({ t, cols: Math.min(COLS, t.agents.length), rows: Math.ceil(t.agents.length / COLS) }));
    const widths = zones.map((z) => z.cols * DX);
    const W = widths.reduce((s, w) => s + w, 0) + ZONE_GAP * Math.max(0, zones.length - 1) + 4;
    const D = Math.max(...zones.map((z) => z.rows * DZ), DZ) + 6;
    this.size = { w: W, d: D };
    this.halo = new Halo(T); scene.add(this.halo.group);
    scene.background = col(this.surface(0.05));
    scene.fog = new THREE.Fog(col(this.surface(0.05)), 60, 140);
    scene.add(new THREE.HemisphereLight(col({ r: 1, g: 1, b: 1 }), col(this.surface(0.15)), T.dark ? 0.75 : 1.0));
    const sun = new THREE.DirectionalLight(col({ r: 1, g: 1, b: 1 }), T.dark ? 1.0 : 1.35); sun.position.set(10, 18, 12); sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, { left: -W / 2 - 4, right: W / 2 + 4, top: D / 2 + 4, bottom: -D / 2 - 4, near: 1, far: 80 }); sun.shadow.bias = -0.0004; scene.add(sun);

    const box = (w: number, h: number, d: number, m: THREE.Material | THREE.Material[], x: number, y: number, z: number, parent: THREE.Object3D = scene) => {
      const o = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m); o.position.set(x, y, z); o.castShadow = true; o.receiveShadow = true; parent.add(o); return o;
    };
    const plane = (w: number, d: number, m: THREE.Material, x: number, y: number, z: number) => {
      const o = new THREE.Mesh(new THREE.PlaneGeometry(w, d), m); o.rotation.x = -Math.PI / 2; o.position.set(x, y, z); o.receiveShadow = true; scene.add(o); return o;
    };
    plane(300, 300, this.mat(this.surface(0.1)), 0, -0.21, 0);
    const slab = box(W + 0.6, 0.22, D + 0.6, this.mat(card), 0, -0.11, 0); slab.castShadow = false;
    const wall = this.mat(mixRgb(card, T.rgb.background, 0.3));
    box(W + 0.6, 3.4, 0.26, wall, 0, 1.7, -D / 2 - 0.43);
    box(0.26, 3.4, D + 0.6, wall, -W / 2 - 0.43, 1.7, 0);
    const win = new THREE.MeshStandardMaterial({ color: col(mixRgb(card, T.rgb.info, 0.25)), emissive: col(mixRgb(card, T.rgb.info, 0.2)), emissiveIntensity: 0.35, roughness: 0.2 });
    for (let x = 1.8; x < W / 2 - 1; x += 3.8) { const m = new THREE.Mesh(new THREE.PlaneGeometry(3, 1.7), win); m.position.set(x, 1.95, -D / 2 - 0.29); scene.add(m); }
    for (let z = -D / 2 + 2.5; z < D / 2 - 1; z += 4) { const m = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 1.7), win); m.rotation.y = Math.PI / 2; m.position.set(-W / 2 - 0.29, 1.95, z); scene.add(m); }

    // the sign: logo + instance name
    const sc = document.createElement("canvas"); sc.width = 1400; sc.height = 320;
    const signTex = new THREE.CanvasTexture(sc); signTex.colorSpace = THREE.SRGBColorSpace; signTex.anisotropy = 8;
    const drawSign = (img: HTMLImageElement | null) => {
      const g = sc.getContext("2d"); if (!g) return;
      g.clearRect(0, 0, 1400, 320);
      if (img) { g.save(); rr(g, 10, 20, 280, 280, 56); g.clip(); g.drawImage(img, 10, 20, 280, 280); g.restore(); }
      g.fillStyle = this.theme.css.foreground; g.textBaseline = "alphabetic"; g.font = this.paint.font(700, 150); g.fillText(this.input.instanceName, 340, 190);
      g.fillStyle = this.theme.css["muted-foreground"]; g.font = this.paint.font(500, 50, true); g.fillText(this.input.instanceSub.toUpperCase(), 346, 272);
      signTex.needsUpdate = true;
    };
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(5.6, 1.28), new THREE.MeshBasicMaterial({ map: signTex, transparent: true }));
    sign.position.set(-W / 2 + 3.6, 2.15, -D / 2 - 0.29); scene.add(sign);
    this.signAt.copy(sign.position); tag(sign, "instance", "instance"); this.pickables.push(sign);
    drawSign(null);
    if (this.input.logoUrl) {
      loadImage(this.input.logoUrl, (img) => {
        if (this.dead) return;
        // only a readable logo goes on the sign (a tainted canvas cannot be uploaded)
        try { const p = document.createElement("canvas").getContext("2d"); p?.drawImage(img, 0, 0, 1, 1); p?.getImageData(0, 0, 1, 1); drawSign(img); } catch { /* the name alone */ }
      });
    }

    // zones and desks
    let x0 = -W / 2 + 2;
    zones.forEach((z, zi) => {
      const zw = widths[zi]; const zd = z.rows * DZ;
      const tint = zi % 2 ? T.rgb.destructive : T.rgb.primary;
      plane(zw + 0.6, zd + 0.6, this.mat(mixRgb(card, tint, 0.18)), x0 + zw / 2, 0.006, 0.4);
      const zone = plane(zw + 0.3, zd + 0.3, this.mat(mixRgb(card, tint, 0.07)), x0 + zw / 2, 0.008, 0.4);
      tag(zone, "team", z.t.name); this.pickables.push(zone); this.zones.set(z.t.name, { x: x0 + zw / 2, z: 0.4, w: zw, d: zd });
      const ft = canvasTex(1024, 160, (g) => {
        g.beginPath(); g.arc(40, 80, 20, 0, Math.PI * 2); g.fillStyle = col(tint).getStyle(); g.fill();
        g.font = this.paint.font(700, 72); g.fillStyle = this.theme.css.foreground; g.textBaseline = "middle"; g.fillText(z.t.name, 84, 84);
        const w = g.measureText(z.t.name).width;
        g.font = this.paint.font(500, 40); g.fillStyle = this.theme.css["muted-foreground"]; g.fillText(`${z.t.agents.length} agent${z.t.agents.length === 1 ? "" : "s"}`, 110 + w, 88);
      });
      const fm = new THREE.Mesh(new THREE.PlaneGeometry(6.4, 1), new THREE.MeshBasicMaterial({ map: ft, transparent: true }));
      fm.rotation.x = -Math.PI / 2; fm.position.set(x0 + 3.2, 0.012, 0.4 + zd / 2 + 1.0); scene.add(fm); tag(fm, "team", z.t.name); this.pickables.push(fm);
      z.t.agents.forEach((a, i) => {
        const x = x0 + DX / 2 + (i % COLS) * DX; const dz = 0.4 - zd / 2 + DZ / 2 + Math.floor(i / COLS) * DZ + 0.6;
        this.addDesk(a, x, dz, i, box);
      });
      x0 += zw + ZONE_GAP;
    });
  }

  private addDesk(a: OfficeAgent, x: number, z: number, i: number, box: (w: number, h: number, d: number, m: THREE.Material | THREE.Material[], x: number, y: number, z: number, parent?: THREE.Object3D) => THREE.Mesh): void {
    const T = this.theme; const card = T.rgb.card;
    const desk = new THREE.Group(); desk.position.set(x, 0, z); tag(desk, "agent", a.name); this.pickables.push(desk);
    const white = this.mat(card); const legM = this.mat(this.surface(0.22));
    box(2.7, 0.09, 1.35, white, 0, 0.8, 0, desk);
    for (const [px, pz] of [[-1.25, -0.58], [1.25, -0.58], [-1.25, 0.58], [1.25, 0.58]]) box(0.07, 0.78, 0.07, legM, px, 0.39, pz, desk);
    box(0.98, 0.04, 0.64, this.mat(this.surface(0.16)), 0, 0.865, -0.2, desk);
    const screen = new THREE.MeshStandardMaterial({ color: col(this.surface(0.85)), emissive: col(a.color), emissiveIntensity: 0.05 });
    const shell = this.mat(this.surface(0.18));
    const lidG = new THREE.BoxGeometry(0.98, 0.64, 0.035); lidG.translate(0, 0.32, 0);
    const lid = new THREE.Mesh(lidG, [shell, shell, shell, shell, shell, screen]); lid.position.set(0, 0.885, 0.12); lid.rotation.x = 0.22; lid.castShadow = true; desk.add(lid);
    const ledMat = new THREE.MeshBasicMaterial({ color: col(T.rgb["muted-foreground"]) });
    const led = new THREE.Mesh(new THREE.SphereGeometry(0.06, 16, 16), ledMat); led.position.set(0, 0.34, 0.03); lid.add(led);
    const mug = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.08, 0.18, 16), this.mat(i % 2 ? T.rgb.primary : T.rgb.warning)); mug.position.set(0.95, 0.93, 0.25); mug.castShadow = true; desk.add(mug);
    this.scene.add(desk);

    const g = new THREE.Group(); g.position.set(x, 0, z - 1.1); tag(g, "agent", a.name); this.pickables.push(g);
    const chairM = this.mat(mixRgb(T.rgb.foreground, T.rgb.primary, 0.35)); const chair = new THREE.Group(); g.add(chair);
    box(0.9, 0.12, 0.9, chairM, 0, 0.52, 0, chair); box(0.9, 0.95, 0.12, chairM, 0, 1.05, -0.45, chair);
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.46, 12), legM); post.position.y = 0.23; chair.add(post);
    const person = makePerson(T, a.color); g.add(person.root);
    paintFace(faceOf(person), a.avatarUrl, T, col(a.color).getStyle(), () => this.dead);
    setRing(person, T.rgb["muted-foreground"]);
    this.scene.add(g);
    this.desks.set(a.name, { name: a.name, x, z, person, chair, screen, led, ledMat, label: null, labelKey: "", bubble: null, bubbleKey: "", status: { state: "idle", runs: 0 }, ph: i * 1.7, color: a.color, heard: 0 });
    this.applyStatus(this.desks.get(a.name)!, { state: "idle", runs: 0 });
  }

  private statusRgb(s: DeskStatus): Rgb {
    if (s.state === "asking") return this.theme.rgb.destructive;
    if (s.state === "working") return s.cat ? this.theme.rgb[CAT_TOKEN[s.cat]] : this.theme.rgb.success;
    return this.theme.rgb["muted-foreground"];
  }

  private applyStatus(d: Desk, s: DeskStatus): void {
    d.status = s;
    const c = this.statusRgb(s);
    setRing(d.person, c);
    d.ledMat.color = col(c);
    d.screen.emissiveIntensity = s.state === "idle" ? 0.05 : 0.55;
    const label = s.state === "working" ? (s.runs > 1 ? `working · ${s.runs} runs` : "working") : s.state === "asking" ? "asking you" : "idle";
    const lk = `${d.name}|${label}`;
    if (lk !== d.labelKey) {
      if (d.label) { this.scene.remove(d.label); disposeObject(d.label); }
      d.label = this.paint.pill(`${d.name} · ${label}`, col(c).getStyle()); d.label.position.set(d.x, 2.78, d.z - 1.1); this.scene.add(d.label); d.labelKey = lk;
    }
    const bk = s.state === "idle" ? "" : `${s.code}|${s.text}|${s.cat}`;
    if (bk !== d.bubbleKey && d.heard <= 0) this.setBubble(d, s.state === "idle" ? null : (s.code ?? (s.state === "asking" ? "question" : "run")), s.text ?? "", col(c).getStyle(), bk);
  }

  private setBubble(d: Desk, code: string | null, text: string, color: string, key: string): void {
    if (d.bubble) { this.scene.remove(d.bubble); disposeObject(d.bubble); d.bubble = null; }
    d.bubbleKey = key;
    if (code) { d.bubble = this.paint.bubble(code, text, color, 0.9); d.bubble.position.set(d.x, 3.55, d.z - 1.1); this.scene.add(d.bubble); }
  }

  private talk(from: string, to: string): void {
    const A = this.desks.get(from), B = this.desks.get(to); if (!A || !B) return;
    const color = col(this.theme.rgb[CAT_TOKEN.team]);
    const p0 = new THREE.Vector3(A.x, 1.6, A.z - 1.1), p2 = new THREE.Vector3(B.x, 1.6, B.z - 1.1);
    const p1 = p0.clone().add(p2).multiplyScalar(0.5); p1.y = 3.6 + p0.distanceTo(p2) * 0.1;
    const curve = new THREE.QuadraticBezierCurve3(p0, p1, p2);
    const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 48, 0.035, 8, false), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.55, depthWrite: false }));
    const dot = new THREE.Mesh(new THREE.SphereGeometry(0.16, 20, 20), new THREE.MeshBasicMaterial({ color }));
    this.scene.add(tube); this.scene.add(dot);
    this.arcs.push({ tube, dot, curve, t: 0, life: 4 });
    B.heard = 3;
    this.setBubble(B, `message from ${from}`, "reads and replies", color.getStyle(), "heard");
  }

  // ── frame ──

  private frame = (dt: number, t: number): void => {
    if (this.dead) return;
    for (const d of this.desks.values()) {
      const k: Pose = d.status.state === "working" ? "working" : d.status.state === "asking" ? "asking" : "idle";
      pose(d.person, k, t, d.ph, d.chair);
      d.led.scale.setScalar(k === "idle" ? 1 : 1 + Math.sin(t * 4 + d.ph) * 0.25);
      if (d.bubble) { const f = k === "asking" ? 1 + Math.sin(t * 4) * 0.04 : 1; d.bubble.scale.set(0.9 * (760 / 210) * f, 0.9 * f, 1); d.bubble.position.y = 3.55 + Math.sin(t * 1.4 + d.ph) * 0.05; }
      if (d.heard > 0) { d.heard -= dt; d.person.head.rotation.y = 0.4 * Math.sin(t * 3); if (d.heard <= 0) { d.bubbleKey = "~"; this.applyStatus(d, d.status); } }
    }
    this.arcs = this.arcs.filter((a) => {
      a.t += dt; const f = a.t / a.life;
      a.dot.position.copy(a.curve.getPoint((a.t * 0.5) % 1));
      (a.tube.material as THREE.MeshBasicMaterial).opacity = 0.55 * Math.max(0, 1 - Math.max(0, f - 0.7) / 0.3);
      if (f >= 1) { this.scene.remove(a.tube); this.scene.remove(a.dot); disposeObject(a.tube); disposeObject(a.dot); return false; }
      return true;
    });
    const fp = this.focusPick;
    const hp = this.hoverPick && pickKey(this.hoverPick) !== pickKey(fp) ? this.anchorOf(this.hoverPick) : null;
    this.halo.update(hp, fp ? this.anchorOf(fp) : null, t, dt);
    this.renderer.tick(dt);
    stepOrbit(this.orbit, this.camera, dt);
    this.renderer.r.render(this.scene, this.camera);
  };
}
