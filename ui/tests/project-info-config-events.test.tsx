import { act, useEffect, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

// ── SDK mock: a client with spies and an SSE event stream the test pushes into ──
type Ev = { id: string; event: string; data: unknown; timestamp: string };
const bus = vi.hoisted(() => {
  let events: Array<{ id: string; event: string; data: unknown; timestamp: string }> = [];
  const listeners = new Set<() => void>();
  return {
    get: () => events,
    push(event: string, data: unknown) {
      events = [...events, { id: String(events.length + 1), event, data, timestamp: new Date().toISOString() }];
      for (const l of listeners) l();
    },
    reset() { events = []; },
    subscribe(l: () => void) { listeners.add(l); return () => listeners.delete(l); },
  };
});
// a new client per test: the project info is cached per client
const ctx = vi.hoisted(() => ({ client: null as unknown as { getConfig: ReturnType<typeof vi.fn>; getHealth: ReturnType<typeof vi.fn>; getState: ReturnType<typeof vi.fn> } }));

vi.mock("@polpo-ai/react", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    usePolpo: () => ({ client: ctx.client, store: {} }),
    useEvents: (filter?: string[]) => {
      const all = useSyncExternalStore(bus.subscribe, bus.get, bus.get) as Ev[];
      return { events: filter ? all.filter((e) => filter.includes(e.event)) : all };
    },
  };
});

import { configChangeAffectsProjectInfo, useProjectInfo } from "../src/hooks/use-polpo";

const client = new Proxy({}, { get: (_t, key) => (ctx.client as Record<string | symbol, unknown>)[key] }) as typeof ctx.client;

let root: Root;
let container: HTMLDivElement;
let mounts = 0;
let renders: Array<ReturnType<typeof useProjectInfo>["info"]> = [];

function Probe() {
  const { info } = useProjectInfo();
  renders.push(info);
  useEffect(() => { mounts++; }, []);
  return <span data-testid="project">{info?.project ?? ""}</span>;
}

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  bus.reset();
  mounts = 0;
  renders = [];
  ctx.client = {
    getConfig: vi.fn().mockResolvedValue({ project: "acme", settings: { branding: { productName: "Acme" } } }),
    getHealth: vi.fn().mockResolvedValue({ version: "1.2.3" }),
    getState: vi.fn().mockResolvedValue({ project: "acme", tasks: [] }),
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

test("only branding and orchestrator name changes refresh the project info", () => {
  expect(configChangeAffectsProjectInfo({ changed: ["settings.harnesses"] })).toBe(false);
  expect(configChangeAffectsProjectInfo({ changed: ["settings.sandbox", "settings.computers"] })).toBe(false);
  expect(configChangeAffectsProjectInfo({ changed: [] })).toBe(false);
  expect(configChangeAffectsProjectInfo({ changed: ["settings.branding"] })).toBe(true);
  expect(configChangeAffectsProjectInfo({ changed: ["settings.orchestratorName"] })).toBe(true);
  // an older server sends no list: refresh
  expect(configChangeAffectsProjectInfo({ timestamp: "t" })).toBe(true);
  expect(configChangeAffectsProjectInfo(undefined)).toBe(true);
});

test("a config change elsewhere (a CLI account renamed) neither refetches nor remounts anything", async () => {
  await act(async () => root.render(<Probe />));
  await settle();
  expect(container.textContent).toBe("acme");
  // the project comes from the config: the full state (every task) is never downloaded for it
  expect(client.getState).not.toHaveBeenCalled();
  const configCalls = client.getConfig.mock.calls.length;
  const shown = renders.at(-1);

  await act(async () => bus.push("config:reloaded", { timestamp: "t1", changed: ["settings.harnesses"] }));
  await settle();
  await act(async () => bus.push("config:reloaded", { timestamp: "t2", changed: ["settings.sandbox"] }));
  await settle();

  expect(client.getConfig.mock.calls.length).toBe(configCalls);
  expect(client.getState).not.toHaveBeenCalled();
  expect(mounts).toBe(1);
  expect(renders.at(-1)).toBe(shown);
  expect(container.textContent).toBe("acme");
});

test("a branding change refreshes the project info in place, without a remount", async () => {
  await act(async () => root.render(<Probe />));
  await settle();
  const configCalls = client.getConfig.mock.calls.length;

  client.getConfig.mockResolvedValue({ project: "acme-2", settings: { branding: { productName: "Acme 2" } } });
  await act(async () => bus.push("config:reloaded", { timestamp: "t1", changed: ["settings.branding"] }));
  await settle();

  expect(client.getConfig.mock.calls.length).toBe(configCalls + 1);
  expect(container.textContent).toBe("acme-2");
  expect(mounts).toBe(1);
});

test("an unchanged refresh keeps the same info object (no re-render of the header and sidebar)", async () => {
  await act(async () => root.render(<Probe />));
  await settle();
  const shown = renders.at(-1);
  // an older server: no list, so it refreshes, but the answer is the same
  await act(async () => bus.push("config:reloaded", { timestamp: "t1" }));
  await settle();
  expect(client.getConfig.mock.calls.length).toBeGreaterThan(1);
  expect(renders.at(-1)).toBe(shown);
  expect(mounts).toBe(1);
});

test("falls back to the state when the config has no project name", async () => {
  client.getConfig.mockResolvedValue({ settings: {} });
  client.getState.mockResolvedValue({ project: "from-state", tasks: [] });
  await act(async () => root.render(<Probe />));
  await settle();
  expect(client.getState).toHaveBeenCalledTimes(1);
  expect(container.textContent).toBe("from-state");
});
