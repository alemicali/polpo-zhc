/**
 * The agents' `report_cost` tool: an agent records a cost Polpo cannot see by itself — a paid API
 * call (Google Places, a scraping service), a generated video, an SMS — with its service, amount in
 * USD (or units × unit cost) and whether it is an estimate. Given with `report_cost` in the agent's
 * allowedTools. The record carries the agent, and in a task run its task and mission, so it shows
 * on the Costs page under them and counts in the metered spend and budgets (docs/costs.md).
 *
 * The task runner is a separate process on this machine sharing the instance's .polpo directory:
 * it appends to the same external cost file the server reads (src/costs/external-store.ts).
 */
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { costUsdText } from "@polpo-ai/core";
import { FileExternalCostStore } from "../costs/external-store.js";

export const COST_TOOL_NAMES = ["report_cost"] as const;

/** The agent has the report_cost tool (allowedTools "report_cost"). */
export function agentHasCostTool(agent: { allowedTools?: string[] }): boolean {
  return !!agent.allowedTools?.some((t) => t.toLowerCase() === "report_cost");
}

export function createCostTools(
  polpoDir: string, agent: string, allowedTools: string[] | undefined,
  context: { taskId?: string; missionId?: string } = {},
): AgentTool<any>[] {
  if (!agentHasCostTool({ allowedTools })) return [];
  const store = new FileExternalCostStore(() => polpoDir);
  const tool: AgentTool<any> = {
    name: "report_cost",
    label: "Report a cost",
    description: "Record money you spent outside Polpo's own model calls: a paid API call (e.g. Google Places, a data provider), a generated asset, an SMS… "
      + "Give the service, and the amount in USD or the units and the price per unit; say estimated: true when it is your estimate rather than an invoiced price. "
      + "It is linked to your task and mission and shows on the Costs page. Report once per batch of calls, not per call.",
    parameters: Type.Object({
      source: Type.String({ description: "The service, a short name: google-places, serpapi, twilio, openai-images…" }),
      amount_usd: Type.Optional(Type.Number({ minimum: 0, description: "The cost in USD (or give units and unit_cost_usd)" })),
      units: Type.Optional(Type.Number({ minimum: 0, description: "How many: calls, images, minutes…" })),
      unit: Type.Optional(Type.String({ description: "The unit's name: call, image, minute…" })),
      unit_cost_usd: Type.Optional(Type.Number({ minimum: 0, description: "USD per unit: amount = units × unit_cost_usd" })),
      description: Type.Optional(Type.String({ description: "What it was for, e.g. \"Places details for 40 bakeries in Rome\"" })),
      estimated: Type.Optional(Type.Boolean({ description: "true: the amount is your estimate (list prices × usage), not an invoiced price" })),
      category: Type.Optional(Type.String({ description: "api, media, data, messaging, infra…" })),
    }),
    async execute(_id: string, p: { source: string; amount_usd?: number; units?: number; unit?: string; unit_cost_usd?: number; description?: string; estimated?: boolean; category?: string }) {
      try {
        const r = store.add({
          source: p.source, amountUsd: p.amount_usd, units: p.units, unit: p.unit, unitCostUsd: p.unit_cost_usd, description: p.description,
          estimated: p.estimated, category: p.category, agent, ...(context.taskId ? { taskId: context.taskId } : {}), ...(context.missionId ? { missionId: context.missionId } : {}),
        }, `agent:${agent}`);
        const text = `Recorded ${costUsdText(r.amountUsd)}${r.estimated ? " (estimate)" : ""} for ${r.source}`
          + `${r.units !== undefined ? ` · ${r.units} ${r.unit ?? "units"}` : ""}${r.taskId ? ` · task ${r.taskId}` : ""} (${r.id}).`;
        return { content: [{ type: "text" as const, text }], details: { id: r.id, amountUsd: r.amountUsd } };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }], details: { error: true } };
      }
    },
  };
  return [tool];
}
