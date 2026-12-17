/**
 * The agent's intent tools (docs/autonomy.md §5): intent_propose, intent_update, intent_list. The
 * work is done by the autonomy service — directly in the server process (chats), over the
 * notification socket from a task run — through `run`.
 */
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  INTENT_LIST_DESCRIPTION, INTENT_LIST_PARAMETERS, INTENT_PROPOSE_DESCRIPTION, INTENT_PROPOSE_PARAMETERS,
  INTENT_UPDATE_DESCRIPTION, INTENT_UPDATE_PARAMETERS,
} from "@polpo-ai/core/intents";

export const INTENT_TOOL_NAMES = ["intent_propose", "intent_update", "intent_list"] as const;
export type IntentToolName = typeof INTENT_TOOL_NAMES[number];
export type IntentToolRunner = (name: IntentToolName, args: Record<string, unknown>, toolCallId: string) => Promise<string>;

const SPECS: Array<{ name: IntentToolName; label: string; description: string; parameters: unknown }> = [
  { name: "intent_propose", label: "Propose an intent", description: INTENT_PROPOSE_DESCRIPTION, parameters: INTENT_PROPOSE_PARAMETERS },
  { name: "intent_update", label: "Update an intent", description: INTENT_UPDATE_DESCRIPTION, parameters: INTENT_UPDATE_PARAMETERS },
  { name: "intent_list", label: "List intents", description: INTENT_LIST_DESCRIPTION, parameters: INTENT_LIST_PARAMETERS },
];

export function createIntentTools(run: IntentToolRunner | undefined): AgentTool<any>[] {
  if (!run) return [];
  return SPECS.map((spec) => ({
    name: spec.name,
    label: spec.label,
    description: spec.description,
    parameters: Type.Unsafe<Record<string, unknown>>(spec.parameters as any),
    async execute(id: string, params: Record<string, unknown>) {
      try {
        const text = await run(spec.name, params ?? {}, id);
        return { content: [{ type: "text" as const, text }], details: text.startsWith("Error:") ? { error: true } : {} };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }], details: { error: true } };
      }
    },
  }));
}
