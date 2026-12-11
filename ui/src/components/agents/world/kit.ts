/**
 * What both 3D views share: labels and bubbles drawn on canvases, the people (a body that poses and
 * a round head with the agent's avatar on a flat face), and the orbit camera. Every colour comes
 * from the SceneTheme (design tokens); nothing here is a fixed colour.
 */
import * as THREE from "three";
import type { SceneTheme, Rgb } from "./scene-theme";
import { mixRgb } from "./scene-theme";

export const col = (c: Rgb) => new THREE.Color(c.r, c.g, c.b);

export function rr(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

export function canvasTex(w: number, h: number, draw: (g: CanvasRenderingContext2D) => void): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const g = c.getContext("2d");
  if (g) draw(g);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

export function fit(g: CanvasRenderingContext2D, text: string, max: number): string {
  if (g.measureText(text).width <= max) return text;
  let t = text;
  while (t.length > 3 && g.measureText(t + "…").width > max) t = t.slice(0, -1);
  return t + "…";
}

export function sprite(tex: THREE.Texture, w: number, h: number, height: number, order = 10): THREE.Sprite {
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  s.scale.set((height * w) / h, height, 1);
  s.renderOrder = order;
  return s;
}

export function disposeObject(o: THREE.Object3D): void {
  o.traverse((x) => {
    const m = x as THREE.Mesh;
    if (m.geometry) m.geometry.dispose();
    const mat = m.material as THREE.Material | THREE.Material[] | undefined;
    const mats = Array.isArray(mat) ? mat : mat ? [mat] : [];
    for (const mm of mats) {
      const map = (mm as THREE.MeshBasicMaterial).map;
      if (map) map.dispose();
      mm.dispose();
    }
  });
}

/** Canvas drawings in the theme's colours and fonts. */
export class Paint {
  theme: SceneTheme;
  constructor(theme: SceneTheme) { this.theme = theme; }

  font(weight: number, px: number, mono = false): string {
    return `${weight} ${px}px ${mono ? this.theme.fontMono : this.theme.fontSans}`;
  }

  /** A name tag: a pill with a status dot. */
  pill(text: string, dot: string, height = 0.36): THREE.Sprite {
    const font = this.font(600, 40);
    const m = document.createElement("canvas").getContext("2d");
    if (m) m.font = font;
    const w = Math.ceil((m?.measureText(text).width ?? text.length * 20)) + 110, h = 84;
    const tex = canvasTex(w, h, (g) => {
      rr(g, 2, 2, w - 4, h - 4, 40);
      g.fillStyle = this.theme.css.card; g.fill();
      g.lineWidth = 3; g.strokeStyle = this.theme.css.border; g.stroke();
      g.beginPath(); g.arc(44, h / 2, 12, 0, Math.PI * 2); g.fillStyle = dot; g.fill();
      g.font = font; g.fillStyle = this.theme.css.foreground; g.textBaseline = "middle"; g.fillText(text, 70, h / 2 + 2);
    });
    return sprite(tex, w, h, height, 10);
  }

  /** A sign: a title and a mono subtitle, with a colour bar. */
  card(title: string, sub: string, color: string, height = 0.9): THREE.Sprite {
    const w = 640, h = 150;
    const tex = canvasTex(w, h, (g) => {
      rr(g, 3, 3, w - 6, h - 6, 26); g.fillStyle = this.theme.css.card; g.fill();
      g.lineWidth = 4; g.strokeStyle = color; g.stroke();
      g.fillStyle = color; rr(g, 26, 34, 18, 82, 9); g.fill();
      g.textBaseline = "top";
      g.fillStyle = this.theme.css.foreground; g.font = this.font(700, 46); g.fillText(fit(g, title, w - 90), 64, 26);
      g.fillStyle = this.theme.css["muted-foreground"]; g.font = this.font(500, 28, true); g.fillText(fit(g, sub, w - 90), 64, 88);
    });
    return sprite(tex, w, h, height, 9);
  }

  /** A speech bubble: the tool (mono) and what it means. */
  bubble(code: string, text: string, color: string, height = 0.95): THREE.Sprite {
    const w = 760, h = 210;
    const tex = canvasTex(w, h, (g) => {
      rr(g, 4, 4, w - 8, h - 40, 28); g.fillStyle = this.theme.css.card; g.fill();
      g.lineWidth = 4; g.strokeStyle = color; g.stroke();
      g.beginPath(); g.moveTo(w / 2 - 22, h - 37); g.lineTo(w / 2, h - 6); g.lineTo(w / 2 + 22, h - 37); g.closePath(); g.fillStyle = color; g.fill();
      g.textBaseline = "top";
      g.font = this.font(500, 28, true); g.fillStyle = color; g.fillText(fit(g, code, w - 64), 32, 26);
      g.font = this.font(600, 38); g.fillStyle = this.theme.css.foreground;
      const words = text.split(" "); const lines: string[] = []; let line = "";
      for (const wd of words) { const t = line ? `${line} ${wd}` : wd; if (g.measureText(t).width > w - 64 && line) { lines.push(line); line = wd; } else line = t; }
      lines.push(line);
      lines.slice(0, 2).forEach((l, i) => g.fillText(fit(g, l, w - 64), 32, 70 + i * 46));
    });
    return sprite(tex, w, h, height, 11);
  }

  /** A short badge that rises and fades ("done ✓", "+2.3M tokens"). */
  badge(text: string, color: string, fg: string): THREE.Sprite {
    const font = this.font(700, 54);
    const m = document.createElement("canvas").getContext("2d");
    if (m) m.font = font;
    const w = Math.max(260, Math.ceil(m?.measureText(text).width ?? 200) + 80), h = 110;
    const tex = canvasTex(w, h, (g) => {
      rr(g, 4, 4, w - 8, h - 8, 50); g.fillStyle = color; g.fill();
      g.fillStyle = fg; g.font = font; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(text, w / 2, h / 2 + 4);
    });
    return sprite(tex, w, h, 0.55, 14);
  }
}

// ── People ──

export interface Person {
  root: THREE.Group;
  hips: THREE.Group;
  torso: THREE.Group;
  head: THREE.Group;
  armL: THREE.Group & { hand?: THREE.Mesh };
  armR: THREE.Group & { hand?: THREE.Mesh };
  legL: THREE.Group & { kn?: THREE.Group };
  legR: THREE.Group & { kn?: THREE.Group };
  ring: THREE.MeshStandardMaterial;
  shirt: THREE.MeshStandardMaterial;
  shell: THREE.MeshStandardMaterial;
  dispose: () => void;
}

export type Pose = "working" | "asking" | "idle" | "walking" | "seated" | "standing";

const mat = (c: THREE.Color, o: THREE.MeshStandardMaterialParameters = {}) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.8, ...o });

/** A head: round at the back, a flat face in front where the avatar sits like the app's avatar, a ring in the status colour. */
export function medallionHead(scale: number): { g: THREE.Group; shell: THREE.MeshStandardMaterial; face: THREE.MeshStandardMaterial; ring: THREE.MeshStandardMaterial } {
  const R = 0.42 * scale, D = 0.15 * scale, B = 0.1 * scale, BK = 0.36 * scale;
  const pr: THREE.Vector2[] = [];
  for (let i = 0; i <= 16; i++) { const a = (i / 16) * Math.PI / 2; pr.push(new THREE.Vector2(Math.max(0.0001, R * Math.sin(a)), -BK * Math.cos(a))); }
  for (let i = 0; i <= 10; i++) { const a = Math.PI / 2 - (i / 10) * Math.PI / 2; pr.push(new THREE.Vector2(R - B + Math.sin(a) * B, D - B + Math.cos(a) * B)); }
  pr.push(new THREE.Vector2(0, D));
  const geo = new THREE.LatheGeometry(pr, 56); geo.rotateX(Math.PI / 2);
  const g = new THREE.Group();
  const shell = new THREE.MeshStandardMaterial({ roughness: 0.5 });
  const m = new THREE.Mesh(geo, shell); m.castShadow = true; g.add(m);
  const face = new THREE.MeshStandardMaterial({ roughness: 0.45 });
  const f = new THREE.Mesh(new THREE.CircleGeometry(R - B + 0.012 * scale, 64), face); f.position.z = D + 0.004 * scale; g.add(f);
  const ring = new THREE.MeshStandardMaterial({ roughness: 0.4, emissiveIntensity: 0.15 });
  const t = new THREE.Mesh(new THREE.TorusGeometry(R - B + 0.02 * scale, 0.03 * scale, 12, 64), ring); t.position.z = D; g.add(t);
  return { g, shell, face, ring };
}

/** An image a canvas can read: another origin is asked for with CORS (else the canvas is tainted). */
export function loadImage(url: string, onLoad: (img: HTMLImageElement) => void): void {
  const img = new Image();
  try { if (new URL(url, window.location.href).origin !== window.location.origin) img.crossOrigin = "anonymous"; } catch { /* relative */ }
  img.onload = () => onLoad(img);
  img.src = url;
}

/** The avatar on the face (or a bot mark in the agent's colour when there is none or it cannot be read). */
export function paintFace(face: THREE.MeshStandardMaterial, url: string | undefined, theme: SceneTheme, agentCss: string, isDead: () => boolean): void {
  const bot = () => {
    face.map = canvasTex(256, 256, (g) => {
      g.fillStyle = theme.css.accent; g.fillRect(0, 0, 256, 256);
      g.strokeStyle = agentCss; g.lineWidth = 14; g.lineCap = "round"; g.lineJoin = "round";
      rr(g, 52, 92, 152, 112, 20); g.stroke();
      g.beginPath(); g.moveTo(128, 92); g.lineTo(128, 52); g.lineTo(96, 52); g.stroke();
      g.beginPath(); g.moveTo(100, 136); g.lineTo(100, 156); g.moveTo(156, 136); g.lineTo(156, 156); g.stroke();
    });
    face.needsUpdate = true;
  };
  if (!url) { bot(); return; }
  const img = new Image();
  try { if (new URL(url, window.location.href).origin !== window.location.origin) img.crossOrigin = "anonymous"; } catch { /* relative */ }
  img.onload = () => {
    if (isDead()) return;
    try {
      const tex = canvasTex(512, 512, (g) => {
        const s = Math.min(img.naturalWidth, img.naturalHeight);
        g.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, 512, 512);
        g.getImageData(0, 0, 1, 1); // throws when the image cannot be read (another origin without CORS)
      });
      face.map = tex; face.needsUpdate = true;
    } catch { bot(); }
  };
  img.onerror = () => { if (!isDead()) bot(); };
  img.src = url;
}

/** A person: shirt in the agent's colour, head shell a light tint of it, the face ring in the status colour. */
export function makePerson(theme: SceneTheme, agentRgb: Rgb, scale = 1): Person {
  const skinC = col(mixRgb(theme.rgb["warning"], { r: 1, g: 1, b: 1 }, 0.62));
  const skin = mat(skinC);
  const pants = mat(col(mixRgb(theme.rgb.foreground, theme.rgb.background, 0.15)));
  const shoe = mat(col(mixRgb(theme.rgb.foreground, theme.rgb.background, 0.05)));
  const shirt = mat(col(agentRgb));
  const cap = (r: number, l: number, m: THREE.Material) => { const x = new THREE.Mesh(new THREE.CapsuleGeometry(r, l, 6, 16), m); x.castShadow = true; return x; };
  const root = new THREE.Group(); root.scale.setScalar(scale);
  const hips = new THREE.Group(); hips.position.y = 0.75; root.add(hips);
  const torso = new THREE.Group(); hips.add(torso);
  const body = cap(0.34, 0.42, shirt); body.position.y = 0.42; torso.add(body);
  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.12, 0.16, 12), skin); neck.position.y = 0.98; torso.add(neck);
  const head = new THREE.Group(); head.position.y = 1.24; torso.add(head);
  const H = medallionHead(1); head.add(H.g);
  H.shell.color = col(mixRgb(agentRgb, { r: 1, g: 1, b: 1 }, 0.5));
  const arm = (side: number) => {
    const sh = new THREE.Group() as THREE.Group & { hand?: THREE.Mesh }; sh.position.set(side * 0.44, 0.78, 0); torso.add(sh);
    const up = cap(0.1, 0.34, shirt); up.position.y = -0.27; sh.add(up);
    const hand = new THREE.Mesh(new THREE.SphereGeometry(0.115, 16, 12), skin); hand.position.y = -0.6; hand.castShadow = true; sh.add(hand);
    sh.hand = hand; return sh;
  };
  const leg = (side: number) => {
    const th = new THREE.Group() as THREE.Group & { kn?: THREE.Group }; th.position.set(side * 0.18, 0, 0.04); hips.add(th);
    const u = cap(0.13, 0.28, pants); u.position.y = -0.23; th.add(u);
    const kn = new THREE.Group(); kn.position.y = -0.46; th.add(kn);
    const lo = cap(0.115, 0.26, pants); lo.position.y = -0.21; kn.add(lo);
    const ft = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.1, 0.32), shoe); ft.position.set(0, -0.42, 0.08); ft.castShadow = true; kn.add(ft);
    th.kn = kn; return th;
  };
  const p: Person = {
    root, hips, torso, head, armL: arm(-1), armR: arm(1), legL: leg(-1), legR: leg(1),
    ring: H.ring, shirt, shell: H.shell, dispose: () => disposeObject(root),
  };
  (p as Person & { face: THREE.MeshStandardMaterial }).face = H.face;
  return p;
}

export function faceOf(p: Person): THREE.MeshStandardMaterial {
  return (p as Person & { face: THREE.MeshStandardMaterial }).face;
}

export function setRing(p: Person, c: Rgb): void {
  p.ring.color = col(c);
  p.ring.emissive = col(c);
}

/** Put the person in a pose for time t (ph: a per-person phase so they don't move in sync). */
export function pose(P: Person, k: Pose, t: number, ph: number, chair?: THREE.Group): void {
  const sn = Math.sin; const L = P.armL, R = P.armR;
  P.root.position.set(0, 0, 0); P.root.rotation.set(0, 0, 0);
  if (chair) { chair.position.set(0, 0, 0); chair.rotation.set(0, 0, 0); }
  P.hips.position.y = 0.75 + sn(t * 1.6 + ph) * 0.01; P.torso.rotation.set(0, 0, 0); P.head.rotation.set(0, 0, 0);
  const seatLegs = () => [P.legL, P.legR].forEach((l) => { l.rotation.set(-1.5, 0, 0); l.kn?.rotation.set(1.5, 0, 0); });
  const standLegs = () => [P.legL, P.legR].forEach((l) => { l.rotation.set(0, 0, 0); l.kn?.rotation.set(0, 0, 0); });
  L.rotation.set(-0.85, 0, 0.18); R.rotation.set(-0.85, 0, -0.18);
  if (k === "working" || k === "seated") {
    seatLegs();
    P.torso.rotation.x = 0.2; P.head.rotation.x = 0.12 + sn(t * 2 + ph) * 0.03; P.head.rotation.y = sn(t * 0.7 + ph) * 0.1;
    if (k === "working") { L.rotation.x = -0.8 + Math.abs(sn(t * 11 + ph)) * 0.12; R.rotation.x = -0.8 + Math.abs(sn(t * 11 + ph + 1.3)) * 0.12; }
  } else if (k === "asking") {
    seatLegs();
    P.torso.rotation.x = 0.05; R.rotation.set(2.95, 0, 0.25 + sn(t * 6) * 0.35); P.head.rotation.z = sn(t * 2) * 0.08; P.head.rotation.x = -0.12;
  } else if (k === "idle") {
    seatLegs();
    if (chair) { chair.position.z = -0.5; const sw = sn(t * 0.3 + ph) * 0.25; chair.rotation.y = sw; P.root.rotation.y = sw; }
    P.root.position.z = -0.5;
    P.torso.rotation.x = -0.38; L.rotation.set(2.6, 0, 0.36); R.rotation.set(2.6, 0, -0.36); P.head.rotation.x = -0.15; P.head.rotation.y = sn(t * 0.4 + ph) * 0.15;
    P.legL.rotation.set(-1.82, 0, 0.05); P.legL.kn?.rotation.set(0.12, 0, 0); P.legR.rotation.set(-1.74, 0, -0.08); P.legR.kn?.rotation.set(0.2, 0, 0);
  } else if (k === "walking") {
    standLegs(); P.hips.position.y = 0.98 + Math.abs(sn(t * 9 + ph)) * 0.05;
    const s = sn(t * 9 + ph) * 0.6; P.legL.rotation.x = s; P.legR.rotation.x = -s; P.legL.kn?.rotation.set(Math.max(0, -s) * 0.8, 0, 0); P.legR.kn?.rotation.set(Math.max(0, s) * 0.8, 0, 0);
    L.rotation.set(-s * 0.7, 0, 0.12); R.rotation.set(s * 0.7, 0, -0.12); P.torso.rotation.x = 0.06;
  } else {
    standLegs(); P.hips.position.y = 0.98 + sn(t * 1.4 + ph) * 0.01;
    L.rotation.set(0.05, 0, 0.12); R.rotation.set(0.05, 0, -0.12); P.head.rotation.y = sn(t * 0.5 + ph) * 0.3;
  }
}

// ── Camera ──

export interface Orbit {
  theta: number; phi: number; rad: number; tt: number; tp: number; tr: number;
  target: THREE.Vector3; goal: THREE.Vector3; auto: boolean;
  minR: number; maxR: number;
}

export function makeOrbit(theta: number, phi: number, rad: number, target: THREE.Vector3, minR: number, maxR: number): Orbit {
  return { theta, phi, rad, tt: theta, tp: phi, tr: rad, target: target.clone(), goal: target.clone(), auto: false, minR, maxR };
}

export function stepOrbit(O: Orbit, camera: THREE.PerspectiveCamera): void {
  if (O.auto) O.tt += 0.0025;
  O.target.lerp(O.goal, 0.08);
  O.theta += (O.tt - O.theta) * 0.12; O.phi += (O.tp - O.phi) * 0.12; O.rad += (O.tr - O.rad) * 0.12;
  camera.position.set(
    O.target.x + O.rad * Math.sin(O.phi) * Math.sin(O.theta),
    O.target.y + O.rad * Math.cos(O.phi),
    O.target.z + O.rad * Math.sin(O.phi) * Math.cos(O.theta),
  );
  camera.lookAt(O.target);
}

/**
 * Drag to orbit (the grabbed point follows the pointer, like OrbitControls), wheel or pinch to zoom,
 * click to pick. Returns the function that removes the listeners.
 */
export function attachOrbit(
  cv: HTMLCanvasElement,
  O: Orbit,
  pick: (e: PointerEvent) => string | null,
  onPick: (id: string | null) => void,
  onDragStart?: () => void,
): () => void {
  const pts = new Map<number, { x: number; y: number }>();
  let drag: { lx: number; ly: number; sx: number; sy: number; moved: boolean } | null = null;
  let pinch: { d: number; r: number } | null = null;
  const clampP = (p: number) => Math.max(0.08, Math.min(1.38, p));
  const clampR = (v: number) => Math.max(O.minR, Math.min(O.maxR, v));
  const down = (e: PointerEvent) => {
    cv.setPointerCapture(e.pointerId); pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) { const v = [...pts.values()]; pinch = { d: Math.hypot(v[0].x - v[1].x, v[0].y - v[1].y), r: O.tr }; }
    drag = { lx: e.clientX, ly: e.clientY, sx: e.clientX, sy: e.clientY, moved: false };
  };
  const move = (e: PointerEvent) => {
    if (pts.has(e.pointerId)) pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2 && pinch) {
      const v = [...pts.values()];
      O.tr = clampR((pinch.r * pinch.d) / Math.max(1, Math.hypot(v[0].x - v[1].x, v[0].y - v[1].y)));
      if (drag) drag.moved = true;
      return;
    }
    if (!drag) { cv.style.cursor = pick(e) ? "pointer" : "grab"; return; }
    const dx = e.clientX - drag.lx, dy = e.clientY - drag.ly; drag.lx = e.clientX; drag.ly = e.clientY;
    if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4) { drag.moved = true; cv.style.cursor = "grabbing"; O.auto = false; onDragStart?.(); }
    if (drag.moved) { const k = (2 * Math.PI) / Math.max(300, cv.clientHeight); O.tt -= dx * k; O.tp = clampP(O.tp - dy * k); }
  };
  const up = (e: PointerEvent) => {
    pts.delete(e.pointerId); if (pts.size < 2) pinch = null;
    if (drag && !drag.moved) onPick(pick(e));
    if (pts.size === 0) { drag = null; cv.style.cursor = "grab"; }
  };
  const wheel = (e: WheelEvent) => { e.preventDefault(); O.tr = clampR(O.tr * (e.deltaY > 0 ? 1.1 : 0.9)); };
  cv.addEventListener("pointerdown", down); cv.addEventListener("pointermove", move);
  cv.addEventListener("pointerup", up); cv.addEventListener("pointercancel", up);
  cv.addEventListener("wheel", wheel, { passive: false });
  cv.style.cursor = "grab"; cv.style.touchAction = "none";
  return () => {
    cv.removeEventListener("pointerdown", down); cv.removeEventListener("pointermove", move);
    cv.removeEventListener("pointerup", up); cv.removeEventListener("pointercancel", up);
    cv.removeEventListener("wheel", wheel);
  };
}

/** The agent id under the pointer (objects tagged with userData.agentId). */
export function makePicker(cv: HTMLCanvasElement, camera: THREE.Camera, targets: () => THREE.Object3D[]): (e: PointerEvent) => string | null {
  const ray = new THREE.Raycaster(); const ndc = new THREE.Vector2();
  return (e) => {
    const rc = cv.getBoundingClientRect();
    ndc.set(((e.clientX - rc.left) / rc.width) * 2 - 1, -((e.clientY - rc.top) / rc.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    for (const h of ray.intersectObjects(targets(), true)) {
      let o: THREE.Object3D | null = h.object;
      while (o) { if (typeof o.userData?.agentId === "string") return o.userData.agentId as string; o = o.parent; }
    }
    return null;
  };
}

/** A renderer that follows its container's size. */
export function makeRenderer(cv: HTMLCanvasElement, host: HTMLElement, camera: THREE.PerspectiveCamera): { r: THREE.WebGLRenderer; dispose: () => void } {
  const r = new THREE.WebGLRenderer({ canvas: cv, antialias: true });
  r.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFSoftShadowMap;
  const resize = () => {
    const w = host.clientWidth || 800, h = host.clientHeight || 600;
    r.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
  };
  resize();
  const ro = new ResizeObserver(resize); ro.observe(host);
  return { r, dispose: () => { ro.disconnect(); r.dispose(); } };
}
