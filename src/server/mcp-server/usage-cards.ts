/**
 * The subscription usage card: an MCP App (interactive UI in Claude, ChatGPT…; text elsewhere) shown
 * by polpo_usage_show — each plan account with its windows as bars, reset times, rules and the
 * agents on it. Its UI calls the same tool to refresh (refresh: true reads the accounts again).
 */
import { z } from "zod";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { buildUsageCard, usageCardText, type UsageCard, type UsageCardInput } from "../mcp-usage-card.js";
import { USAGE_CARD_HTML } from "../mcp-widgets.generated.js";
import { cardAppearance } from "./card-appearance.js";
import { READ, dashboardLink, fail, looseObject, unwrap, type AppRegister, type McpDeps } from "./kit.js";

export const USAGE_CARD_URI = "ui://polpo/usage-card.html";
let seq = 0;

export async function loadUsageCard(deps: McpDeps, args: { account?: string; refresh?: boolean }): Promise<{ ok: true; card: UsageCard } | { ok: false; error: string }> {
  if (args.refresh) {
    const list = unwrap(await deps.api("GET", "/api/v1/subscription-usage"));
    if (list.ok) {
      const keys = (list.data as UsageCardInput).accounts.map((a) => a.account).filter((k) => !args.account || k === args.account);
      // a computer that is not running is not woken up: its error stays on the account
      await Promise.all(keys.map((k) => deps.api("POST", `/api/v1/subscription-usage/${encodeURIComponent(k)}/refresh`).catch(() => undefined)));
    }
  }
  const r = unwrap(await deps.api("GET", "/api/v1/subscription-usage"));
  if (!r.ok) return { ok: false, error: r.error };
  const card = buildUsageCard({ ...(r.data as UsageCardInput), key: { createdAt: Date.now(), seq: ++seq }, link: dashboardLink(deps, "/config?section=engines"), ...(args.account ? { only: args.account } : {}) });
  const appearance = await cardAppearance(deps);
  return { ok: true, card: appearance ? { ...card, appearance } : card };
}

const output = z.object({
  kind: z.literal("usage").optional(),
  key: z.object({ createdAt: z.number(), seq: z.number() }).passthrough().optional(),
  generatedAt: z.string().optional(),
  accounts: z.array(looseObject).optional().describe("the plan accounts: windows (used %, reset), plan, read time, rules, agents"),
  link: z.string().optional().describe("the dashboard page"),
}).passthrough();

export function registerUsageCards(app: AppRegister, deps: McpDeps): void {
  const card = app.gate("settings", READ, ["polpo_usage_show"]);

  registerAppResource(card, "Subscription usage card", USAGE_CARD_URI, {
    description: "Each subscription account (Claude Code CLI accounts, ChatGPT plans) with its usage windows, reset times and rules.",
  }, async () => ({
    contents: [{
      uri: USAGE_CARD_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: USAGE_CARD_HTML,
      _meta: { ui: { prefersBorder: false, csp: { resourceDomains: ["https://assets.claude.ai"] } } },
    }],
  }));

  registerAppTool(card, "polpo_usage_show", {
    title: "Show subscription usage",
    description: "Show how much of each subscription plan is used, as a card: the Claude Code CLI accounts and the ChatGPT plans Codex runs on, each window "
      + "(5 hours, week, week per model) as a bar with when it resets, when it was read, the plan, the rules and the agents on it. Use it when the person asks "
      + "how much of the Claude / ChatGPT plans is left or when they reset. refresh: read the accounts again first (no tokens); account: only that one.",
    inputSchema: {
      account: z.string().optional().describe("Only this account: \"cli:<CLI account id>\" or \"gateway:<ChatGPT gateway id>\""),
      refresh: z.boolean().optional().describe("Read the accounts again before showing them (computers that are not running are not woken up)"),
    },
    annotations: { title: "Show subscription usage", ...READ },
    outputSchema: output,
    _meta: { ui: { resourceUri: USAGE_CARD_URI } },
  }, async (args) => {
    const r = await loadUsageCard(deps, args);
    return r.ok ? { content: [{ type: "text" as const, text: usageCardText(r.card) }], structuredContent: r.card as unknown as Record<string, unknown> } : fail(r.error);
  });
}
