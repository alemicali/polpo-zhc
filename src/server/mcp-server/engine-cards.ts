/**
 * The engines card: an MCP App (interactive UI in Claude, ChatGPT…; text elsewhere) shown by
 * polpo_engines_show — the engine profiles (who uses each, healthy or unhealthy, disabled) and the model
 * gateways (the key's vault status, the monthly budget). Its UI calls the same tool to refresh.
 */
import { z } from "zod";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { buildEngineCard, engineCardText, type EngineCard, type EngineCardInput } from "../mcp-engine-card.js";
import { ENGINE_CARD_HTML } from "../mcp-widgets.generated.js";
import { cardAppearance } from "./card-appearance.js";
import { READ, dashboardLink, fail, looseObject, unwrap, type AppRegister, type McpDeps } from "./kit.js";

export const ENGINE_CARD_URI = "ui://polpo/engine-card.html";
let seq = 0;

export async function loadEngineCard(deps: McpDeps, args: { all?: boolean }): Promise<{ ok: true; card: EngineCard } | { ok: false; error: string }> {
  const r = unwrap(await deps.api("GET", "/api/v1/engines"));
  if (!r.ok) return { ok: false, error: r.error };
  const card = buildEngineCard({ ...(r.data as EngineCardInput), key: { createdAt: Date.now(), seq: ++seq }, link: dashboardLink(deps, "/config?section=engines"), derived: !!args.all });
  const appearance = await cardAppearance(deps);
  return { ok: true, card: appearance ? { ...card, appearance } : card };
}

const output = z.object({
  kind: z.literal("engines").optional(),
  key: z.object({ createdAt: z.number(), seq: z.number() }).passthrough().optional(),
  generatedAt: z.string().optional(),
  profiles: z.array(looseObject).optional().describe("the engine profiles: harness, gateway, model, effort, who uses it, problem"),
  gateways: z.array(looseObject).optional().describe("the gateways: kind, the key's vault status, this month's budget"),
  defaultProfile: z.string().optional(),
  warnings: z.array(z.string()).optional(),
  link: z.string().optional().describe("the dashboard page"),
}).passthrough();

export function registerEngineCards(app: AppRegister, deps: McpDeps): void {
  const card = app.gate("settings", READ, ["polpo_engines_show"]);

  registerAppResource(card, "Engines card", ENGINE_CARD_URI, {
    description: "The engine profiles (who uses each, healthy or unhealthy, disabled) and the model gateways (key status, monthly budget).",
  }, async () => ({
    contents: [{
      uri: ENGINE_CARD_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: ENGINE_CARD_HTML,
      _meta: { ui: { prefersBorder: false, csp: { resourceDomains: ["https://assets.claude.ai"] } } },
    }],
  }));

  registerAppTool(card, "polpo_engines_show", {
    title: "Show engine profiles and gateways",
    description: "Show the engine profiles and model gateways as a card: each profile with its harness, gateway, model and effort, the agents, missions and tasks using it, "
      + "healthy or unhealthy (the reason) and whether it is disabled (its paused tasks); each gateway with its kind, the key's vault status (never the key) and this month's budget. Use it when the person asks which engines or "
      + "profiles there are, what an agent can run on, or how a gateway's budget is going. all: also the derived profiles and gateways nobody uses.",
    inputSchema: { all: z.boolean().optional().describe("Also the derived profiles and gateways that nothing uses") },
    annotations: { title: "Show engine profiles and gateways", ...READ },
    outputSchema: output,
    _meta: { ui: { resourceUri: ENGINE_CARD_URI } },
  }, async (args) => {
    const r = await loadEngineCard(deps, args);
    return r.ok ? { content: [{ type: "text" as const, text: engineCardText(r.card) }], structuredContent: r.card as unknown as Record<string, unknown> } : fail(r.error);
  });
}
