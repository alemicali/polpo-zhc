import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ApprovalRequest } from "@polpo-ai/react";
import { approvalNotice, approvalOriginLink } from "../src/lib/approvals";
import { connectorSignIn } from "../src/lib/connector-connect";

const approveRequest = vi.fn(async () => ({}));
const rejectRequest = vi.fn(async () => ({}));
const requestApprovalChanges = vi.fn(async () => ({}));
vi.mock("@polpo-ai/react", () => ({
  usePolpo: () => ({ client: { approveRequest, rejectRequest, requestApprovalChanges } }),
  useAgents: () => ({ agents: [{ name: "ada", identity: { displayName: "Ada", title: "Sales" } }] }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

afterEach(() => cleanup());

const request = {
  id: "apr_1", gateId: "autonomy-action", gateName: "ada wants to use gmail_send", status: "pending", kind: "action", requestedAt: new Date().toISOString(),
  origin: { agent: "ada", sessionId: "s1", toolCallId: "tc1", context: "chat" },
  preview: { title: "ada wants to use gmail_send", tool: "gmail_send", args: { to: "a@b.it" }, fields: [{ label: "to", value: "a@b.it" }] },
  decision: { reason: "Agent rule ask-send: ask", source: "agent:ask-send" }, answers: ["once", "always", "edit", "no"], payload: null,
} as unknown as ApprovalRequest;

describe("an action asked in a chat (web)", () => {
  it("the card shows what and why, and answers once, always, with edits or no", async () => {
    const { ChatApprovalCard } = await import("../src/components/approvals/action-approval");
    render(<MemoryRouter><ChatApprovalCard request={request} /></MemoryRouter>);
    const card = screen.getByTestId("chat-approval-card");
    // the agent as people know it, the action in plain words; the technical names only in the details
    expect(card.textContent).toContain("Ada · Sales");
    expect(card.textContent).toContain("Ada wants to send a gmail message to a@b.it");
    expect(card.textContent).not.toContain("ada wants to use gmail_send");
    expect(card.textContent).toContain("a@b.it");
    expect(card.textContent).toContain("Why it asks: Agent rule ask-send: ask");
    fireEvent.click(screen.getByRole("button", { name: /Always/ }));
    await waitFor(() => expect(approveRequest).toHaveBeenCalledWith("apr_1", { resolvedBy: "ui-operator", answer: "always" }));
    fireEvent.click(screen.getByRole("button", { name: /Edit/ }));
    fireEvent.change(screen.getByLabelText("Arguments to run"), { target: { value: "{\"to\":\"c@d.it\"}" } });
    fireEvent.click(screen.getByRole("button", { name: /Run with these/ }));
    await waitFor(() => expect(approveRequest).toHaveBeenCalledWith("apr_1", { resolvedBy: "ui-operator", answer: "edit", editedArgs: { to: "c@d.it" } }));
  });

  it("no, with a note for the agent", async () => {
    const { ChatApprovalCard } = await import("../src/components/approvals/action-approval");
    render(<MemoryRouter><ChatApprovalCard request={request} /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: /^No$/ }));
    fireEvent.change(screen.getByLabelText("Note for the agent"), { target: { value: "not now" } });
    fireEvent.click(screen.getByRole("button", { name: /Don't do it/ }));
    await waitFor(() => expect(rejectRequest).toHaveBeenCalledWith("apr_1", "not now", "ui-operator"));
  });

  it("ask for changes: words, not a plain no; nothing is sent empty", async () => {
    const { ChatApprovalCard } = await import("../src/components/approvals/action-approval");
    render(<MemoryRouter><ChatApprovalCard request={request} /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: /Ask for changes/ }));
    fireEvent.click(screen.getByRole("button", { name: /Send/ }));
    expect(requestApprovalChanges).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("What to change"), { target: { value: " offer 89 " } });
    fireEvent.click(screen.getByRole("button", { name: /Send/ }));
    await waitFor(() => expect(requestApprovalChanges).toHaveBeenCalledWith("apr_1", "offer 89", "ui-operator"));
    expect(approvalNotice("[approval:apr_1] Changes requested on: gmail_send. The person said: \"offer 89\". Nothing ran.")).toEqual({ id: "apr_1", approved: false, revise: true, text: "Changes asked" });
  });

  it("a new version says its number, what was asked and what changed", async () => {
    const { ChatApprovalCard } = await import("../src/components/approvals/action-approval");
    const second = {
      ...request, id: "apr_2",
      preview: { ...request.preview, fields: [{ label: "You asked for", value: "offer 89" }, { label: "to", value: "a@b.it" }],
        revision: { number: 2, previousId: "apr_1", asked: "offer 89", changes: [{ label: "price", before: "109", after: "89" }] } },
    } as unknown as ApprovalRequest;
    render(<MemoryRouter><ChatApprovalCard request={second} /></MemoryRouter>);
    const block = screen.getByTestId("approval-revision");
    expect(block.textContent).toContain("Version 2");
    expect(block.textContent).toContain("You asked: «offer 89»");
    expect(block.querySelector("del")?.textContent).toBe("109");
    expect(block.querySelector("ins")?.textContent).toBe("89");
    // said once, not again among the fields
    expect(screen.getByTestId("action-facts").textContent).not.toContain("offer 89");
  });

  it("the answer given back to the agent reads as a line; origin links to the chat", () => {
    expect(approvalNotice("[approval:apr_1] The person approved with their changes gmail_send. Call gmail_send again now")).toEqual({ id: "apr_1", approved: true, text: "Approved with changes · gmail_send" });
    expect(approvalNotice("[approval:apr_2] Not approved: gmail_send. The person said: \"no\".")).toEqual({ id: "apr_2", approved: false, text: "Not approved · gmail_send" });
    expect(approvalNotice("hello")).toBeUndefined();
    expect(approvalOriginLink(request)).toEqual({ kind: "chat", to: "/chat?session=s1", label: "In the chat with ada" });
  });

  it("an intent: the plan with its steps; the person leaves one out", async () => {
    approveRequest.mockClear();
    const { ChatApprovalCard } = await import("../src/components/approvals/action-approval");
    const intentReq = {
      ...request, id: "apr_9", gateId: "autonomy-intent", kind: "intent", answers: ["once", "edit", "no"],
      preview: { title: "ada proposes: Sell two items", summary: "both listed", fields: [{ label: "Sites", value: "vinted.it, subito.it" }] },
      payload: { kind: "autonomy_intent", intentId: "int_1", steps: [{ id: "int_2", goal: "List the lamp on Vinted" }, { id: "int_3", goal: "List the chair on Subito" }] },
    } as unknown as ApprovalRequest;
    render(<MemoryRouter><ChatApprovalCard request={intentReq} /></MemoryRouter>);
    const card = screen.getByTestId("chat-approval-card");
    expect(card.textContent).toContain("A plan to approve");
    expect(card.textContent).toContain("Ada proposes: Sell two items");
    expect(card.textContent).toContain("vinted.it, subito.it");
    expect(screen.queryByRole("button", { name: /Always/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Choose steps/ }));
    fireEvent.click(screen.getByLabelText("Step 2: List the chair on Subito"));
    fireEvent.click(screen.getByRole("button", { name: /Approve these steps/ }));
    await waitFor(() => expect(approveRequest).toHaveBeenCalledWith("apr_9", { resolvedBy: "ui-operator", answer: "edit", editedArgs: { skip: ["int_3"] } }));
    expect(approvalNotice("[approval:apr_9] Intent approved: \"Sell two items\". Go on with it now.")).toEqual({ id: "apr_9", approved: true, text: "Intent approved" });
  });

  it("a connector sign-in becomes a card", () => {
    expect(connectorSignIn({ name: "connector_connect", arguments: { id: "gmail" }, state: "completed", result: "The person must open this link to authorize it (valid 10 minutes):\nhttps://accounts.example/auth?x=1" }))
      .toEqual({ id: "gmail", url: "https://accounts.example/auth?x=1" });
    expect(connectorSignIn({ name: "mcp__polpo__polpo_connector_connect", arguments: { id: "gh" }, state: "completed", result: "The person opens this link to sign in and allow GitHub:\nhttps://gh.example/o" })?.url).toBe("https://gh.example/o");
    expect(connectorSignIn({ name: "connector_connect", state: "completed", result: "Gmail is connected: 3 tools." })).toBeUndefined();
    expect(connectorSignIn({ name: "web_fetch", state: "completed", result: "authorize https://x.example" })).toBeUndefined();
  });
});
