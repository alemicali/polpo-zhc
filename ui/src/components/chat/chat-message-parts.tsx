/**
 * The pieces a chat conversation is drawn with, shared by the chat page and every other place
 * that shows a conversation the same way (a task's run as a chat, in Tasks → Execution → Chat):
 * the user's bubble, the assistant's avatar and the assistant's message body (text, reasoning,
 * tool calls grouped as "Used N tools ›", widgets and artifacts in their place in the flow).
 */
import { useMemo, type ComponentProps, type ReactNode } from "react";
import { ChatAttachments } from "@/components/chat-attachments";
import { CollapsibleUserMessage } from "@/components/shared/collapsible-user-message";
import { MessageContent, MessageResponse, UserMessageMarkdown } from "@/components/ai-elements/message";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning";
import { ToolCallGroup, ToolInvocation } from "@/components/ai-elements/tool";
import { ToolBrowserContext } from "@/components/ai-elements/tool-context";
import { browserContexts } from "@/components/ai-elements/tool-kinds";
import { WidgetCard, WidgetPendingCard } from "@/components/widget-card";
import { ArtifactChatCard } from "@/components/artifacts/artifact-chat-card";
import { ArtifactGeneration } from "@/components/artifacts/artifact-generation";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { artifactIdOf } from "@/lib/artifacts-api";
import { ChatApprovalCards } from "@/components/approvals/approval-panels";
import { pendingApprovalIds } from "@/lib/approvals";
import { cn } from "@/lib/utils";
import type { MessageSegment, ToolCallInfo, WidgetRenderData } from "@/hooks/use-polpo";

/** The user's message: the primary-coloured bubble, attachments on top, Markdown text, long text clipped. */
export function ChatUserBubble({
  text,
  attachments,
  className,
  children,
}: {
  text: string;
  attachments?: ComponentProps<typeof ChatAttachments>["attachments"];
  className?: string;
  /** Replaces the text (mentions highlighted) when given. */
  children?: ReactNode;
}) {
  return (
    <div className={cn("rounded-2xl rounded-br-sm bg-primary text-primary-foreground px-4 py-2.5", className)} data-testid="chat-user-bubble">
      <ChatAttachments attachments={attachments} />
      <CollapsibleUserMessage text={text}>
        {children ?? <UserMessageMarkdown text={text} />}
      </CollapsibleUserMessage>
    </div>
  );
}

/** Who answers: the agent's avatar (`name`: its technical name), or Polpo's octopus. */
export function ChatAssistantAvatar({ avatar, name, isAgent, working }: { avatar?: string; name: string; isAgent: boolean; working?: boolean }) {
  if (isAgent || avatar) {
    return (
      <div className="flex h-7 w-7 shrink-0 items-center justify-center mt-0.5">
        <AgentAvatar avatar={avatar} name={name} size="sm" working={working} />
      </div>
    );
  }
  return <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-pill bg-primary/10 mt-0.5 text-sm">🐙</div>;
}

type SegmentGroup =
  | { type: "text"; content: string }
  | { type: "thinking"; content: string; durationMs?: number }
  | { type: "tools"; tools: ToolCallInfo[] }
  | { type: "widget"; widget: WidgetRenderData; key: string }
  | { type: "widget-pending"; tool: ToolCallInfo }
  | { type: "artifact"; artifactId: string; updated: boolean; key: string }
  | { type: "artifact-pending"; tool: ToolCallInfo }
  | { type: "approvals"; ids: string[]; key: string };

/**
 * An assistant message's body, in the order it happened: consecutive tool calls grouped
 * ("Used 4 tools, 1 failed ›"), consecutive reasoning chunks merged, the N-th render_widget call
 * drawn as the N-th widget right where it was called (not at the bottom of the message), an
 * artifact made or changed here as a card that opens it, and the approvals a list showed waiting
 * as compact cards (what is asked, the recommendation, the material) under the tool line.
 */
export function AssistantSegments({
  segments,
  widgets,
  isStreaming,
}: {
  segments: MessageSegment[];
  widgets?: WidgetRenderData[];
  isStreaming: boolean;
}) {
  // the page each browser call happened on and the element its ref named, once per message
  const browserCtx = useMemo(() => {
    const tools = segments.flatMap((s) => (s.type === "tool" ? [s.tool] : []));
    return tools.some((t) => t.name.startsWith("browser_")) ? browserContexts(tools) : null;
  }, [segments]);
  const groups: SegmentGroup[] = [];
  const widgetsArr = widgets ?? [];
  let widgetCounter = 0;
  const pushTool = (tool: ToolCallInfo) => {
    const last = groups[groups.length - 1];
    if (last && last.type === "tools") last.tools.push(tool);
    else groups.push({ type: "tools", tools: [tool] });
  };
  for (const seg of segments) {
    if (seg.type === "text") {
      groups.push({ type: "text", content: seg.content });
    } else if (seg.type === "thinking") {
      const last = groups[groups.length - 1];
      if (last && last.type === "thinking") {
        last.content += seg.content;
        if (seg.durationMs) last.durationMs = (last.durationMs ?? 0) + seg.durationMs;
      } else groups.push({ type: "thinking", content: seg.content, durationMs: seg.durationMs });
    } else if (seg.type === "tool") {
      const isArtifactTool = seg.tool.name === "artifact_create" || seg.tool.name === "artifact_update";
      // published from a file or an upload: the card too, once done (nothing to stream before)
      const fromFile = seg.tool.name === "artifact_from_file" || seg.tool.name === "artifact_upload_finalize";
      const madeArtifact = (isArtifactTool || fromFile) && seg.tool.state === "completed" ? artifactIdOf(seg.tool.result) : undefined;
      if (madeArtifact) {
        const updated = seg.tool.name === "artifact_update" || (fromFile && /^(Updated|Replaced)/.test(seg.tool.result ?? ""));
        groups.push({ type: "artifact", artifactId: madeArtifact, updated, key: seg.tool.id });
      } else if (isArtifactTool && (seg.tool.state === "preparing" || seg.tool.state === "calling")) {
        if (isStreaming) groups.push({ type: "artifact-pending", tool: seg.tool });
        else groups.push({ type: "tools", tools: [{ ...seg.tool, state: "interrupted" }] });
      } else if (seg.tool.name === "render_widget") {
        const w = widgetsArr[widgetCounter];
        if (w) groups.push({ type: "widget", widget: w, key: seg.tool.id });
        // a validation error: the ordinary tool line, with the error visible
        else if (seg.tool.state === "error") pushTool(seg.tool);
        // the html has not arrived yet: a placeholder, so the message does not jump
        else groups.push({ type: "widget-pending", tool: seg.tool });
        widgetCounter += 1;
      } else {
        pushTool(seg.tool);
        const listsApprovals = seg.tool.name === "list_approvals" || seg.tool.name === "polpo_approvals_list";
        const ids = listsApprovals && seg.tool.state === "completed" ? pendingApprovalIds(seg.tool.result) : [];
        if (ids.length) groups.push({ type: "approvals", ids, key: seg.tool.id });
      }
    }
  }

  return (
    <ToolBrowserContext.Provider value={browserCtx}>
      {groups.map((g, gi) => {
        if (g.type === "text") {
          return (
            <MessageContent key={`g-${gi}`}>
              <MessageResponse mode={isStreaming ? "streaming" : "static"}>{g.content}</MessageResponse>
            </MessageContent>
          );
        }
        if (g.type === "thinking") {
          return (
            // one small row (brain icon and seconds); still thinking only while it is the last part
            <Reasoning
              key={`r-${gi}`}
              isStreaming={isStreaming && gi === groups.length - 1}
              duration={g.durationMs ? Math.max(1, Math.round(g.durationMs / 1000)) : undefined}
            >
              <ReasoningTrigger />
              <ReasoningContent>{g.content}</ReasoningContent>
            </Reasoning>
          );
        }
        if (g.type === "widget") return <WidgetCard key={`w-${g.key}`} widget={g.widget} />;
        if (g.type === "artifact") return <ArtifactChatCard key={`a-${g.key}`} artifactId={g.artifactId} updated={g.updated} />;
        if (g.type === "artifact-pending") return <ArtifactGeneration key={`a-${g.tool.id}`} tool={g.tool} />;
        if (g.type === "approvals") return <ChatApprovalCards key={`ap-${g.key}`} ids={g.ids} />;
        if (g.type === "widget-pending") {
          return <WidgetPendingCard key={`wp-${g.tool.id}`} argsBytes={g.tool.argumentsText?.length} />;
        }
        return g.tools.length === 1 ? (
          <ToolInvocation key={g.tools[0].id} tool={g.tools[0]} />
        ) : (
          <ToolCallGroup key={`tg-${gi}`} tools={g.tools} />
        );
      })}
    </ToolBrowserContext.Provider>
  );
}
