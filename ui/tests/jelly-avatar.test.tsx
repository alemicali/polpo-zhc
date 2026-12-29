/** An agent without a picture: the same creature as in the iPhone app (polpo-ios JellyAvatar.swift). */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AgentAvatar } from "../src/components/shared/agent-avatar";
import { setAgentFaces } from "../src/lib/agent-faces";
import { OTTO_EYES, ottoBlink, ottoLid, ottoPose } from "../src/lib/otto";
import { JELLY_SHAPES, JELLY_STILL, jellyFrame, jellyLook, jellyMotion } from "../src/lib/jelly";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setAgentFaces([]);
  vi.unstubAllGlobals();
});

test("the same name gives the same creature as in the app, whatever the case", () => {
  const look = (n: string) => { const l = jellyLook(n); return [l.seed, l.shape, l.eyes]; };
  expect(look("nina")).toEqual([43479, "gem", "calm"]);
  expect(look("atlas")).toEqual([22871, "pill", "calm"]);
  expect(look("claudio")).toEqual([24740, "drop", "cross"]);
  expect(look("otto")).toEqual([5900, "bubble", "calm2"]);
  expect(look("writer")).toEqual([31637, "gem", "calm"]);
  expect(look("Foreman")).toEqual([79179, "gem", "cross"]);
});

const points = (d: string) => [...d.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])] as const);

test("every shape fills its box; it moves, but never far, and blinks", () => {
  for (const shape of JELLY_SHAPES) {
    const still = points(jellyFrame(shape, "calm", JELLY_STILL).body);
    const xs = still.map((p) => p[0]), ys = still.map((p) => p[1]);
    expect(Math.min(...xs), shape).toBeGreaterThanOrEqual(0);
    expect(Math.max(...xs), shape).toBeLessThanOrEqual(100);
    expect(Math.max(...xs) - Math.min(...xs), shape).toBeGreaterThan(65);
    expect(Math.min(...ys), shape).toBeGreaterThanOrEqual(0);
    expect(Math.max(...ys), shape).toBeLessThanOrEqual(100);
    for (const working of [false, true]) for (let t = 0; t < 12; t += 0.21) {
      for (const [x, y] of points(jellyFrame(shape, "cross", jellyMotion(t, 7, working), t).body)) {
        expect(Number.isFinite(x) && Number.isFinite(y)).toBe(true);
        expect(Math.abs(x - 50), shape).toBeLessThan(75);
        expect(Math.abs(y - 50), shape).toBeLessThan(75);
      }
    }
  }
  const height = (blink: boolean) => { const ys = points(jellyFrame("ball", "calm", { ...JELLY_STILL, blink }).eyes).map((p) => p[1]); return Math.max(...ys) - Math.min(...ys); };
  expect(height(true)).toBeLessThan(height(false) / 4);
});

const draw = (el: React.ReactNode) => act(async () => root.render(el));
const jelly = () => container.querySelector("[data-testid=jelly-avatar]");

test("no picture: the creature of the technical name, also when the shown name is given; working says so", async () => {
  setAgentFaces([{ name: "casa", identity: { displayName: "Atlas" } }, { name: "speaker", identity: { displayName: "Polpo" } }]);
  await draw(<AgentAvatar name="casa" />);
  const shape = jelly()!.getAttribute("data-shape");
  expect(shape).toBe(jellyLook("casa").shape);
  expect(container.textContent).toBe("");
  await draw(<AgentAvatar name="Atlas" working />);
  expect(jelly()!.getAttribute("data-shape")).toBe(shape);
  expect(container.querySelector("[data-testid=agent-working-dot]")).not.toBeNull();
  // Polpo itself, though an agent is shown with that name
  await draw(<AgentAvatar name="Polpo" />);
  expect(jelly()).toBeNull();
  expect(container.querySelector("[data-testid=otto-avatar]")).not.toBeNull();
  await draw(<AgentAvatar name="speaker" />);
  expect(jelly()).not.toBeNull();
});

test("with a picture: the picture, known by the name alone, and the initials until it loads", async () => {
  setAgentFaces([{ name: "alessio", identity: { displayName: "Alessio Micali", avatar: "a.png" } }]);
  await draw(<AgentAvatar name="alessio" />);
  expect(jelly()).toBeNull();
  expect(container.textContent).toBe("AM");
});

test("on screen it moves; with reduced motion it stays still", async () => {
  let seen: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void = () => {};
  vi.stubGlobal("IntersectionObserver", class { constructor(cb: typeof seen) { seen = cb; } observe() {} unobserve() {} });
  const reduce = { matches: false, addEventListener: () => {}, removeEventListener: () => {} };
  vi.stubGlobal("matchMedia", () => reduce);
  await draw(<AgentAvatar name="nina" />);
  const body = () => jelly()!.querySelector("path")!.getAttribute("d");
  const still = jellyFrame("gem", "calm", JELLY_STILL).body;
  expect(body()).toBe(still);
  seen([{ target: jelly()!, isIntersecting: true }]);
  await vi.waitFor(() => expect(body()).not.toBe(still));
  reduce.matches = true;
  await draw(<AgentAvatar name="nina" working />);
  expect(body()).toBe(still);
});

test("Otto: Polpo's own avatar, whatever its name; it breathes and blinks, and half closes its eyes at work", async () => {
  setAgentFaces([{ name: "speaker", identity: { displayName: "Jarvis", avatar: "s.png" } }]);
  await draw(<AgentAvatar orchestrator name="Jarvis" />);
  expect(container.querySelector("[data-testid=otto-avatar] image")).not.toBeNull();
  let closed = 0;
  for (let t = 0; t < 42; t += 0.02) {
    const p = ottoPose(t, false);
    expect(Math.abs(p.scaleY - 1)).toBeLessThan(0.2);
    expect(p.offsetY).toBeGreaterThan(-0.13);
    if (ottoBlink(t) > 0.8) closed += 1;
    expect(ottoPose(t, true).lid).toBeGreaterThanOrEqual(0.22);
  }
  // about one blink every four seconds, each a moment
  expect(closed).toBeGreaterThan(5);
  expect(closed).toBeLessThan(60);
  expect(ottoLid(OTTO_EYES[0], 0).lid).toBe("");
  expect(ottoLid(OTTO_EYES[0], 1).lid).toMatch(/^M176\.0 215\.0H235\.0V/);
});
