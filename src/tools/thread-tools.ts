import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { THREAD_UPDATE_DESCRIPTION, THREAD_UPDATE_PARAMETERS, type ThreadUpdateArgs } from "@polpo-ai/core/thread-state";
import type { TaskThreadAccess } from "../core/thread-bridge.js";

/** thread_update for a task run: the task's thread state, through the server (docs/autonomy.md §8). */
export function createThreadTools(access: TaskThreadAccess | undefined): AgentTool<any>[] {
  if (!access) return [];
  const tool: AgentTool<any> = {
    name: "thread_update",
    label: "Update thread state",
    description: THREAD_UPDATE_DESCRIPTION,
    parameters: Type.Unsafe<ThreadUpdateArgs>(THREAD_UPDATE_PARAMETERS as any),
    async execute(_id: string, params: ThreadUpdateArgs) {
      try {
        const header = await access.update(params ?? {});
        return { content: [{ type: "text" as const, text: `Thread state updated.\n${header}` }], details: {} };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }], details: { error: true } };
      }
    },
  };
  return [tool];
}
