/**
 * The agent page's Performance view (donut of outcomes with legend and percentages, figures,
 * weekly trend, empty and loading states) and its Engine profiles tab (current engine, every
 * profile with whether it can run for the agent, related ones first).
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Task } from "@polpo-ai/react";

const resolveEngine = vi.hoisted(() => vi.fn());
const setEngineProfile = vi.hoisted(() => vi.fn(async () => ({})));
const ENGINES = vi.hoisted(() => ({
  gateways: [{ id: "cf", label: "Cloudflare", kind: "custom" }, { id: "gw-kimi", label: "AI Gateway", kind: "vercel-ai-gateway" }],
  profiles: [
    { id: "kimi-sol", harness: "opencode", gateway: "gw-kimi", model: "kimi-sol", params: { effort: "high" }, computers: ["kimi-box"], origin: "settings", editable: true, usage: { agents: ["kimi"], missions: [], tasks: [], default: false } },
    { id: "kimi-k3", harness: "opencode", gateway: "gw-kimi", model: "kimi-k3", origin: "settings", editable: true, usage: { agents: [], missions: [], tasks: [{ id: "t-open", title: "Open one" }], default: false } },
    { id: "kimi-broken", harness: "codex", gateway: "cf", model: "gpt-x", origin: "settings", editable: true, usage: { agents: [], missions: [], tasks: [], default: false } },
    { id: "nina-ds", harness: "polpo", model: "deepseek", computers: ["nina-box"], origin: "settings", editable: true, usage: { agents: ["nina"], missions: [], tasks: [], default: false } },
  ],
  warnings: [],
}));

/** The agent runs profile kimi-sol, named at the agent level (the step that set the harness). */
const PROFILE_RESOLUTION = {
  profileDriven: true,
  resolved: {
    harness: "opencode", profile: "kimi-sol", gateway: "gw-kimi", model: "kimi-sol", params: { effort: "high" }, warnings: [],
    trace: [{ level: "agent", profile: "kimi-sol", fields: ["profile", "harness", "gateway", "model", "params.effort"] }],
  },
  snapshot: {},
};
const RESOLUTION = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock("@polpo-ai/react", () => ({
  useEngines: () => ({ engines: ENGINES, isLoading: false, error: null, refetch: async () => undefined }),
  useEngineResolution: () => ({ resolution: RESOLUTION.value, isLoading: false, error: null, refetch: async () => undefined }),
  usePolpo: () => ({ client: { resolveEngine } }),
}));
vi.mock("../src/lib/harnesses-api", () => ({ harnessesApi: { setEngineProfile } }));
const toastWarning = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: toastWarning } }));
const ctx = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock("../src/components/agents/agent-detail-context", () => ({ useAgentDetail: () => ctx.value }));

import { AgentPerformanceView, AgentPerformanceSummary } from "../src/components/agents/agent-performance";
import { AgentProfilesTab } from "../src/components/agents/agent-profiles-tab";
import { agentProfileRows } from "../src/lib/agent-profiles";
import { effectiveProfile } from "../src/lib/engines";
import { outcomeCounts, outcomeSlices, weeklyTrend, taskAverages, formatTaskDuration } from "../src/lib/agent-performance";

const now = new Date();
const iso = (daysAgo: number) => new Date(now.getTime() - daysAgo * 86_400_000).toISOString();
const task = (id: string, status: Task["status"], extra: Partial<Task> = {}): Task => ({
  id, title: id, description: "", assignTo: "kimi", dependsOn: [], status, expectations: [], metrics: [], retries: 0, maxRetries: 2,
  createdAt: iso(1), updatedAt: iso(1), ...extra,
}) as Task;

const TASKS: Task[] = [
  task("d1", "done", { result: { exitCode: 0, stdout: "", stderr: "", duration: 60_000, assessment: { globalScore: 4 } as never }, cost: { usd: 0.5, tokens: 10, runs: 1 } }),
  task("d2", "done", { result: { exitCode: 0, stdout: "", stderr: "", duration: 120_000 }, updatedAt: iso(9) }),
  task("d3", "done"),
  task("f1", "failed", { result: { exitCode: 1, stdout: "", stderr: "", duration: 30_000 }, cost: { usd: 1.5, tokens: 10, runs: 2 } }),
  task("c1", "cancelled"),
  task("r1", "in_progress"),
  task("t-open", "pending", { engineOverride: { profile: "kimi-k3" } as never }),
];

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  RESOLUTION.value = PROFILE_RESOLUTION;
  resolveEngine.mockReset();
  resolveEngine.mockImplementation(async ({ run }: { run: { profile: string } }) => (
    run.profile === "kimi-broken"
      ? { profileDriven: true, problem: "Codex cannot run through gateway cf", resolved: { harness: "codex", params: {}, trace: [], warnings: [] } }
      : { profileDriven: true, resolved: { harness: "opencode", params: {}, trace: [], warnings: [] } }
  ));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); });
const q = (sel: string) => container.querySelector<HTMLElement>(sel);
/** In the whole document: a detail sheet is portalled to the body. */
const qd = (sel: string) => document.querySelector<HTMLElement>(sel);
const click = async (el: HTMLElement | null) => { await act(async () => { el!.click(); }); await flush(); };
/** Close the open detail sheet (its × button). */
const closeSheet = async () => click([...document.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Close") ?? null);
async function render(node: React.ReactNode) {
  await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>));
  await flush();
}

describe("agent performance", () => {
  test("helpers: outcomes, shares, averages, weekly trend", () => {
    const counts = outcomeCounts(TASKS);
    expect(counts).toEqual({ done: 3, failed: 1, cancelled: 1, active: 1, queued: 1 });
    const slices = outcomeSlices(counts);
    expect(slices.map((s) => [s.key, s.percent])).toEqual([["done", 43], ["failed", 14], ["cancelled", 14], ["active", 14], ["queued", 14]]);
    expect(slices[0]!.color).toBe("var(--success)");
    const avg = taskAverages(TASKS);
    expect(avg.avgCostUsd).toBe(1);
    expect(avg.avgDurationMs).toBe(70_000);
    expect(formatTaskDuration(70_000)).toBe("1 min");
    const weeks = weeklyTrend(TASKS, 8, now);
    expect(weeks).toHaveLength(8);
    expect(weeks.reduce((s, w) => s + w.done + w.failed, 0)).toBe(4);
  });

  test("the chart renders with a legend, percentages, figures and an accessible label", async () => {
    await render(<AgentPerformanceView tasks={TASKS} />);
    const donut = q('[data-testid="agent-performance-donut"]')!;
    expect(donut.getAttribute("role")).toBe("img");
    expect(donut.getAttribute("aria-label")).toBe("Task outcomes: 3 done (43%), 1 failed (14%), 1 cancelled (14%), 1 in progress (14%), 1 queued (14%)");
    expect(q('[data-testid="agent-performance-legend-done"]')!.textContent).toContain("Done3 · 43%");
    expect(q('[data-testid="agent-performance-legend-cancelled"]')!.textContent).toContain("not counted as a failure");
    expect(q('[data-testid="agent-performance-success"]')!.textContent).toContain("75%");
    expect(q('[data-testid="agent-performance-success"]')!.textContent).toContain("3 done out of 4 finished");
    expect(q('[data-testid="agent-performance-score"]')!.textContent).toContain("4.0/5");
    expect(q('[data-testid="agent-performance-cost"]')!.textContent).toContain("$1.00");
    expect(q('[data-testid="agent-performance-duration"]')!.textContent).toContain("1 min");
    expect(q('[data-testid="agent-performance-trend"]')).not.toBeNull();
    expect(q('[data-testid="agent-performance-trend-empty"]')).toBeNull();
  });

  test("empty and loading states", async () => {
    await render(<AgentPerformanceView tasks={[]} />);
    expect(q('[data-testid="agent-performance-empty"]')!.textContent).toContain("No tasks yet");
    expect(q('[data-testid="agent-performance-donut"]')).toBeNull();
    await render(<AgentPerformanceView tasks={[]} isLoading />);
    expect(q('[data-testid="agent-performance-loading"]')).not.toBeNull();
    await render(<AgentPerformanceSummary tasks={[]} />);
    expect(q('[data-testid="agent-performance-empty"]')).not.toBeNull();
  });

  test("the sidebar summary: donut, legend and the success rate explained", async () => {
    await render(<AgentPerformanceSummary tasks={TASKS} />);
    expect(q('[data-testid="agent-performance-donut"]')).not.toBeNull();
    expect(q('[data-testid="agent-performance-summary-rate"]')!.textContent).toBe("75% success rate: 3 of 4 finished tasks done (cancelled ones left out).");
  });
});

describe("agent engine profiles", () => {
  const agent = { name: "kimi", engineProfile: "kimi-sol", computers: ["kimi-box"], defaultComputer: "kimi-box" };

  test("rows: related first (current, default, open tasks, naming it), computers intersected", () => {
    const rows = agentProfileRows(ENGINES.profiles as never, agent, TASKS, "kimi-sol");
    expect(rows.map((r) => [r.profile.id, r.related])).toEqual([["kimi-sol", true], ["kimi-k3", true], ["kimi-broken", false], ["nina-ds", false]]);
    expect(rows[0]!.sharedComputers).toEqual(["kimi-box"]);
    expect(rows[1]!.openTasks).toEqual([{ id: "t-open", title: "t-open" }]);
    expect(rows[3]!.sharedComputers).toEqual([]);
  });

  test("lists the current engine and every profile, marking the ones that cannot run", async () => {
    ctx.value = { state: { agent, sortedTasks: TASKS }, actions: { refetch: async () => undefined }, meta: { agentName: "kimi" } };
    await render(<AgentProfilesTab />);
    // "Runs on now" is a compact row; its detail opens on click
    expect(q('[data-testid="agent-current-row"]')!.textContent).toContain("kimi-sol");
    expect(qd('[data-testid="agent-current-harness"]')).toBeNull();
    await click(q('[data-testid="agent-current-open"]'));
    const current = qd('[data-testid="agent-current-detail"]')!;
    expect(current.querySelector('[data-testid="agent-current-harness"]')!.textContent).toBe("OpenCode");
    expect(current.querySelector('[data-testid="agent-current-model"]')!.textContent).toBe("kimi-sol");
    expect(current.querySelector('[data-testid="agent-current-source"]')!.textContent).toContain("From profile kimi-sol");
    expect(current.querySelector('[data-testid="agent-current-trace"]')!.textContent).toContain("profile kimi-sol");
    await closeSheet();
    expect(qd('[data-testid="agent-current-detail"]')).toBeNull();

    const related = q('[data-testid="agent-profiles-related"]')!;
    expect([...related.querySelectorAll("li")].map((li) => li.dataset.testid)).toEqual(["agent-profile-kimi-sol", "agent-profile-kimi-k3"]);
    const others = q('[data-testid="agent-profiles-others"]')!;
    expect([...others.querySelectorAll("li")].map((li) => li.dataset.testid)).toEqual(["agent-profile-kimi-broken", "agent-profile-nina-ds"]);

    // the details of a profile are in its sheet, not on the row
    expect(q('[data-testid="agent-profile-kimi-sol"]')!.textContent).not.toContain("this agent has kimi-box");
    await click(q('[data-testid="agent-profile-open-kimi-sol"]'));
    expect(qd('[data-testid="agent-profile-engine-kimi-sol"]')!.textContent).toBe("OpenCode · AI Gateway · kimi-sol · effort high");
    expect(qd('[data-testid="agent-profile-details-kimi-sol"]')!.textContent).toContain("this agent has kimi-box");
    await closeSheet();
    await click(q('[data-testid="agent-profile-open-kimi-k3"]'));
    expect(qd('[data-testid="agent-profile-open-tasks-kimi-k3"]')!.textContent).toContain("1 open task of this agent");
    await closeSheet();
    await click(q('[data-testid="agent-profile-open-nina-ds"]'));
    expect(qd('[data-testid="agent-profile-details-nina-ds"]')!.textContent).toContain("none is this agent's");
    await closeSheet();

    expect(resolveEngine).toHaveBeenCalledWith({ agent: "kimi", run: { profile: "kimi-broken" } });
    expect(q('[data-testid="agent-profile-kimi-broken"]')!.dataset.usable).toBe("false");
    expect(q('[data-testid="agent-profile-kimi-broken"] [data-testid="profile-unhealthy"]')).not.toBeNull();
    expect(q('[data-testid="agent-profile-problem-kimi-broken"]')!.textContent).toBe("Codex cannot run through gateway cf");
    expect(q<HTMLButtonElement>('[data-testid="agent-profile-default-kimi-broken"]' as never)!.hasAttribute("disabled")).toBe(true);
    expect(q('[data-testid="agent-profile-kimi-k3"]')!.dataset.usable).toBe("true");

    await act(async () => { q('[data-testid="agent-profile-default-kimi-k3"]')!.click(); });
    await flush();
    expect(setEngineProfile).toHaveBeenCalledWith("kimi", "kimi-k3");
    expect(container.querySelector('a[href="/config?section=engines"]')).not.toBeNull();
  });

  test("a disabled profile: greyed with a Disabled pill and chip, not resolved, still settable as default with a warning; Runs on now warns", async () => {
    const nina = ENGINES.profiles.find((p) => p.id === "nina-ds")! as Record<string, unknown>;
    nina.enabled = false;
    RESOLUTION.value = {
      ...PROFILE_RESOLUTION, problem: "agent: profile \"kimi-sol\" is disabled",
      resolved: { ...PROFILE_RESOLUTION.resolved, problem: "agent: profile \"kimi-sol\" is disabled", disabledProfiles: ["kimi-sol"] },
    };
    try {
      ctx.value = { state: { agent, sortedTasks: TASKS }, actions: { refetch: async () => undefined }, meta: { agentName: "kimi" } };
      await render(<AgentProfilesTab />);
      expect(q('[data-testid="agent-current-row"] [data-testid="agent-current-disabled"]')!.textContent).toBe("Disabled");
      expect(q('[data-testid="agent-current-disabled-warning"]')!.textContent).toContain("this agent's new runs are paused");
      const row = q('[data-testid="agent-profile-nina-ds"]')!;
      expect(row.dataset.disabled).toBe("true");
      expect(row.querySelector('[data-testid="profile-disabled"]')!.textContent).toBe("Disabled");
      expect(row.querySelector('[data-testid="agent-profile-disabled-chip-nina-ds"]')).not.toBeNull();
      expect(resolveEngine).not.toHaveBeenCalledWith({ agent: "kimi", run: { profile: "nina-ds" } });
      const btn = q('[data-testid="agent-profile-default-nina-ds"]') as HTMLButtonElement;
      expect(btn.disabled).toBe(false);
      expect(btn.parentElement!.getAttribute("title")).toContain("Disabled");
      await act(async () => { btn.click(); });
      await flush();
      expect(setEngineProfile).toHaveBeenCalledWith("kimi", "nina-ds");
      expect(toastWarning).toHaveBeenCalledWith(expect.stringContaining("nina-ds is disabled"));
    } finally {
      delete nina.enabled;
    }
  });

  test("used / available are sub-tabs with their counts, the used one first; compact rows carry the profile's marks", async () => {
    ctx.value = { state: { agent, sortedTasks: TASKS }, actions: { refetch: async () => undefined }, meta: { agentName: "kimi" } };
    await render(<AgentProfilesTab />);
    const used = q('[data-testid="agent-profiles-tab-related"]')!;
    const others = q('[data-testid="agent-profiles-tab-others"]')!;
    expect(used.textContent).toBe("Used by this agent (2)");
    expect(others.textContent).toBe("Also available (2)");
    expect(used.getAttribute("aria-selected")).toBe("true");
    expect(q('[data-testid="agent-profiles-others"]')!.closest('[role="tabpanel"]')!.getAttribute("data-state")).toBe("inactive");
    await act(async () => { others.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
    await flush();
    expect(others.getAttribute("aria-selected")).toBe("true");
    expect(q('[data-testid="agent-profiles-others"]')!.closest('[role="tabpanel"]')!.getAttribute("data-state")).toBe("active");
    // OpenCode through the Vercel AI Gateway with a Kimi model
    const marks = q('[data-testid="agent-profile-kimi-sol"] [data-testid="profile-logos"]')!;
    expect([...marks.querySelectorAll('[data-testid="engine-logo-tile"]')].map((t) => t.getAttribute("data-logo"))).toEqual(["opencode", "vercel", "kimi"]);
    expect(q('[data-testid="agent-profile-sentence-kimi-sol"]')!.textContent).toBe("OpenCode on Vercel AI Gateway with Kimi Sol");
    expect(q('[data-testid="agent-current-name"]')!.textContent).toBe("kimi-sol");
    // compact rows like the agent's connectors: small marks, no detail on the row
    const row = q('[data-testid="agent-profile-kimi-sol"] [data-slot="engine-row"]')!;
    expect(row.querySelector('[data-testid="engine-logo-tile"]')!.className).toContain("h-7");
    expect(row.querySelector('[data-testid="agent-profile-engine-kimi-sol"]')).toBeNull();
    expect(q('[data-testid="agent-profile-kimi-sol"]')!.textContent).toContain("In use now");
  });

  test("runs now: a custom engine (no profile resolved) shows its harness, gateway and model with their marks, never a stale profile", async () => {
    // the instance default "polpo" was named, but the agent level replaced harness, gateway and model: no profile (PR #439)
    RESOLUTION.value = {
      profileDriven: true,
      resolved: {
        harness: "opencode", gateway: "gw-kimi", model: "moonshotai/kimi-k3.1", params: {}, warnings: [],
        trace: [
          { level: "instance", profile: "polpo", fields: ["profile", "harness"] },
          { level: "agent", fields: ["harness", "gateway", "model"] },
        ],
      },
      snapshot: {},
    };
    ctx.value = { state: { agent: { name: "kimi" }, sortedTasks: [] }, actions: { refetch: async () => undefined }, meta: { agentName: "kimi" } };
    await render(<AgentProfilesTab />);
    expect(q('[data-testid="agent-current-name"]')!.textContent).toBe("Custom engine");
    expect(q('[data-testid="agent-current-sentence"]')!.textContent).toBe("OpenCode on Vercel AI Gateway with Kimi K3.1");
    await click(q('[data-testid="agent-current-open"]'));
    expect(qd('[data-testid="agent-current-source"]')!.textContent).toContain("Custom: the agent's own engine");
    expect(qd('[data-testid="agent-current-source"]')!.textContent).not.toContain("polpo");
    expect(qd('[data-testid="agent-current-harness"]')!.textContent).toBe("OpenCode");
    expect(qd('[data-testid="agent-current-gateway"]')!.textContent).toBe("AI Gateway");
    const marks = q('[data-testid="agent-current-engine"] [data-testid="profile-logos"]')!;
    expect([...marks.querySelectorAll('[data-testid="engine-logo-tile"]')].map((t) => t.getAttribute("data-logo"))).toEqual(["opencode", "vercel", "moonshot"]);
    // and no profile card says "In use now"
    expect(container.textContent).not.toContain("In use now");
  });

  test("effectiveProfile: the resolved profile (unset: custom), with the levels that changed params on top", () => {
    expect(effectiveProfile({ trace: [{ level: "instance", profile: "polpo", fields: ["profile", "harness"] }, { level: "agent", fields: ["harness", "model"] }] }))
      .toEqual({ profile: null, overrides: [] });
    expect(effectiveProfile({ profile: "nina-sol", trace: [{ level: "agent", profile: "nina-sol", fields: ["profile", "harness", "model"] }, { level: "task", fields: ["params.effort"] }] }))
      .toEqual({ profile: "nina-sol", overrides: ["task"] });
    expect(effectiveProfile({ profile: "x", trace: [] })).toEqual({ profile: "x", overrides: [] });
    expect(effectiveProfile(undefined)).toEqual({ profile: null, overrides: [] });
  });
});

describe("time per task, both ways", () => {
  test("working time sums every run; total includes the pause", () => {
    const t0 = Date.parse("2026-12-08T00:00:00Z");
    const iso = (h: number) => new Date(t0 + h * 3_600_000).toISOString();
    const paused = {
      id: "p", title: "p", status: "done", assignTo: "a", createdAt: iso(0), updatedAt: iso(10),
      result: { exitCode: 0, stdout: "", stderr: "", duration: 600_000 },
      runs: [{ durationMs: 1_200_000, startedAt: iso(0), endedAt: iso(0.33) }, { durationMs: 600_000, startedAt: iso(9.8), endedAt: iso(10) }],
    } as unknown as Task;
    const avg = taskAverages([paused]);
    // both runs (30 min), not only the last one (10 min)
    expect(avg.avgDurationMs).toBe(1_800_000);
    // creation → end: 10 hours, the pause included
    expect(avg.avgTotalMs).toBe(36_000_000);
  });
});
