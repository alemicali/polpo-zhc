/**
 * A task that works for one user of an app (an agent endpoint's task mode), not for the owner.
 *
 * Everything the agent has as the owner's worker stays out of reach of that user:
 * - memory: only the user's own scope (in the prompt; durable facts of a compaction go there too),
 *   never the shared or the agent's memory;
 * - vault: none (no entries, no env, no vault tools);
 * - tools: only the listed ones (USER_TASK_TOOLS plus named connector tools), whatever the agent has;
 * - engine: Polpo's own (a harness or CLI engine brings its own credentials and host access);
 * - machine: a fresh Daytona/E2B machine made for the run, with the instance's base image, no tailnet
 *   egress, no volumes, no computer of the agent's, no skill or playbook files copied in;
 *   nothing on this server (no fallback when the provider is missing: the run fails);
 * - no mission, dependency or approval context.
 */
import type { EffectiveSandbox } from "./sandbox.js";
import { isEphemeralRemoteSandbox } from "./sandbox.js";

export interface TaskUserContext {
  /** Memory scope of the user (endpoint:<id>:<user hash>). */
  memoryScope: string;
  /** The tools the run may use: names from USER_TASK_TOOLS and connector tools (mcp__<connector>__<tool>). */
  tools: string[];
  /** The endpoint it runs for (shown on the task). */
  endpointId?: string;
}

/** Tools a user's task run may get: work inside its own disposable machine, the public internet, its outcomes. */
export const USER_TASK_TOOLS: readonly string[] = [
  "read", "write", "edit", "bash", "glob", "grep", "ls",
  "http_fetch", "search_web", "search_find_similar",
];

/** Always present in a user's task run (results and files go back to the user through them). */
export const USER_TASK_ALWAYS: readonly string[] = ["register_outcome", "task_result"];

const CONNECTOR_TOOL = /^mcp__[A-Za-z0-9][A-Za-z0-9-]*(?:_[A-Za-z0-9-]+)*__(?:\*|[A-Za-z0-9][A-Za-z0-9_.-]*)$/;

/** Whether a tool name may be listed for a user's task run. */
export function isUserTaskTool(name: string): boolean {
  return USER_TASK_TOOLS.includes(name) || CONNECTOR_TOOL.test(name);
}

/** Whether the run may use this tool (built: a concrete tool name). */
export function userTaskAllows(ctx: TaskUserContext, name: string): boolean {
  if (USER_TASK_ALWAYS.includes(name)) return true;
  for (const t of ctx.tools) {
    if (t === name) return isUserTaskTool(t);
    if (t.endsWith("__*") && CONNECTOR_TOOL.test(t) && name.startsWith(t.slice(0, -1))) return true;
  }
  return false;
}

/** A well-formed user context (the server sets it; anything else is refused). */
export function userContextProblem(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return "userContext must be an object";
  const v = value as Record<string, unknown>;
  if (typeof v.memoryScope !== "string" || !/^endpoint:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(v.memoryScope)) return "userContext.memoryScope must be an endpoint user scope";
  if (!Array.isArray(v.tools) || v.tools.some((t) => typeof t !== "string" || !isUserTaskTool(t))) return "userContext.tools: only user-safe tools";
  return undefined;
}

/**
 * The machine a user's task run gets, from the sandbox resolved for it: a fresh ephemeral remote
 * machine with nothing of the agent's (no egress, no volumes), or a reason it cannot run.
 */
export function userContextSandbox(sandbox: EffectiveSandbox): { sandbox: EffectiveSandbox } | { problem: string } {
  if (sandbox.fallback) return { problem: `the ${sandbox.fallback.from} provider is not available on this instance (a user's task never runs on this server)` };
  if (!isEphemeralRemoteSandbox(sandbox)) return { problem: "a user's task runs only on a fresh Daytona or E2B machine (configure one in Settings → Sandbox)" };
  const { egress: _e, egressScope: _s, volumes: _v, computer: _c, ...rest } = sandbox;
  return { sandbox: { ...rest, isolation: "fresh" as any } };
}
