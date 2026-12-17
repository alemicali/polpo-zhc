/**
 * The connector-connect card: an MCP App (interactive UI in Claude, ChatGPT…; text elsewhere) shown
 * by polpo_connector_connect_show — one connector and how to connect it: connected already, a
 * sign-in button (OAuth, a fresh link each time) or the dashboard page where it is set up. Its UI
 * calls the same tool to check again after the person signed in.
 */
import { z } from "zod";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { connectorConnectCardText, type ConnectorConnectCard } from "../mcp-connector-connect-card.js";
import { CONNECTOR_CONNECT_CARD_HTML } from "../mcp-widgets.generated.js";
import { cardAppearance } from "./card-appearance.js";
import { setupHandoff } from "./setup.js";
import { apiGet, apiSend, enc, fail, type AppRegister, type McpDeps } from "./kit.js";

export const CONNECTOR_CONNECT_CARD_URI = "ui://polpo/connector-connect-card.html";
let seq = 0;

export async function loadConnectorConnectCard(deps: McpDeps, id: string): Promise<{ ok: true; card: ConnectorConnectCard } | { ok: false; error: string }> {
  const r = await apiGet(deps, `/connectors/${enc(id)}`);
  if (!r.ok) return { ok: false, error: r.status === 404 ? `There is no connector "${id}". List them with polpo_connectors_list.` : r.error };
  const c = r.data as { name?: string; auth: { type: string }; scope?: { kind?: string } };
  const setupUrl = setupHandoff(deps, { kind: "connector", item: id }, "connector's credentials").setup_url;
  const base = { kind: "connector-connect" as const, key: { createdAt: Date.now(), seq: ++seq }, generatedAt: new Date().toISOString(), id, name: c.name ?? id };
  let card: ConnectorConnectCard;
  if (c.scope?.kind === "identity") card = { ...base, state: "per_identity", setupUrl };
  else if (c.auth.type !== "oauth") {
    const test = await apiSend(deps, "POST", `/connectors/${enc(id)}/test`);
    const t = test.ok ? (test.data as { ok?: boolean; tools?: unknown[]; error?: string }) : undefined;
    card = t?.ok ? { ...base, state: "connected", ...(Array.isArray(t.tools) ? { toolCount: t.tools.length } : {}) }
      : { ...base, state: "setup", setupUrl, ...(t?.error ? { error: t.error } : !test.ok ? { error: test.error } : {}) };
  } else {
    const start = await apiSend(deps, "POST", `/connectors/${enc(id)}/oauth/start`);
    if (!start.ok) card = { ...base, state: "setup", setupUrl, error: start.error };
    else {
      const d = start.data as { authorizationUrl?: string; authorized?: boolean };
      card = d.authorized || !d.authorizationUrl ? { ...base, state: "connected" } : { ...base, state: "sign_in", authorizationUrl: d.authorizationUrl, setupUrl };
    }
  }
  const appearance = await cardAppearance(deps);
  return { ok: true, card: appearance ? { ...card, appearance } : card };
}

const output = z.object({
  kind: z.literal("connector-connect").optional(),
  key: z.object({ createdAt: z.number(), seq: z.number() }).passthrough().optional(),
  id: z.string().optional(),
  name: z.string().optional(),
  state: z.enum(["connected", "sign_in", "setup", "per_identity", "error"]).optional().describe("connected; sign_in (open authorizationUrl); setup (finish in the dashboard: setupUrl); per_identity (each account signs in)"),
  authorizationUrl: z.string().optional().describe("the sign-in link, valid about 10 minutes"),
  setupUrl: z.string().optional().describe("the dashboard page where it is set up"),
  error: z.string().optional(),
}).passthrough();

export function registerConnectorConnectCards(app: AppRegister, deps: McpDeps): void {
  const card = app.gate("connectors", { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, ["polpo_connector_connect_show"]);

  registerAppResource(card, "Connector connect card", CONNECTOR_CONNECT_CARD_URI, {
    description: "One connector and how to connect it: connected, a sign-in button, or where to set it up.",
  }, async () => ({
    contents: [{
      uri: CONNECTOR_CONNECT_CARD_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: CONNECTOR_CONNECT_CARD_HTML,
      _meta: { ui: { prefersBorder: false, csp: { resourceDomains: ["https://assets.claude.ai"] } } },
    }],
  }));

  registerAppTool(card, "polpo_connector_connect_show", {
    title: "Connect a connector",
    description: "Show a connector as a card the person connects from: a sign-in button for OAuth ones (a fresh link), the dashboard page for those that need a token or an app, "
      + "or that it already works (with its tool count). The card checks again after the person signed in. Use it instead of pasting an authorization link.",
    inputSchema: { id: z.string().min(1).describe("The connector's id (polpo_connectors_list)") },
    annotations: { title: "Connect a connector", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    outputSchema: output,
    _meta: { ui: { resourceUri: CONNECTOR_CONNECT_CARD_URI } },
  }, async ({ id }) => {
    const r = await loadConnectorConnectCard(deps, id);
    return r.ok ? { content: [{ type: "text" as const, text: connectorConnectCardText(r.card) }], structuredContent: r.card as unknown as Record<string, unknown> } : fail(r.error);
  });
}
