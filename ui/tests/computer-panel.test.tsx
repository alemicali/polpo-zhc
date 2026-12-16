/**
 * The computer and browser side panel (chat and task detail): the activity read from tool calls
 * and run logs, the empty state, the list, a call opened, the computer's live view, and the
 * open / closed state kept per conversation with its one-time auto-open.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("@/components/computers/computer-live-panel", () => ({
  ComputerLivePanel: ({ computerId }: { computerId: string }) => (
    <div data-testid="live-panel" data-computer={computerId}><button type="button">Take control</button></div>
  ),
}));
vi.mock("@/hooks/use-computers", () => ({
  useComputers: () => ({
    computers: [{ id: "w3d-pi", name: "W3D Pi", kind: "daytona", providerApi: "v2", status: "hibernated", uptimeMinutes: 0, agents: [] }],
    loading: false, error: null, refresh: async () => {}, upsert: () => {}, drop: () => {},
  }),
}));

import { TooltipProvider } from "../src/components/ui/tooltip";
import { ComputerPanelContent, ComputerSidePanel } from "../src/components/computer-panel/computer-side-panel";
import { ComputerPanelToggle } from "../src/components/computer-panel/computer-panel-toggle";
import {
  activityFromChatMessages,
  activityFromRunEntries,
  lastNamedComputer,
  latestPicture,
  panelKindOf,
  plainToolName,
} from "../src/lib/computer-activity";
import { resetComputerPanelStore, useComputerPanel, type PanelActivitySignal } from "../src/lib/computer-panel-store";
import type { ToolCallInfo } from "../src/components/ai-elements/tool-summary";

const TS = "2026-12-16T10:15:30.000Z";

const tool = (id: string, name: string, args: Record<string, unknown>, result?: string, state: ToolCallInfo["state"] = "completed", extra: Partial<ToolCallInfo> = {}): ToolCallInfo =>
  ({ id, name, arguments: args, result, state, ...extra });

const chatMessages = [
  { ts: TS, content: "", segments: [
    { type: "text", content: "Opening the site" },
    { type: "tool", tool: tool("t1", "browser_navigate", { url: "https://www.example.com/login" }, JSON.stringify({ url: "https://www.example.com/login", title: "Sign in" })) },
    { type: "tool", tool: tool("t2", "bash", { command: "ls" }, "a\nb") },
    { type: "tool", tool: tool("t3", "browser_snapshot", {}, JSON.stringify({ refs: { e12: { role: "button", name: "Accedi" } } })) },
    { type: "tool", tool: tool("t4", "browser_click", { selector: "@e12" }, "ok") },
    { type: "tool", tool: tool("t5", "browser_screenshot", { path: "shots/after.png" }, JSON.stringify({ path: "shots/after.png" })) },
  ] },
  { ts: TS, content: "", toolCalls: [tool("t6", "polpo_computer_screenshot", { id: "w3d-pi" }, "Desktop of w3d-pi", "completed", {
    images: [{ mediaId: "img_abc", index: 0, url: "/api/v1/media/images/img_abc/0", mimeType: "image/png" }],
  })] },
];

describe("activity from tool calls", () => {
  test("names: harness and MCP prefixes, browser and computer tools only", () => {
    expect(plainToolName("mcp__polpo__browser_click")).toBe("browser_click");
    expect(plainToolName("polpo_computer_exec")).toBe("computer_exec");
    expect(panelKindOf("mcp__playwright__browser_navigate")).toBe("browser");
    expect(panelKindOf("computer_input")).toBe("computer");
    expect(panelKindOf("bash")).toBeUndefined();
    expect(panelKindOf("computer_images_list")).toBeUndefined();
  });

  test("a chat's browser calls in order, with their page, element and pictures", () => {
    const items = activityFromChatMessages(chatMessages);
    expect(items.map((i) => i.name)).toEqual(["browser_navigate", "browser_snapshot", "browser_click", "browser_screenshot", "computer_screenshot"]);
    expect(items[0]).toMatchObject({ kind: "browser", label: "Opened", target: "example.com", page: { url: "https://www.example.com/login", title: "Sign in" }, state: "ok", ts: TS });
    expect(items[2]).toMatchObject({ label: "Clicked", target: "«Accedi»" });
    expect(items[3]!.screenshotPath).toBe("shots/after.png");
    expect(items[4]).toMatchObject({ kind: "computer", computerId: "w3d-pi" });
    expect(latestPicture(items)?.id).toBe("t6");
    expect(lastNamedComputer(items)).toBe("w3d-pi");
  });

  test("a task's log: tool_use with its result, still running only in the live run", () => {
    const entries = [
      { _run: true, runId: "r1", startedAt: TS },
      { ts: TS, type: "tool_use", tool: "browser_navigate", toolId: "a", input: { url: "https://shop.example.org" } },
      { ts: TS, type: "tool_result", tool: "browser_navigate", toolId: "a", content: "{\"url\":\"https://shop.example.org\"}" },
      { ts: TS, type: "tool_use", tool: "mcp__polpo__browser_click", toolId: "b", input: { selector: "#buy" } },
      { ts: TS, type: "tool_use", tool: "read", toolId: "c", input: { path: "x" } },
      { ts: TS, type: "tool_use", tool: "computer_exec", toolId: "d", input: { id: "w3d-pi", command: "df -h" } },
      { ts: TS, type: "tool_result", tool: "computer_exec", toolId: "d", content: "boom", isError: true },
    ] as never[];
    const live = activityFromRunEntries(entries, true);
    expect(live.map((i) => [i.name, i.state])).toEqual([["browser_navigate", "ok"], ["browser_click", "running"], ["computer_exec", "error"]]);
    expect(live[2]).toMatchObject({ label: "Ran a command", target: "df -h", computerId: "w3d-pi" });
    expect(activityFromRunEntries(entries, false)[1]!.state).toBe("interrupted");
  });
});

// ── Rendering ──

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  window.localStorage.clear();
  resetComputerPanelStore();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const render = async (node: React.ReactNode) => {
  await act(async () => root.render(<MemoryRouter><TooltipProvider>{node}</TooltipProvider></MemoryRouter>));
};
const q = (testId: string) => document.querySelector(`[data-testid="${testId}"]`);
const qa = (testId: string) => [...document.querySelectorAll(`[data-testid="${testId}"]`)];
const click = async (el: Element | null | undefined) => { await act(async () => { (el as HTMLElement).click(); }); };

describe("the panel", () => {
  test("empty: no computer or browser in use", async () => {
    await render(<ComputerPanelContent items={[]} live={false} onClose={() => {}} />);
    expect(q("computer-panel-empty")?.textContent).toContain("No computer or browser in use");
    expect(q("computer-panel-list")).toBeNull();
  });

  test("lists the browser calls, newest at the bottom, with thumbnails and the latest screenshot", async () => {
    const items = activityFromChatMessages(chatMessages);
    await render(<ComputerSidePanel open onOpenChange={() => {}} items={items} live={false} />);
    expect(q("computer-panel-column")).toBeTruthy();
    const rows = qa("computer-panel-item");
    expect(rows.map((r) => r.getAttribute("data-tool"))).toEqual(["browser_navigate", "browser_snapshot", "browser_click", "browser_screenshot", "computer_screenshot"]);
    expect(rows[2]!.textContent).toContain("Clicked · «Accedi»");
    const pics = qa("computer-panel-picture").map((img) => img.getAttribute("src"));
    expect(pics.some((src) => src?.includes("/api/v1/files/read?path=shots%2Fafter.png") && src.includes("thumb=1"))).toBe(true);
    expect(pics.some((src) => src?.includes("/api/v1/media/images/img_abc/0?thumb=1"))).toBe(true);
    // no remote computer: the latest picture on top
    expect(q("computer-panel-latest")).toBeTruthy();
  });

  test("a click opens the call: page link in a new tab, arguments, result, full-size picture; Back returns", async () => {
    const items = activityFromChatMessages(chatMessages);
    await render(<ComputerPanelContent items={items} live={false} onClose={() => {}} />);
    await click(qa("computer-panel-item")[0]);
    expect(q("computer-panel-detail")).toBeTruthy();
    const link = q("computer-panel-url") as HTMLAnchorElement;
    expect(link.href).toBe("https://www.example.com/login");
    expect(link.target).toBe("_blank");
    expect(q("computer-panel-args")?.textContent).toContain("\"url\": \"https://www.example.com/login\"");
    expect(q("computer-panel-result")?.textContent).toContain("Sign in");
    await click(document.querySelector('[aria-label="Back to the list"]'));
    expect(q("computer-panel-detail")).toBeNull();

    await click(qa("computer-panel-item")[3]);
    const full = q("computer-panel-picture") as HTMLImageElement;
    expect(full.getAttribute("src")).toContain("path=shots%2Fafter.png");
    expect(full.getAttribute("src")).not.toContain("thumb=1");
  });

  test("a remote computer: its live view, state and a link to its page", async () => {
    const items = activityFromChatMessages(chatMessages);
    await render(<ComputerPanelContent items={items} computerId="w3d-pi" live onClose={() => {}} />);
    expect(q("computer-panel-computer")?.textContent).toContain("W3D Pi");
    expect(q("computer-status")?.textContent).toBe("Hibernated");
    expect(q("live-panel")?.getAttribute("data-computer")).toBe("w3d-pi");
    expect(q("computer-panel-open-computer")?.getAttribute("href")).toBe("/computers/w3d-pi");
    expect(q("computer-panel-latest")).toBeNull();
  });

  test("this server and throwaway machines have no live view", async () => {
    await render(<ComputerPanelContent items={[]} computerId="host" live={false} onClose={() => {}} />);
    expect(q("computer-panel-computer")).toBeNull();
    expect(q("computer-panel-empty")).toBeTruthy();
  });
});

// ── Open / closed per conversation, auto-open once ──

function Harness({ scope, signal }: { scope: string; signal: PanelActivitySignal }) {
  const panel = useComputerPanel(scope, signal);
  return <ComputerPanelToggle open={panel.open} count={signal.count} live={signal.live} onToggle={panel.toggle} />;
}

const harness = (scope: string, signal: PanelActivitySignal) => render(<Harness scope={scope} signal={signal} />);
const setHarness = (next: { scope: string; signal: PanelActivitySignal }) => harness(next.scope, next.signal);
const toggle = () => q("computer-panel-toggle") as HTMLButtonElement;
const stored = () => JSON.parse(window.localStorage.getItem("polpo-computer-panel") ?? "{}") as { scopes?: Record<string, string> };

describe("open / closed", () => {
  test("the toggle is remembered per conversation in this browser", async () => {
    await harness("chat:s1", { count: 0, live: false });
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(q("computer-panel-dot")).toBeNull();
    await click(toggle());
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(stored().scopes?.["chat:s1"]).toBe("open");

    // another conversation keeps its own state; coming back finds it open
    await setHarness({ scope: "chat:s2", signal: { count: 0, live: false } });
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    await setHarness({ scope: "chat:s1", signal: { count: 0, live: false } });
    expect(toggle().getAttribute("aria-pressed")).toBe("true");

    // a reload reads it back
    await act(async () => root.unmount());
    root = createRoot(container);
    resetComputerPanelStore();
    await harness("chat:s1", { count: 0, live: false });
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
  });

  test("opens by itself the first time a tool starts, never again where the viewer closed it", async () => {
    await harness("task:t1", { count: 2, live: false });
    // history only: stays closed, the dot says there is something to see
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(q("computer-panel-dot")).toBeTruthy();

    await setHarness({ scope: "task:t1", signal: { count: 3, live: true } });
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(toggle().getAttribute("data-live")).toBe("true");

    await click(toggle());
    expect(stored().scopes?.["task:t1"]).toBe("closed");
    await setHarness({ scope: "task:t1", signal: { count: 4, live: true } });
    expect(toggle().getAttribute("aria-pressed")).toBe("false");

    // a call that showed up while the page was open (quick, never seen running) opens it too
    await setHarness({ scope: "task:t2", signal: { count: 0, live: false } });
    await setHarness({ scope: "task:t2", signal: { count: 1, live: false } });
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
  });

  test("storage blocked: still works in memory", async () => {
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    await harness("chat:s9", { count: 0, live: false });
    await click(toggle());
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    spy.mockRestore();
  });
});
