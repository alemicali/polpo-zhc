/**
 * The vault card: an MCP App (interactive UI in Claude, ChatGPT…; text elsewhere) shown by
 * polpo_vault_show — an agent's addresses, payment cards (masked) and other credentials (field names
 * only) with the latest card payments; or one entry. Its UI calls the same tool to refresh and to
 * open an entry. Never a secret value: card numbers and CVVs are not returned by the API, and the
 * builder copies only whitelisted fields anyway.
 */
import { z } from "zod";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { buildVaultCard, vaultCardText, type CardSpendShape, type VaultCard, type VaultEntryShape } from "../mcp-vault-card.js";
import { VAULT_CARD_HTML } from "../mcp-widgets.generated.js";
import { cardAppearance } from "./card-appearance.js";
import { READ, dashboardLink, enc, fail, looseObject, unwrap, type AppRegister, type McpDeps } from "./kit.js";

export const VAULT_CARD_URI = "ui://polpo/vault-card.html";
let seq = 0;

type Loaded = { ok: true; card: VaultCard } | { ok: false; error: string };

export async function loadVaultCard(deps: McpDeps, args: { agent: string; service?: string }): Promise<Loaded> {
  const { agent, service } = args;
  const r = unwrap(await deps.api("GET", `/api/v1/vault/entries/${enc(agent)}`));
  if (!r.ok) {
    return { ok: false, error: r.status === 503 ? "The vault is not available on this instance." : r.status === 404 ? `There is no agent "${agent}" (polpo_agents_list).` : r.error };
  }
  const entries = (Array.isArray(r.data) ? r.data : []) as VaultEntryShape[];
  const entry = service ? entries.find((e) => e.service === service) : undefined;
  if (service && !entry) return { ok: false, error: `${agent} has no vault entry "${service}" (polpo_vault_list).` };
  // the payments: by the agent; for a card, that card's (its owner's, when shared)
  let payments: CardSpendShape[] = [];
  if (!service || entry?.type === "card") {
    const q = new URLSearchParams(entry ? { owner: entry.sharedFrom ?? agent, service: entry.service, limit: "10" } : { agent, limit: "10" });
    const s = unwrap(await deps.api("GET", `/api/v1/vault/cards/spending?${q.toString()}`));
    if (s.ok && Array.isArray(s.data)) payments = s.data as CardSpendShape[];
  }
  const card = buildVaultCard({ agent, service, entries, payments, key: { createdAt: Date.now(), seq: ++seq }, link: dashboardLink(deps, `/agents/${enc(agent)}?tab=credentials`) });
  const appearance = await cardAppearance(deps);
  return { ok: true, card: appearance ? { ...card, appearance } : card };
}

const output = z.object({
  kind: z.literal("vault").optional(),
  key: z.object({ createdAt: z.number(), seq: z.number() }).passthrough().optional(),
  generatedAt: z.string().optional(),
  agent: z.string().optional(),
  service: z.string().optional(),
  addresses: z.array(looseObject).optional().describe("addresses: the formatted line and the invoicing fields (P.IVA, CF, PEC, SDI)"),
  cards: z.array(looseObject).optional().describe("payment cards, masked: brand, last 4 digits, expiry, cardholder, approval rule, billing address; never the number or CVV"),
  others: z.array(looseObject).optional().describe("other credentials: type and the names of their fields, never values"),
  payments: z.array(looseObject).optional().describe("the latest card payments: when, agent, site, amount, outcome, approved automatically or by a person"),
  link: z.string().optional().describe("the agent's credentials in the dashboard"),
}).passthrough();

export function registerVaultCards(app: AppRegister, deps: McpDeps): void {
  const card = app.gate("vault", READ, ["polpo_vault_show"]);

  registerAppResource(card, "Vault card", VAULT_CARD_URI, {
    description: "An agent's addresses, payment cards (masked) and other credentials (field names only), with the latest card payments.",
  }, async () => ({
    contents: [{
      uri: VAULT_CARD_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: VAULT_CARD_HTML,
      _meta: { ui: { prefersBorder: false, csp: { resourceDomains: ["https://assets.claude.ai"] } } },
    }],
  }));

  registerAppTool(card, "polpo_vault_show", {
    title: "Show an agent's vault",
    description: "Show an agent's vault as a card: its addresses (with P.IVA, codice fiscale, PEC, SDI), payment cards (brand and last 4 digits, expiry, cardholder, "
      + "approval rule, billing address: never the number or CVV), other credentials (type and field names, never values) and the latest card payments. "
      + "With service, that entry (for a card, its payments). Secrets are added or changed only in the dashboard (the card links there).",
    inputSchema: {
      agent: z.string().min(1).describe("The agent whose vault is shown"),
      service: z.string().optional().describe("One entry (polpo_vault_list)"),
    },
    annotations: { title: "Show an agent's vault", ...READ },
    outputSchema: output,
    _meta: { ui: { resourceUri: VAULT_CARD_URI } },
  }, async (args) => {
    const r = await loadVaultCard(deps, args);
    return r.ok ? { content: [{ type: "text" as const, text: vaultCardText(r.card) }], structuredContent: r.card as unknown as Record<string, unknown> } : fail(r.error);
  });
}
