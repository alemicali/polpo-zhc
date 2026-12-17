/** Autonomy labels and lists shared by Settings → Autonomy and an agent's Autonomy tab (docs/autonomy.md). */
import type { AutonomyContext, AutonomyDecisionKind, AutonomyLevel } from "@polpo-ai/react";

export const LEVELS: AutonomyLevel[] = ["L0", "L1", "L2", "L3", "L4"];
export const CONTEXTS: AutonomyContext[] = ["chat", "task", "endpoint", "channel_peer"];
export const DECISIONS: AutonomyDecisionKind[] = ["auto", "notify", "ask", "deny"];
export const CONTEXT_LABEL: Record<AutonomyContext, string> = { chat: "Chat", task: "Tasks", endpoint: "Endpoints", channel_peer: "Channel peers" };
export const DECISION_LABEL: Record<AutonomyDecisionKind, string> = { auto: "Alone", notify: "Alone + tell", ask: "Ask first", deny: "Never" };

export const selectClass = "h-8 rounded-md border bg-transparent px-2 text-xs";
