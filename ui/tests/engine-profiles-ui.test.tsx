/**
 * Engine profiles around the dashboard: the task engine control's profile (and next-run profile),
 * the override badge, the profile badge, the run card's profile / gateway / selection trace, the
 * agent Engine card's profile picker (own engine marked not in use, Disabled badge).
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { TaskRunContext } from "@polpo-ai/react";

vi.mock("../src/hooks/use-configured-providers", () => ({
  useConfiguredProviders: () => ({ configuredProviders: ["openai"], providerSources: { openai: "env" } }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const agentState = vi.hoisted(() => ({ agent: { name: "nina" } as Record<string, unknown> }));
vi.mock("../src/components/agents/agent-detail-context", () => ({
  useAgentDetail: () => ({ state: agentState, actions: { refetch: async () => {} }, meta: { agentName: "nina" } }),
}));

import { TaskEngineControl, TaskEngineOverrideBadge } from "../src/components/tasks/task-engine";
import { ProfileBadge } from "../src/components/shared/profile-badge";
import { RunContextCard } from "../src/components/shared/run-context";
import { AgentEngineCard } from "../src/components/agents/agent-engine-card";
import { describeTaskEngine, normalizeEngineOverride, withEngineField, withRunProfile } from "../src/lib/task-engine";
import { profileBadgeInfo } from "../src/lib/engines";

const PROFILES = [
  { id: "nina-sol", label: "GPT-6.2 Sol", harness: "codex", gateway: "chatgpt-nina", model: "gpt-6.2-sol" },
  { id: "nina-ink", harness: "opencode", gateway: "cf", model: "inkling" },
];
const writer = { name: "writer", model: "openai:gpt-5", reasoning: "high" };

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
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); });
const q = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
async function render(node: React.ReactNode) {
  await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>));
  await flush();
}

describe("task engine: profile", () => {
  test("helpers: a profile and a next-run profile are kept, cleared one at a time", () => {
    expect(withEngineField({ effort: "high" }, "profile", "nina-sol")).toEqual({ profile: "nina-sol", effort: "high" });
    expect(withEngineField({ profile: "nina-sol" }, "profile", undefined)).toBeNull();
    expect(withRunProfile({ profile: "nina-sol" }, "nina-ink")).toEqual({ profile: "nina-sol", run: { profile: "nina-ink" } });
    expect(withRunProfile({ run: { profile: "nina-ink" } }, undefined)).toBeNull();
    expect(normalizeEngineOverride({ profile: " ", run: {} })).toBeUndefined();
    expect(describeTaskEngine({ profile: "nina-sol" }, writer)).toEqual({ effort: "Reasoning: as the profile (nina-sol)", model: "Model: as the profile (nina-sol)", overridden: true });
  });

  test("inherit: the profile select reads inherit; no profiles, no select", async () => {
    await render(<TaskEngineControl override={undefined} agent={writer} onSave={vi.fn()} profiles={PROFILES} nextRun />);
    expect(q('[data-testid="task-engine-profile"]')!.textContent).toBe("Profile: inherit");
    expect(q('[data-testid="task-engine-next-run"]')!.textContent).toContain("Next run: as the others");
    await render(<TaskEngineControl override={undefined} agent={writer} onSave={vi.fn()} />);
    expect(q('[data-testid="task-engine-profile"]')).toBeNull();
    expect(q('[data-testid="task-engine-next-run"]')).toBeNull();
  });

  test("a task profile shows with its engine; Inherit clears everything", async () => {
    const onSave = vi.fn(async () => undefined);
    await render(<TaskEngineControl override={{ profile: "nina-sol", run: { profile: "nina-ink" } }} agent={writer} onSave={onSave} profiles={PROFILES} nextRun />);
    expect(q('[data-testid="task-engine-summary"]')!.textContent).toBe("override");
    expect(q('[data-testid="task-engine-profile"]')!.textContent).toBe("Profile: GPT-6.2 Sol · Codex · chatgpt-nina · gpt-6.2-sol");
    expect(q('[data-testid="task-engine-next-run"]')!.textContent).toContain("Next run only: nina-ink");
    await act(async () => { q<HTMLButtonElement>('[data-testid="task-engine-inherit"]')!.click(); });
    expect(onSave).toHaveBeenCalledWith(null);
  });

  test("the override badge: profile X, next run Y", async () => {
    await render(<TaskEngineOverrideBadge override={{ profile: "nina-sol", run: { profile: "nina-ink" }, effort: "high" }} />);
    expect(q('[data-testid="task-engine-badge"]')!.textContent).toBe("profile nina-sol · next run nina-ink · High");
  });
});

describe("profile badge and run card", () => {
  test("the badge: the id, the harness / gateway / model in the tooltip; nothing without a profile", async () => {
    await render(<><ProfileBadge id={undefined} /><ProfileBadge id="nina-sol" info={{ label: "GPT-6.2 Sol", harness: "codex", gateway: "chatgpt-nina", gatewayLabel: "ChatGPT (Nina)", model: "gpt-6.2-sol" }} /></>);
    const badges = document.querySelectorAll('[data-testid="profile-badge"]');
    expect(badges.length).toBe(1);
    expect(badges[0]!.textContent).toBe("nina-sol");
    expect(badges[0]!.getAttribute("title")).toBe("Engine profile GPT-6.2 Sol (nina-sol): Codex · ChatGPT (Nina) · gpt-6.2-sol");
  });

  test("the badge from the engines view (as Settings → Engines' profile cards draw it): gateway label resolved, unknown profile bare", async () => {
    const engines = { profiles: PROFILES, gateways: [{ id: "chatgpt-nina", label: "ChatGPT (Nina)" }] };
    await render(<><ProfileBadge id="nina-sol" info={profileBadgeInfo("nina-sol", engines)} testId="a" /><ProfileBadge id="ghost" info={profileBadgeInfo("ghost", engines)} testId="b" /></>);
    expect(q('[data-testid="a"]')!.getAttribute("title")).toBe("Engine profile GPT-6.2 Sol (nina-sol): Codex · ChatGPT (Nina) · gpt-6.2-sol");
    expect(q('[data-testid="b"]')!.getAttribute("title")).toBe("Engine profile ghost");
  });

  test("the run card: profile, gateway and how each level chose", async () => {
    const run: TaskRunContext = {
      runId: "r1", startedAt: "2026-11-29T10:00:00.000Z", status: "completed", engine: "codex", model: "gpt-6.2-sol",
      computer: { id: "host", kind: "host" }, sandbox: { provider: "local", ephemeral: false }, egress: { mode: "direct" },
      profile: "nina-sol", gateway: { id: "chatgpt-nina", label: "ChatGPT (Nina)", kind: "chatgpt-subscription" },
      selectionTrace: [{ level: "task", profile: "nina-sol", fields: ["profile"] }, { level: "agent", profile: "nina-ink", fields: ["profile"] }, { level: "run", fields: ["effort"] }],
      engineSnapshot: { harness: "codex", profile: "nina-sol", gateway: "chatgpt-nina", model: "gpt-6.2-sol", params: {}, trace: [], warnings: [], profileInfo: { id: "nina-sol", label: "GPT-6.2 Sol", version: 3 } },
    };
    await render(<RunContextCard runs={[run]} />);
    const sel = q('[data-testid="run-engine-selection"]')!;
    expect(q('[data-testid="run-profile"]')!.textContent).toBe("nina-sol");
    expect(q('[data-testid="run-profile"]')!.getAttribute("title")).toContain("Codex · ChatGPT (Nina) · gpt-6.2-sol");
    expect(sel.textContent).toContain("v3");
    expect(q('[data-testid="run-gateway"]')!.textContent).toBe("ChatGPT (Nina)ChatGPT plan");
    const levels = [...document.querySelectorAll('[data-testid="run-selection-trace"] [data-level]')].map((el) => el.getAttribute("data-level"));
    expect(levels).toEqual(["agent", "task", "run"]);
    expect(q('[data-testid="run-selection-trace"]')!.textContent).toBe("agentprofile nina-inktaskprofile nina-solruneffort");
  });

  test("a run without a profile: no selection line", async () => {
    const run = { runId: "r0", startedAt: "2026-11-29T10:00:00.000Z", status: "completed", engine: "polpo", computer: { id: "host", kind: "host" }, sandbox: { provider: "local", ephemeral: false }, egress: { mode: "direct" } } as TaskRunContext;
    await render(<RunContextCard runs={[run]} />);
    expect(q('[data-testid="run-engine-selection"]')).toBeNull();
  });
});

describe("agent Engine card: profile picker", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON request bodies, read in assertions
  let calls: Array<{ method: string; path: string; body?: any }>;
  beforeEach(() => {
    calls = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname.replace("/api/v1", "");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method: init?.method ?? "GET", path, body });
      const ok = (data: unknown) => Promise.resolve(new Response(JSON.stringify({ ok: true, data }), { status: 200 }));
      if (path === "/harnesses") return ok({ allowHost: false, computers: [], harnesses: [{ id: "claude-code", name: "Claude Code", enabled: true, agents: [] }] });
      if (path === "/harnesses/cli/accounts") return ok({ accounts: [] });
      if (path === "/harnesses/sessions") return ok({ sessions: [] });
      if (path === "/engines") return ok({ gateways: [{ id: "chatgpt-nina", label: "ChatGPT (Nina)" }], profiles: PROFILES, warnings: [] });
      return ok({});
    }));
  });

  const select = async (label: string, value: string) => {
    const el = q<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const save = async () => { await act(async () => { q<HTMLButtonElement>('[data-testid="agent-engine-profile-save"]')!.click(); }); await flush(); };

  test("profile-first: empty is the instance default; choosing a profile saves engineProfile on the agent", async () => {
    agentState.agent = { name: "nina", disabled: true };
    await render(<AgentEngineCard />);
    expect(q('[data-testid="agent-disabled-badge"]')!.textContent).toBe("Disabled");
    const el = q<HTMLSelectElement>('select[aria-label="Engine profile"]')!;
    expect(el.value).toBe("");
    expect([...el.options].map((o) => o.textContent)).toEqual([
      "Use the instance default (none set)", "GPT-6.2 Sol · Codex · ChatGPT (Nina) · gpt-6.2-sol", "nina-ink · OpenCode · cf · inkling", "External worker (Polpo never runs its tasks)",
    ]);
    // no free harness / model fields any more
    expect(q('select[aria-label="Engine"]')).toBeNull();
    await select("Engine profile", "nina-sol");
    await save();
    expect(calls.find((c) => c.method === "PATCH")).toEqual({ method: "PATCH", path: "/agents/nina", body: { engineProfile: "nina-sol", publish: false } });
  });

  test("with a profile: back to the instance default clears it (null); legacy fields are not in use and can be removed", async () => {
    agentState.agent = { name: "nina", engineProfile: "nina-sol", engine: { harness: "claude-code", model: "claude-sonnet-4-6" } };
    await render(<AgentEngineCard />);
    expect(q('[data-testid="agent-legacy-engine-text"]')!.textContent).toBe("Claude Code · claude-sonnet-4-6");
    expect(q('[data-testid="agent-legacy-engine"]')!.textContent).toContain("Not in use");
    expect(q<HTMLSelectElement>('select[aria-label="Engine profile"]')!.value).toBe("nina-sol");
    await select("Engine profile", "");
    await save();
    expect(calls.find((c) => c.method === "PATCH")!.body).toEqual({ engineProfile: null, publish: false });
    await act(async () => { q<HTMLButtonElement>('[data-testid="agent-legacy-drop"]')!.click(); });
    await flush();
    expect(calls.filter((c) => c.method === "PATCH").at(-1)!.body).toEqual({ engine: null, model: "", publish: false });
  });
});
