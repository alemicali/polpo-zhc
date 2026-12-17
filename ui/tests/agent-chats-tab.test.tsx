import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ChatSession } from "@polpo-ai/react";
import { agentChatSessions } from "../src/lib/agent-chats";

const sessions: ChatSession[] = [
  { id: "a1", title: "Preventivo Rossi", agent: "leo", messageCount: 4, createdAt: "2026-12-10T10:00:00Z", updatedAt: "2026-12-10T10:00:00Z" },
  { id: "a2", title: "Logo nuovo", agent: "leo", messageCount: 1, starred: true, createdAt: "2026-12-16T10:00:00Z", updatedAt: "2026-12-16T10:00:00Z" },
  { id: "p1", title: "Polpo", messageCount: 2, createdAt: "2026-12-17T10:00:00Z", updatedAt: "2026-12-17T10:00:00Z" },
  { id: "o1", title: "Altro agente", agent: "nina", messageCount: 2, createdAt: "2026-12-17T10:00:00Z", updatedAt: "2026-12-17T10:00:00Z" },
];

vi.mock("@polpo-ai/react", () => ({ useSessions: () => ({ sessions, isLoading: false, error: null }) }));
vi.mock("../src/components/agents/agent-detail-context", () => ({
  useAgentDetail: () => ({ state: { agent: { name: "leo", identity: { displayName: "Leo" } } } }),
}));

describe("the agent's chats", () => {
  it("keeps only the agent's threads, latest first, searchable by title", () => {
    expect(agentChatSessions(sessions, "leo", "").map((s) => s.id)).toEqual(["a2", "a1"]);
    expect(agentChatSessions(sessions, "leo", "rossi").map((s) => s.id)).toEqual(["a1"]);
  });

  it("links each chat to the chat page", async () => {
    const { AgentChatsTab, AgentChatsCount } = await import("../src/components/agents/agent-chats-tab");
    render(<MemoryRouter><AgentChatsTab /><AgentChatsCount agent="leo" /></MemoryRouter>);
    expect(screen.getByTestId("agent-chat-a2").getAttribute("href")).toBe("/chat?session=a2");
    expect(screen.getByTestId("agent-chat-a1").textContent).toContain("Preventivo Rossi");
    expect(screen.queryByTestId("agent-chat-p1")).toBeNull();
    expect(screen.getByText("(2)")).toBeTruthy();
  });
});
