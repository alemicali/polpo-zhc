/**
 * The agent page's left column with lots of data, and the engine at a glance:
 *
 * - the Hierarchy card of a foreman managing 18 agents and talking to 20: the first ones, «+N more»
 *   expands (aria-expanded), long names cut with their whole value in a tooltip;
 * - the Computers / Skills card with 20 + 20: chips wrap, fold behind «+N more»;
 * - the Engine card (display): a profile as is («as profile»), with an override (chip + tooltip
 *   «profile: high → agent: medium»), the instance default, a custom (legacy) engine;
 * - the agents list label: «codex-sol · Codex · GPT-6.2 Sol · high», override marker, instance default;
 * - the Add agent dialog: profile-first, saving engineProfile with an effort override.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AgentDetailContext, type AgentDetailContextValue } from "../src/components/agents/agent-detail-context";
import { AgentsPageContext, type AgentsPageContextValue } from "../src/components/agents/agents-page-context";
import { EngineIndexContext } from "../src/components/shared/engine-index-context";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../src/components/shared/agent-avatar", () => ({ AgentAvatar: () => <span>avatar</span> }));

import { AgentHierarchyCard } from "../src/components/agents/agent-hierarchy-card";
import { AgentCapabilitiesCard } from "../src/components/agents/agent-capabilities-card";
import { AgentEngineSummaryCard } from "../src/components/agents/agent-engine-summary-card";
import { AgentEngineLabel } from "../src/components/shared/agent-engine-label";
import { AddAgentDialog } from "../src/components/agents/agents-dialogs";
import { agentEngineSummary, engineSelectionFromForm, profileForLegacy } from "../src/lib/agent-engine-summary";

const many = <T,>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
const LONG = "a-very-long-agent-name-that-would-never-fit-in-the-sidebar-of-the-agent-page";

const ENGINES = {
  defaultProfile: "codex-sol",
  gateways: [{ id: "chatgpt-nina", label: "ChatGPT (Nina)", kind: "chatgpt-subscription" }],
  profiles: [
    { id: "codex-sol", harness: "codex", gateway: "chatgpt-nina", model: "gpt-6.2-sol", params: { effort: "high", maxBudgetUsd: 5 }, computers: ["dev-box"] },
    { id: "glm", harness: "opencode", model: "zai/glm-5.3", enabled: false },
  ],
  warnings: [],
};

let root: Root;
let container: HTMLDivElement;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON request bodies, read in assertions
let calls: Array<{ method: string; path: string; body?: any }>;
let resolved: unknown;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  calls = [];
  resolved = undefined;
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname.replace("/api/v1", "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? "GET", path, body });
    const ok = (data: unknown) => Promise.resolve(new Response(JSON.stringify({ ok: true, data }), { status: 200 }));
    if (path === "/engines") return ok(ENGINES);
    if (path === "/engines/resolve") return ok({ resolved, snapshot: {}, profileDriven: true });
    return ok({});
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); });
const q = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const qa = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];

function detail(agent: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    state: { agent, manager: null, subordinates: [], ...extra },
    actions: { refetch: async () => undefined },
    meta: { agentName: agent.name },
  } as unknown as AgentDetailContextValue;
}
async function render(node: React.ReactNode, ctx?: AgentDetailContextValue) {
  await act(async () => root.render(<MemoryRouter>{ctx ? <AgentDetailContext value={ctx}>{node}</AgentDetailContext> : node}</MemoryRouter>));
  await flush();
}

describe("left column with big data", () => {
  test("hierarchy: 18 direct reports fold behind «+13 more», talks-to chips fold too; long names keep a tooltip", async () => {
    const subordinates = many(18, (i) => ({ name: i === 0 ? LONG : `worker-${i}`, identity: { title: `Title ${i}` } }));
    const agent = { name: "foreman", reportsTo: "boss", talksTo: { mode: "list", agents: many(20, (i) => `peer-${i}`) } };
    await render(<AgentHierarchyCard />, detail(agent, { subordinates }));
    const reports = q('[data-testid="hierarchy-reports"]')!;
    expect(reports.querySelectorAll('[data-testid="hierarchy-agent"]')).toHaveLength(5);
    const toggle = q<HTMLButtonElement>('[data-testid="hierarchy-reports-toggle"]')!;
    expect(toggle.textContent).toBe("+13 more");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle.click());
    expect(reports.querySelectorAll('[data-testid="hierarchy-agent"]')).toHaveLength(18);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toBe("Show less");
    // the long name is cut (truncate) with its whole value on hover
    const first = reports.querySelector('[data-testid="hierarchy-agent"]')!;
    expect(first.getAttribute("title")).toContain(LONG);
    expect(first.querySelector(".truncate")!.textContent).toBe(LONG);
    // talks to: 8 chips, then +12 more
    expect(qa('[data-testid="hierarchy-talk-chip"]')).toHaveLength(8);
    expect(q('[data-testid="hierarchy-talks-list-toggle"]')!.textContent).toBe("+12 more");
    expect(q('[data-testid="hierarchy-talks"]')!.textContent).toContain("Only listed agents");
  });

  test("computers and skills: 20 + 20 as wrapping chips, «+12 more» each, default computer first", async () => {
    const agent = { name: "foreman", computers: many(20, (i) => `box-${i}`), defaultComputer: "box-7", skills: many(20, (i) => (i === 3 ? LONG : `skill-${i}`)) };
    await render(<AgentCapabilitiesCard />, detail(agent));
    const computers = q('[data-testid="agent-computers-list"]')!;
    expect(computers.className).toContain("flex-wrap");
    const chips = qa('[data-testid="agent-computer-chip"]');
    expect(chips).toHaveLength(8);
    expect(chips[0]!.textContent).toBe("box-7");
    expect(chips[0]!.getAttribute("title")).toBe("box-7 (default computer)");
    expect(q('[data-testid="agent-skills-list-toggle"]')!.textContent).toBe("+12 more");
    const long = qa('[data-testid="agent-skill-chip"]').find((c) => c.getAttribute("title") === LONG)!;
    expect(long.querySelector(".truncate")).not.toBeNull();
    await act(async () => q<HTMLButtonElement>('[data-testid="agent-skills-list-toggle"]')!.click());
    expect(qa('[data-testid="agent-skill-chip"]')).toHaveLength(20);
  });
});

describe("engine card (display)", () => {
  const trace = (agentFields?: string[]) => [
    { level: "agent", profile: "codex-sol", fields: ["profile", "harness", "gateway", "model", "params.effort", "params.maxBudgetUsd", "computers"] },
    ...(agentFields ? [{ level: "agent", fields: agentFields }] : []),
  ];

  test("a profile as is: every field it brings, with marks, «as profile», no override", async () => {
    resolved = { harness: "codex", profile: "codex-sol", gateway: "chatgpt-nina", model: "gpt-6.2-sol", params: { effort: "high", maxBudgetUsd: 5 }, computers: ["dev-box"], trace: trace(), warnings: [] };
    await render(<AgentEngineSummaryCard />, detail({ name: "ricerca", engineProfile: "codex-sol" }));
    expect(q('[data-testid="engine-summary-source"]')!.getAttribute("data-source")).toBe("agent-profile");
    expect(q('[data-testid="engine-summary-profile"]')!.textContent).toBe("codex-sol");
    expect(q('[data-testid="engine-summary-badge"]')!.textContent).toBe("as profile");
    expect(q('[data-testid="engine-row-harness"]')!.textContent).toBe("Codex");
    expect(q('[data-testid="engine-row-gateway"]')!.textContent).toBe("ChatGPT (Nina)");
    expect(q('[data-testid="engine-row-model"]')!.textContent).toBe("GPT-6.2 Sol");
    expect(q('[data-testid="engine-row-effort"]')!.textContent).toBe("high");
    expect(q('[data-testid="engine-row-maxBudgetUsd"]')!.textContent).toBe("$5 / run");
    expect(q('[data-testid="engine-row-computers"]')!.textContent).toBe("dev-box");
    // logos: harness, gateway and model maker, each with an accessible name somewhere
    expect(q('[data-testid="engine-row-harness"] [data-logo]')!.getAttribute("data-logo")).toBe("openai");
    expect(q('[data-testid="agent-engine-summary"] [role="img"][aria-label]')).not.toBeNull();
    expect(q('[data-testid="engine-override-chip"]')).toBeNull();
  });

  test("an override: the field marked, chip tooltip «profile: high → agent: medium»", async () => {
    resolved = { harness: "codex", profile: "codex-sol", gateway: "chatgpt-nina", model: "gpt-6.2-sol", params: { effort: "medium", maxBudgetUsd: 5 }, trace: trace(["params.effort"]), warnings: [] };
    await render(<AgentEngineSummaryCard />, detail({ name: "ricerca", engineProfile: { profile: "codex-sol", params: { effort: "medium" } } }));
    expect(q('[data-testid="engine-summary-badge"]')!.textContent).toBe("1 override");
    const chips = qa('[data-testid="engine-override-chip"]');
    expect(chips).toHaveLength(1);
    expect(chips[0]!.getAttribute("title")).toBe("profile: high → agent: medium");
    expect(chips[0]!.getAttribute("aria-label")).toBe("Effort overridden: profile: high → agent: medium");
    expect(q('[data-row="effort"]')!.getAttribute("data-override")).toBe("true");
    expect(q('[data-row="model"]')!.getAttribute("data-override")).toBeNull();
  });

  test("no profile of its own: «instance default: codex-sol» and the same breakdown", async () => {
    resolved = { harness: "codex", profile: "codex-sol", gateway: "chatgpt-nina", model: "gpt-6.2-sol", params: { effort: "high" }, trace: [{ level: "instance", profile: "codex-sol", fields: ["profile", "harness", "model"] }], warnings: [] };
    await render(<AgentEngineSummaryCard />, detail({ name: "nuovo" }));
    const src = q('[data-testid="engine-summary-source"]')!;
    expect(src.getAttribute("data-source")).toBe("instance-default");
    expect(src.textContent).toContain("instance default:codex-sol");
    expect(q('[data-testid="engine-row-model"]')!.textContent).toBe("GPT-6.2 Sol");
  });

  test("a custom (legacy) engine: «custom engine», its fields and a «convert to profile» hint", async () => {
    resolved = { harness: "claude-code", model: "claude-sonnet-4-6", params: { effort: "low" }, trace: [{ level: "agent", fields: ["harness", "model", "params.effort"] }], warnings: [] };
    await render(<AgentEngineSummaryCard />, detail({ name: "old", engine: { harness: "claude-code", model: "claude-sonnet-4-6", effort: "low" } }));
    expect(q('[data-testid="engine-summary-source"]')!.getAttribute("data-source")).toBe("legacy");
    expect(q('[data-testid="engine-summary-source"]')!.textContent).toContain("custom engine");
    expect(q('[data-testid="engine-row-harness"]')!.textContent).toBe("Claude Code");
    expect(q('[data-testid="engine-summary-convert"]')!.textContent).toContain("convert it to a profile");
  });

  test("a disabled profile: «Disabled»; a problem reads «Unhealthy»", async () => {
    resolved = { harness: "opencode", profile: "glm", model: "zai/glm-5.3", params: {}, trace: [{ level: "agent", profile: "glm", fields: ["profile", "harness", "model"] }], warnings: [], problem: "no gateway" };
    await render(<AgentEngineSummaryCard />, detail({ name: "kimi", engineProfile: "glm" }));
    expect(qa('[data-testid="engine-summary-badge"]').map((b) => b.textContent)).toContain("Disabled");
    expect(q('[data-testid="engine-summary-problem"]')!.textContent).toBe("Unhealthy · no gateway");
  });

  test("helpers: the selection from the editor form, the profile matching a legacy engine", () => {
    const sol = ENGINES.profiles[0]!;
    expect(engineSelectionFromForm({ profile: "codex-sol", effort: "", maxBudgetUsd: "" }, sol as never)).toEqual({ selection: "codex-sol" });
    expect(engineSelectionFromForm({ profile: "codex-sol", effort: "high", maxBudgetUsd: "5" }, sol as never)).toEqual({ selection: "codex-sol" });
    expect(engineSelectionFromForm({ profile: "codex-sol", effort: "medium", maxBudgetUsd: "2" }, sol as never)).toEqual({ selection: { profile: "codex-sol", params: { effort: "medium", maxBudgetUsd: 2 } } });
    expect(engineSelectionFromForm({ profile: "", effort: "", maxBudgetUsd: "" })).toEqual({ selection: null });
    expect(engineSelectionFromForm({ profile: "codex-sol", effort: "", maxBudgetUsd: "-1" }, sol as never).error).toContain("positive");
    expect(profileForLegacy({ harness: "codex", model: "gpt-6.2-sol", effort: "low" }, ENGINES.profiles as never)).toEqual({ profile: sol, selection: { profile: "codex-sol", params: { effort: "low" } } });
    expect(profileForLegacy({ harness: "claude-code", model: "x" }, ENGINES.profiles as never)).toBeUndefined();
  });
});

describe("agents list label", () => {
  async function label(agent: Record<string, unknown>) {
    await act(async () => root.render(
      <MemoryRouter><EngineIndexContext value={{ engines: ENGINES as never, request: () => undefined }}><AgentEngineLabel agent={agent as never} /></EngineIndexContext></MemoryRouter>,
    ));
    return q('[data-testid="agent-engine-label"]')!;
  }

  test("a profile: marks and «codex-sol · Codex · GPT-6.2 Sol · high»", async () => {
    const el = await label({ name: "a", engineProfile: "codex-sol" });
    expect(q('[data-testid="agent-engine-label-text"]')!.textContent).toBe("codex-sol · Codex · GPT-6.2 Sol · high");
    expect(el.querySelector('[data-testid="profile-logos"]')!.getAttribute("aria-label")).toBe("Codex on the ChatGPT plan with GPT-6.2 Sol");
    expect(q('[data-testid="agent-engine-label-override"]')).toBeNull();
  });

  test("an override: the marker with «profile: high → agent: medium»", async () => {
    await label({ name: "ricerca", engineProfile: { profile: "codex-sol", params: { effort: "medium" } } });
    expect(q('[data-testid="agent-engine-label-text"]')!.textContent).toBe("codex-sol · Codex · GPT-6.2 Sol · medium");
    expect(q('[data-testid="agent-engine-label-override"]')!.getAttribute("title")).toBe("Effort: profile: high → agent: medium");
  });

  test("inherited: «instance default»; legacy: the model with «custom»", async () => {
    const el = await label({ name: "nuovo" });
    expect(el.getAttribute("data-source")).toBe("instance-default");
    expect(q('[data-testid="agent-engine-label-default"]')!.textContent).toBe("instance default");
    const legacy = await label({ name: "old", model: "openai:gpt-5" });
    expect(legacy.getAttribute("data-source")).toBe("legacy");
    expect(legacy.textContent).toContain("custom");
    expect(agentEngineSummary({ name: "x", engine: "external" }, ENGINES as never).source).toBe("external");
  });
});

describe("Add agent dialog: profile-first", () => {
  test("picks a profile with an effort override and saves engineProfile (no free model)", async () => {
    const addAgent = vi.fn(async () => undefined);
    const ctx = { state: { teams: [{ name: "main", agents: [] }] }, actions: { addAgent }, meta: {} } as unknown as AgentsPageContextValue;
    await act(async () => root.render(<AgentsPageContext value={ctx}><AddAgentDialog /></AgentsPageContext>));
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Add Agent"))!.click());
    await flush();
    const set = async (sel: string, value: string, proto: typeof HTMLSelectElement | typeof HTMLInputElement) => {
      const el = q<HTMLInputElement>(sel)!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(el, value);
        el.dispatchEvent(new Event(proto === HTMLSelectElement ? "change" : "input", { bubbles: true }));
      });
    };
    const profile = q<HTMLSelectElement>('select[aria-label="Engine profile"]')!;
    expect(profile.options[0]!.textContent).toBe("Use the instance default (codex-sol)");
    expect(q('[data-testid="new-agent-model"]')).toBeNull();
    await set('input[placeholder="e.g. frontend-dev"]', "ricerca", HTMLInputElement);
    await set('select[aria-label="Engine profile"]', "codex-sol", HTMLSelectElement);
    await set('select[aria-label="Effort override"]', "medium", HTMLSelectElement);
    await act(async () => (q<HTMLFormElement>("form")!).requestSubmit());
    await flush();
    expect(addAgent).toHaveBeenCalledWith({ name: "ricerca", role: undefined, engineProfile: { profile: "codex-sol", params: { effort: "medium" } } }, "main");
  });
});
