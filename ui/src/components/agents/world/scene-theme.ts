/**
 * The 3D views take every colour from the design tokens (index.css, Configuration → Appearance),
 * like the rest of the app: a token's value (any CSS colour: oklch, hex…) is resolved to RGB by
 * painting it on a 1×1 canvas. Re-read when the theme changes (light/dark, palette, custom look).
 */

export interface Rgb { r: number; g: number; b: number }

let probe: CanvasRenderingContext2D | null = null;

/** A CSS colour (any syntax the browser knows) as 0…1 RGB; null when it is not a colour. */
export function resolveCssColor(value: string): Rgb | null {
  const v = value.trim();
  if (!v) return null;
  if (!probe) {
    const c = document.createElement("canvas");
    c.width = 1; c.height = 1;
    probe = c.getContext("2d", { willReadFrequently: true });
  }
  if (!probe) return null;
  probe.clearRect(0, 0, 1, 1);
  probe.fillStyle = "transparent";
  probe.fillStyle = v;
  probe.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
  if (a === 0) return null;
  return { r: r / 255, g: g / 255, b: b / 255 };
}

export const SCENE_TOKENS = [
  "background", "foreground", "card", "muted", "muted-foreground", "border", "input", "primary", "primary-foreground",
  "accent", "secondary", "success", "warning", "destructive", "info", "chart-1", "chart-2", "chart-3", "chart-4", "chart-5",
  "agent-1", "agent-2", "agent-3", "agent-4", "agent-5", "agent-6", "agent-7", "agent-8", "agent-9", "agent-10",
] as const;
export type SceneToken = (typeof SCENE_TOKENS)[number];

export interface SceneTheme {
  dark: boolean;
  /** The token as a CSS string usable on a canvas (rgb()), and as 0…1 RGB. */
  css: Record<SceneToken, string>;
  rgb: Record<SceneToken, Rgb>;
  fontSans: string;
  fontMono: string;
}

/** A resolved token as a canvas fill (hex digits computed from the token, never a fixed colour). */
function toCss(c: Rgb): string {
  const h = (x: number) => Math.max(0, Math.min(255, Math.round(x * 255))).toString(16).padStart(2, "0");
  return "#" + h(c.r) + h(c.g) + h(c.b);
}

/** Mix two colours (t = 0 → a, 1 → b), as CSS. */
export function mixCss(a: Rgb, b: Rgb, t: number): string {
  return toCss({ r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t });
}

export function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return { r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t };
}

/** Read the tokens now (from <html>, where the theme puts them). */
export function readSceneTheme(root: HTMLElement = document.documentElement): SceneTheme {
  const cs = getComputedStyle(root);
  const css = {} as Record<SceneToken, string>;
  const rgb = {} as Record<SceneToken, Rgb>;
  const grey: Rgb = { r: 0.5, g: 0.5, b: 0.5 };
  for (const t of SCENE_TOKENS) {
    const c = resolveCssColor(cs.getPropertyValue(`--${t}`)) ?? grey;
    rgb[t] = c;
    css[t] = toCss(c);
  }
  const fontSans = cs.getPropertyValue("--font-sans").trim() || "system-ui, sans-serif";
  const fontMono = cs.getPropertyValue("--font-mono").trim() || "monospace";
  return { dark: root.classList.contains("dark"), css, rgb, fontSans, fontMono };
}

/** The agent colour token of a colour index (1…10). */
export function agentToken(index: number): SceneToken {
  const i = ((Math.round(index) - 1) % 10 + 10) % 10 + 1;
  return `agent-${i}` as SceneToken;
}

/** Calls back when the theme changes (the class or style of <html>). */
export function watchTheme(onChange: () => void): () => void {
  const mo = new MutationObserver(() => onChange());
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme", "data-palette"] });
  return () => mo.disconnect();
}
