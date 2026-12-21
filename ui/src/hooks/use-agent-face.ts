import { useMemo } from "react";
import { useAgents } from "@polpo-ai/react";
import type { ApprovalRequest } from "@polpo-ai/react";
import { actionTitle } from "@polpo-ai/core/autonomy";

/** An agent as people know it: display name, title, avatar, colour (the technical name otherwise). */
export function useAgentFace(name: string | undefined) {
  const { agents } = useAgents();
  return useMemo(() => {
    const byName = new Map(agents.map((a) => [a.name, a]));
    const label = (n: string) => byName.get(n)?.identity?.displayName ?? n;
    const a = name ? byName.get(name) : undefined;
    return {
      label,
      name: name ? label(name) : undefined,
      title: a?.identity?.title,
      avatar: a?.identity?.avatar,
      color: (a?.identity as { color?: string } | undefined)?.color,
    };
  }, [agents, name]);
}

/** The headline of an action: «Atlas wants to message the agent WhatsApp» (a title the caller wrote stays). */
export function useActionHeadline(request: ApprovalRequest): string {
  const face = useAgentFace(request.origin?.agent);
  const p = request.preview;
  // a title that starts with the agent's technical name («casa proposes: …») gets its display name
  const agent = request.origin?.agent;
  const named = (t: string) => (agent && face.name && t.startsWith(`${agent} `) ? `${face.name}${t.slice(agent.length)}` : t);
  if (!p?.tool) return named(p?.title ?? request.gateName);
  const generated = !p.title || / wants to use \S+$/.test(p.title) || (!!request.origin?.agent && p.title.startsWith(`${request.origin.agent} wants to`));
  return generated ? actionTitle(face.name, p.tool, p.args as Record<string, unknown> | undefined, face.label) : named(p.title!);
}

