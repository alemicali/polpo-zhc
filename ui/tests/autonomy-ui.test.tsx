import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { AgentAutonomy, AutonomyOverview, Intent } from "@polpo-ai/react";

const overview: AutonomyOverview = {
  policy: {},
  levels: [{ id: "L0", name: "Observer" }, { id: "L1", name: "Assistant" }, { id: "L2", name: "Operator" }, { id: "L3", name: "Delegate" }, { id: "L4", name: "Autonomous" }],
  table: [{ key: "execute", label: "Run commands", decisions: { L0: "deny", L1: "ask", L2: "auto", L3: "auto", L4: "auto" } }],
  seeded: [{ id: "seed-chat-message-preview", match: { tools: ["whatsapp_send"] }, decision: "ask", note: "A message to a person from a chat is shown as a preview" }],
  defaults: { chat: "L2", task: "L3", endpoint: "L1", channel_peer: "L1" },
  contexts: ["chat", "task", "endpoint", "channel_peer"],
  effects: ["read", "write_local", "communicate", "publish", "spend", "delete", "credential", "execute"],
};
const agent: AgentAutonomy = {
  agent: "ada", policy: { level: { chat: "L1" } },
  always: [{ id: "always-apr_1", match: { tools: ["bash"] }, decision: "auto", note: "Always allowed by alessio" }],
  effectiveLevels: { chat: "L1", task: "L3", endpoint: "L1", channel_peer: "L1" },
};
const intents: Intent[] = [
  { id: "int_a", agent: "ada", goal: "Answer buyers", outcome: "replies about shipping", standing: true, status: "active", scope: { tools: ["whatsapp_send"] },
    usage: { actions: 3, irreversible: 0 }, createdAt: "2026-12-17T10:00:00Z", updatedAt: "2026-12-17T10:00:00Z" },
  { id: "int_b", agent: "ada", goal: "List the lamp", outcome: "listed", status: "completed", scope: { domains: ["vinted.it"], effects: ["publish"], maxIrreversible: 1 },
    usage: { actions: 4, irreversible: 1 }, thread: { kind: "task", id: "t1" }, createdAt: "2026-12-17T09:00:00Z", updatedAt: "2026-12-17T09:30:00Z" },
];
const createIntent = vi.fn(async (b: unknown) => ({ ...intents[0], ...(b as object) }) as Intent);
const revokeIntent = vi.fn(async () => intents[0]);
const save = vi.fn(async () => {});
const forgetAlways = vi.fn(async () => {});
const simulate = vi.fn(async () => ({ decision: "ask" as const, reason: "execute at L1", source: { layer: "level" }, level: "L1" as const, effect: { effect: "execute" as const } }));

vi.mock("@polpo-ai/react", () => ({
  useAutonomy: (name?: string) => ({ overview, agent: name ? agent : undefined, decisions: [], isLoading: false, error: null, refetch: async () => {}, save, forgetAlways, simulate }),
  useIntents: () => ({ intents, isLoading: false, error: null, refetch: async () => {}, create: createIntent, update: vi.fn(), revoke: revokeIntent }),
  useAgents: () => ({ agents: [{ name: "ada" }], teams: [{ name: "sales", agents: [] }] }),
}));
vi.mock("../src/components/agents/agent-detail-context", () => ({ useAgentDetail: () => ({ meta: { agentName: "ada" } }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

afterEach(() => cleanup());

describe("autonomy UI", () => {
  it("Settings: ceilings, team rules, built-in rules, simulator", async () => {
    const { AutonomySection } = await import("../src/components/config/autonomy-section");
    render(<MemoryRouter><AutonomySection /></MemoryRouter>);
    expect(screen.getByTestId("autonomy-level-table").textContent).toContain("Run commands");
    expect(screen.getAllByTestId("autonomy-rule")[0].textContent).toContain("whatsapp_send");
    fireEvent.change(screen.getByLabelText("Instance ceiling"), { target: { value: "L1" } });
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ ceiling: "L1" }));
    fireEvent.change(screen.getByLabelText("Tool to simulate"), { target: { value: "bash" } });
    fireEvent.click(screen.getByRole("button", { name: "Simulate" }));
    await waitFor(() => expect(screen.getByTestId("autonomy-simulation").textContent).toContain("execute at L1"));
    expect(screen.getByTestId("autonomy-team-sales")).toBeTruthy();
  });

  it("Agent tab: levels per context, effective level, forget an always answer", async () => {
    save.mockClear();
    const { AgentAutonomyTab } = await import("../src/components/agents/agent-autonomy-tab");
    render(<MemoryRouter><AgentAutonomyTab /></MemoryRouter>);
    expect((screen.getByLabelText("Chat level") as HTMLSelectElement).value).toBe("L1");
    expect(screen.getByTestId("effective-task").textContent).toBe("Gets L3");
    fireEvent.change(screen.getByLabelText("Tasks level"), { target: { value: "L2" } });
    fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ level: { chat: "L1", task: "L2" } }));
    fireEvent.click(screen.getByRole("button", { name: "Forget always-apr_1" }));
    await waitFor(() => expect(forgetAlways).toHaveBeenCalledWith("always-apr_1"));
  });

  it("Agent tab: intents with status and usage, revoke an open one, write a standing one", async () => {
    const { AgentAutonomyTab } = await import("../src/components/agents/agent-autonomy-tab");
    render(<MemoryRouter><AgentAutonomyTab /></MemoryRouter>);
    const rows = screen.getAllByTestId("intent-row");
    expect(rows.map((r) => r.getAttribute("data-status"))).toEqual(["active", "completed"]);
    expect(rows[0].textContent).toContain("Standing");
    expect(rows[1].textContent).toContain("1/1 irreversible");
    expect(screen.queryByRole("button", { name: "Revoke int_b" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Revoke int_a" }));
    await waitFor(() => expect(revokeIntent).toHaveBeenCalledWith("int_a"));
    fireEvent.click(screen.getByRole("button", { name: /Standing intent/ }));
    fireEvent.change(screen.getByLabelText("Intent goal"), { target: { value: "Answer buyers on Subito" } });
    fireEvent.change(screen.getByLabelText("Intent outcome"), { target: { value: "replies" } });
    fireEvent.change(screen.getByLabelText("Intent tools"), { target: { value: "browser_*, whatsapp_send" } });
    fireEvent.change(screen.getByLabelText("Intent irreversible actions"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: /Activate/ }));
    await waitFor(() => expect(createIntent).toHaveBeenCalledWith({ agent: "ada", goal: "Answer buyers on Subito", outcome: "replies", standing: true, scope: { tools: ["browser_*", "whatsapp_send"], maxIrreversible: 0 } }));
  });
});
