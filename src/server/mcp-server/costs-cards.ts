/**
 * The costs card: an MCP App (interactive UI in Claude, ChatGPT…; text elsewhere) shown by
 * polpo_costs_show — a period's spend, its daily trend, the budget, the top agents, missions and
 * sources, subscriptions and compute estimates apart. Its UI calls the same tool to change the period.
 */
import { z } from "zod";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { CostSummary } from "@polpo-ai/core/costs";
import { buildCostsCard, costsCardText, type CostsCard } from "../mcp-costs-card.js";
import { COSTS_CARD_HTML } from "../mcp-widgets.generated.js";
import { cardAppearance } from "./card-appearance.js";
import { READ, dashboardLink, fail, looseObject, qs, unwrap, type AppRegister, type McpDeps } from "./kit.js";

export const COSTS_CARD_URI = "ui://polpo/costs-card.html";
let seq = 0;
const key = () => ({ createdAt: Date.now(), seq: ++seq });

export async function loadCostsCard(deps: McpDeps, args: { range?: string; from?: string; to?: string }): Promise<{ ok: true; card: CostsCard } | { ok: false; error: string }> {
  const r = unwrap(await deps.api("GET", `/api/v1/costs/summary${qs(args)}`));
  if (!r.ok) return { ok: false, error: r.error };
  const card = buildCostsCard(r.data as CostSummary, { key: key(), link: dashboardLink(deps, "/costs") });
  const appearance = await cardAppearance(deps);
  return { ok: true, card: appearance ? { ...card, appearance } : card };
}

const output = z.object({
  kind: z.literal("costs").optional(),
  key: z.object({ createdAt: z.number(), seq: z.number() }).passthrough().optional(),
  generatedAt: z.string().optional(),
  range: z.string().optional(),
  totals: looseObject.optional().describe("metered spend by kind, subscription tokens and list-price estimate, compute estimate"),
  daily: z.array(looseObject).optional().describe("per day: metered USD, compute estimate, subscription estimate"),
  agents: z.array(looseObject).optional(),
  missions: z.array(looseObject).optional(),
  budget: looseObject.optional(),
}).passthrough();

export function registerCostsCards(app: AppRegister, deps: McpDeps): void {
  const card = app.gate("core", READ, ["polpo_costs_show"]);

  registerAppResource(card, "Costs card", COSTS_CARD_URI, {
    description: "Where the money goes: a period's spend with its daily trend, the budget, the top agents and missions, subscriptions and compute estimates apart.",
  }, async () => ({
    contents: [{
      uri: COSTS_CARD_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: COSTS_CARD_HTML,
      _meta: { ui: { prefersBorder: false, csp: { resourceDomains: ["https://assets.claude.ai"] } } },
    }],
  }));

  registerAppTool(card, "polpo_costs_show", {
    title: "Show costs",
    description: "Show where the money goes as a card: a period's metered spend (runs, chats, media, external costs) with its daily trend, the monthly budget, the top agents, missions "
      + "and sources; subscription runs (estimated list price, not billed) and compute estimates apart. Use it when the person asks what Polpo costs or where the money goes.",
    inputSchema: {
      range: z.enum(["today", "7d", "30d", "month", "custom"]).optional().describe("The period (default 30d)"),
      from: z.string().optional().describe("custom: the first day, YYYY-MM-DD"),
      to: z.string().optional().describe("custom: the last day, YYYY-MM-DD"),
    },
    annotations: { title: "Show costs", ...READ },
    outputSchema: output,
    _meta: { ui: { resourceUri: COSTS_CARD_URI } },
  }, async (args) => {
    const r = await loadCostsCard(deps, args);
    return r.ok ? { content: [{ type: "text" as const, text: costsCardText(r.card) }], structuredContent: r.card as unknown as Record<string, unknown> } : fail(r.error);
  });
}
