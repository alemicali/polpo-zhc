/**
 * The endpoint card: an MCP App (interactive UI in Claude, ChatGPT…; text elsewhere) shown by
 * polpo_endpoint_show — the agent endpoints (agent, mode, URL, stats) or one endpoint with its URL
 * to copy, its keys and their status, its stats and its last runs. Its UI calls the same tool to
 * refresh and to switch view.
 */
import { z } from "zod";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { buildEndpointDetailCard, buildEndpointListCard, endpointCardText, type EndpointCard } from "../mcp-endpoint-card.js";
import { ENDPOINT_CARD_HTML } from "../mcp-widgets.generated.js";
import type { AgentEndpointView, EndpointRunSummary } from "../../endpoints/types.js";
import { cardAppearance } from "./card-appearance.js";
import { READ, dashboardLink, enc, fail, looseObject, unwrap, type AppRegister, type McpDeps } from "./kit.js";

export const ENDPOINT_CARD_URI = "ui://polpo/endpoint-card.html";
let seq = 0;
const key = () => ({ createdAt: Date.now(), seq: ++seq });

type Loaded = { ok: true; card: EndpointCard } | { ok: false; error: string };

export async function loadEndpointCard(deps: McpDeps, args: { id?: string; limit?: number }): Promise<Loaded> {
  let card: EndpointCard;
  if (args.id) {
    const e = unwrap(await deps.api("GET", `/api/v1/endpoints/${enc(args.id)}`));
    if (!e.ok) return { ok: false, error: e.status === 404 ? `There is no endpoint "${args.id}" (polpo_endpoints_list).` : e.error };
    const r = unwrap(await deps.api("GET", `/api/v1/endpoints/${enc(args.id)}/runs?limit=${args.limit ?? 10}`));
    const runs = r.ok ? (r.data as { runs: EndpointRunSummary[] }).runs : [];
    card = buildEndpointDetailCard({ endpoint: e.data as AgentEndpointView, runs, key: key(), link: dashboardLink(deps, `/endpoints?endpoint=${enc(args.id)}`) });
  } else {
    const r = unwrap(await deps.api("GET", "/api/v1/endpoints"));
    if (!r.ok) return { ok: false, error: r.error };
    card = buildEndpointListCard({ endpoints: r.data as AgentEndpointView[], key: key(), link: dashboardLink(deps, "/endpoints") });
  }
  const appearance = await cardAppearance(deps);
  return { ok: true, card: appearance ? { ...card, appearance } : card };
}

const output = z.object({
  kind: z.enum(["endpoints", "endpoint"]).optional(),
  key: z.object({ createdAt: z.number(), seq: z.number() }).passthrough().optional(),
  generatedAt: z.string().optional(),
  endpoints: z.array(looseObject).optional().describe("endpoints view: each with its agent, mode, URL (POST …/runs), active keys and stats"),
  endpoint: looseObject.optional().describe("endpoint view: agent, mode, URL, capabilities, keys (hint and status, never a secret), stats"),
  runs: z.array(looseObject).optional().describe("endpoint view: the last runs (status, user, cost, the reply's first words, error)"),
}).passthrough();

export function registerEndpointCards(app: AppRegister, deps: McpDeps): void {
  const card = app.gate("automation", READ, ["polpo_endpoint_show"]);

  registerAppResource(card, "Endpoint card", ENDPOINT_CARD_URI, {
    description: "The agent endpoints (public APIs of agents) or one endpoint with its URL, keys, stats and last runs.",
  }, async () => ({
    contents: [{
      uri: ENDPOINT_CARD_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: ENDPOINT_CARD_HTML,
      _meta: { ui: { prefersBorder: false, csp: { resourceDomains: ["https://assets.claude.ai"] } } },
    }],
  }));

  registerAppTool(card, "polpo_endpoint_show", {
    title: "Show agent endpoints",
    description: "Show agent endpoints as a card: every endpoint with its agent, mode (turn / task), public URL and stats; with id, that endpoint with its URL to copy "
      + "(apps call POST {url}/runs), its keys (name, hint, active or revoked, budgets, last use — never a secret), its stats (runs, active, users, spend today and this month) "
      + "and its last runs. Use it when the person asks how an agent's API is doing, who calls it, or what it costs.",
    inputSchema: {
      id: z.string().optional().describe("An endpoint id (polpo_endpoints_list): that endpoint"),
      limit: z.number().int().min(1).max(50).optional().describe("Runs shown (default 10)"),
    },
    annotations: { title: "Show agent endpoints", ...READ },
    outputSchema: output,
    _meta: { ui: { resourceUri: ENDPOINT_CARD_URI } },
  }, async (args) => {
    const r = await loadEndpointCard(deps, args);
    return r.ok ? { content: [{ type: "text" as const, text: endpointCardText(r.card) }], structuredContent: r.card as unknown as Record<string, unknown> } : fail(r.error);
  });
}
