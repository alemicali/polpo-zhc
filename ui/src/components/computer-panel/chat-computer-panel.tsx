/**
 * The computer and browser side panel in the chat (Polpo's and an agent's): the conversation's
 * browser and computer calls (live while it streams, from the saved messages after), and the
 * computer it uses — the one its computer calls named last, else the agent's default computer.
 *
 * The toggle can sit in a header outside the chat column (page header, chat-first panel header,
 * compact toolbar): ChatComputerPanelToggle reads what this panel publishes.
 */
import { useEffect, useMemo, useRef } from "react";
import { useAgents } from "@polpo-ai/react";
import { useChatState } from "@/hooks/chat-context";
import { activityFromChatMessages, lastNamedComputer } from "@/lib/computer-activity";
import {
  forgetEphemeralScopes,
  panelScopeState,
  publishChatPanelStatus,
  setPanelOpen,
  useComputerPanel,
} from "@/lib/computer-panel-store";
import { ComputerSidePanel } from "./computer-side-panel";

export function ChatComputerPanel({ compact }: { compact?: boolean }) {
  const { messages, messagesLoading, sessionId, sessions, selectedAgent } = useChatState();
  const { agents } = useAgents();
  const agentName = selectedAgent ?? sessions.find((s) => s.id === sessionId)?.agent ?? null;
  const agent = agentName ? agents?.find((a) => a.name === agentName) : undefined;

  const items = useMemo(() => activityFromChatMessages(messages), [messages]);
  const live = items.some((i) => i.state === "running");
  const computerId = lastNamedComputer(items) ?? agent?.defaultComputer;

  const scope = sessionId ? `chat:${sessionId}` : "chat:new";
  const { open, setOpen } = useComputerPanel(scope, { count: items.length, live }, !messagesLoading);

  // a new conversation got its session: the panel stays as it was, the next new one starts afresh
  const previousScope = useRef(scope);
  useEffect(() => {
    const before = previousScope.current;
    previousScope.current = scope;
    if (before !== "chat:new" || scope === "chat:new") return;
    const was = panelScopeState(before);
    if (was && panelScopeState(scope) === undefined) setPanelOpen(scope, was === "open");
    forgetEphemeralScopes();
  }, [scope]);

  useEffect(() => {
    publishChatPanelStatus({ scope, open, count: items.length, live });
  }, [scope, open, items.length, live]);
  useEffect(() => () => publishChatPanelStatus(null), []);

  return (
    <ComputerSidePanel
      open={open}
      onOpenChange={setOpen}
      overlay={compact}
      items={items}
      computerId={computerId}
      live={live}
    />
  );
}
