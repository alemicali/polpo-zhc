/**
 * The approval card: an MCP App (interactive UI in Claude, ChatGPT…; text elsewhere) shown by
 * polpo_approval_show — the requests waiting for a person (an agent's actions asked by the autonomy
 * gate, approval gates) or one of them, with the answers once / always / edit / ask for changes / no. Its UI answers
 * through polpo_approval_resolve and calls polpo_approval_show again to refresh.
 */
import { z } from "zod";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { ApprovalRequest } from "@polpo-ai/core";
import { approvalCardText, buildApprovalCard, type ApprovalCard } from "../mcp-approval-card.js";
import { APPROVAL_CARD_HTML } from "../mcp-widgets.generated.js";
import { cardAppearance } from "./card-appearance.js";
import { READ, dashboardLink, enc, fail, looseObject, unwrap, type AppRegister, type McpDeps } from "./kit.js";

export const APPROVAL_CARD_URI = "ui://polpo/approval-card.html";
let seq = 0;

export async function loadApprovalCard(deps: McpDeps, args: { id?: string; session_id?: string; kind?: "gate" | "action" | "intent"; limit?: number }):
  Promise<{ ok: true; card: ApprovalCard } | { ok: false; error: string }> {
  let requests: ApprovalRequest[];
  if (args.id) {
    const r = unwrap(await deps.api("GET", `/api/v1/approvals/${enc(args.id)}`));
    if (!r.ok) return { ok: false, error: r.status === 404 ? `There is no approval request "${args.id}" (polpo_approvals_list).` : r.error };
    requests = [r.data as ApprovalRequest];
  } else {
    const q = new URLSearchParams({ status: "pending", ...(args.session_id ? { sessionId: args.session_id } : {}), ...(args.kind ? { kind: args.kind } : {}) });
    const r = unwrap(await deps.api("GET", `/api/v1/approvals?${q.toString()}`));
    if (!r.ok) return { ok: false, error: r.error };
    requests = (Array.isArray(r.data) ? r.data : ((r.data as { items?: ApprovalRequest[] })?.items ?? [])) as ApprovalRequest[];
    requests.sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt));
  }
  const card = buildApprovalCard({
    requests, single: !!args.id, key: { createdAt: Date.now(), seq: ++seq }, limit: args.limit ?? 10,
    link: dashboardLink(deps, args.id ? `/approvals?request=${enc(args.id)}` : "/approvals"),
    linkFor: (path) => dashboardLink(deps, path),
  });
  const appearance = await cardAppearance(deps);
  return { ok: true, card: appearance ? { ...card, appearance } : card };
}

const output = z.object({
  kind: z.literal("approvals").optional(),
  key: z.object({ createdAt: z.number(), seq: z.number() }).passthrough().optional(),
  single: z.boolean().optional(),
  items: z.array(looseObject).optional().describe("the requests: kind (action, gate, intent), title, agent, tool, why it asks, the preview fields, where it was asked, the answers"),
  total: z.number().optional(),
  link: z.string().optional().describe("the dashboard's Approvals page"),
}).passthrough();

export function registerApprovalCards(app: AppRegister, deps: McpDeps): void {
  const card = app.gate("core", READ, ["polpo_approval_show"]);

  registerAppResource(card, "Approval card", APPROVAL_CARD_URI, {
    description: "Requests waiting for a person: an agent's actions and approval gates, with their answers.",
  }, async () => ({
    contents: [{
      uri: APPROVAL_CARD_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: APPROVAL_CARD_HTML,
      _meta: { ui: { prefersBorder: false, csp: { resourceDomains: ["https://assets.claude.ai"] } } },
    }],
  }));

  registerAppTool(card, "polpo_approval_show", {
    title: "Show approvals",
    description: "Show what waits for a person's decision as a card: an agent's actions (what it wants to do, why it asks, the chat or task it came from) and approval gates, "
      + "with the answers (approve once, always for this tool, edit the arguments, ask for changes, no). A new version of an earlier request says what the person asked and what changed. The person answers on the card; without a card, answer with polpo_approval_resolve "
      + "only when the person has said so. Without id, the pending requests (newest first).",
    inputSchema: {
      id: z.string().optional().describe("One request (from polpo_approvals_list); without it, the pending ones"),
      session_id: z.string().optional().describe("Only the requests asked in this chat"),
      kind: z.enum(["gate", "action", "intent"]).optional().describe("Only this kind: action (an agent's action), gate (an approval gate), intent (a plan of actions)"),
      limit: z.number().int().min(1).max(30).optional().describe("How many requests are shown (default 10)"),
    },
    annotations: { title: "Show approvals", ...READ },
    outputSchema: output,
    _meta: { ui: { resourceUri: APPROVAL_CARD_URI } },
  }, async (args) => {
    const r = await loadApprovalCard(deps, args);
    return r.ok ? { content: [{ type: "text" as const, text: approvalCardText(r.card) }], structuredContent: r.card as unknown as Record<string, unknown> } : fail(r.error);
  });
}
