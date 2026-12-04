/**
 * Subscription usage through MCP (/api/v1/subscription-usage):
 *
 * - polpo_usage_list (read): every plan account (Claude Code CLI accounts "cli:<id>", ChatGPT plans
 *   used by Codex "gateway:<id>"), its windows (used %, reset), its rules, the agents on it.
 * - polpo_usage_refresh (read): read an account now with the official program (no tokens).
 * - polpo_usage_rules_set (settings, admin): an account's rules { threshold, window, action, … }.
 * - polpo_task_auto_resume (tasks): set or clear a paused task's automatic resume.
 * - polpo_usage_show (card): usage-cards.ts.
 */
import { z } from "zod";
import { READ, UPDATE, apiError, apiGet, apiSend, enc, fail, looseObject, ok, type McpDeps, type Register } from "./kit.js";
import { usageAccountLine, usageRuleText, buildUsageCard, type UsageCardInput } from "../mcp-usage-card.js";

const ruleSchema = z.object({
  threshold: z.number().min(1).max(100).describe("Used percent (1–100) at which the rule applies"),
  window: z.string().optional().describe("\"any\" (default), \"five_hour\", \"week\" or \"week:<model>\" (e.g. week:fable)"),
  action: z.enum(["notify", "continue", "pause-new", "switch-profile", "pause-running"]).describe("notify: only a notification; continue: nothing; pause-new: new tasks on the account are paused; switch-profile: new tasks run on profile_id; pause-running: its tasks are paused, the running ones too"),
  profileId: z.string().optional().describe("switch-profile: the engine profile new tasks run on instead"),
  autoResume: z.boolean().optional().describe("Pause actions: the paused tasks resume by themselves at the window's reset, after the usage is read again"),
});

const lines = (input: UsageCardInput, only?: string) => buildUsageCard({ ...input, key: { createdAt: 0, seq: 0 }, ...(only ? { only } : {}) }).accounts;

export function registerUsageTools(tool: Register, deps: McpDeps): void {
  tool("settings", "polpo_usage_list", {
    title: "List subscription usage",
    description: "How much of each subscription plan is used: the Claude Code CLI accounts (Claude Max / Pro) and the ChatGPT plans Codex runs on. Per account: "
      + "its windows (5 hours, week, week per model) with the used percent and when each resets, when it was read (or reported by a run), its plan, its rules "
      + "(threshold → notify / continue / pause new tasks / switch profile / pause running tasks; without rules: notify at 85% and 100%) and the agents and "
      + "profiles on it. account: only that one (\"cli:<id>\" or \"gateway:<id>\").",
    inputSchema: { account: z.string().optional().describe("Only this account: \"cli:<CLI account id>\" or \"gateway:<ChatGPT gateway id>\"") },
    outputSchema: { accounts: z.array(looseObject) },
    annotations: { title: "List subscription usage", ...READ },
  }, async ({ account }) => {
    const r = await apiGet(deps, "/subscription-usage");
    if (!r.ok) return apiError(r, "Listing the subscription usage");
    const data = r.data as UsageCardInput;
    const accounts = lines(data, account);
    if (account && !accounts.length) return fail(`There is no subscription account "${account}" (polpo_usage_list shows them).`);
    return ok(accounts.length ? [`${accounts.length} subscription accounts:`, ...accounts.map(usageAccountLine)].join("\n") : "No subscription accounts (CLI accounts or ChatGPT plans) on this instance.", { accounts: data.accounts.filter((a) => accounts.some((x) => x.account === a.account)) as unknown as Record<string, unknown>[] });
  });

  tool("settings", "polpo_usage_refresh", {
    title: "Read a subscription's usage now",
    description: "Read an account's usage now with the official program, where its sign-in lives: Claude Code's /usage (a local command: no tokens) or Codex's "
      + "rate limits (no model call). A computer that is not running is not woken up: the last usage known is kept and the error says so.",
    inputSchema: { account: z.string().min(1).describe("\"cli:<CLI account id>\" or \"gateway:<ChatGPT gateway id>\"") },
    outputSchema: { account: looseObject },
    annotations: { title: "Read a subscription's usage now", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ account }) => {
    const r = await apiSend(deps, "POST", `/subscription-usage/${enc(account)}/refresh`);
    if (!r.ok) return apiError(r, `Reading ${account}`);
    const [line] = lines({ accounts: [r.data as UsageCardInput["accounts"][number]] });
    return ok(line ? usageAccountLine(line) : `Read ${account}.`, { account: r.data as Record<string, unknown> });
  });

  tool("settings", "polpo_usage_rules_set", {
    title: "Set a subscription's usage rules",
    description: "What Polpo does when an account's usage reaches a threshold. Each rule: threshold (%), window, action (notify, continue, pause-new, "
      + "switch-profile with profileId, pause-running), autoResume (pause actions: resume at the window's reset after reading the usage again). Before each run "
      + "the matching rule with the highest threshold decides; each rule notifies once per window cycle. Nothing is automatic unless a rule says so: "
      + "rules: [] goes back to the defaults (notify at 85% and 100%).",
    inputSchema: {
      account: z.string().min(1).describe("\"cli:<CLI account id>\" or \"gateway:<ChatGPT gateway id>\""),
      rules: z.array(ruleSchema).max(20).describe("The account's rules (replaces them all); [] for the defaults"),
    },
    outputSchema: { account: looseObject },
    annotations: { title: "Set a subscription's usage rules", ...UPDATE },
  }, async ({ account, rules }) => {
    const r = await apiSend(deps, "PUT", `/subscription-usage/${enc(account)}/rules`, { rules: rules.length ? rules : null });
    if (!r.ok) return apiError(r, `Setting the rules of ${account}`);
    const a = r.data as { rules: Array<{ threshold: number; window: string; action: string; profileId?: string; autoResume?: boolean }>; defaultRules: boolean };
    return ok(`Rules of ${account}: ${a.defaultRules ? "the defaults (notify at 85% and 100%)" : a.rules.map(usageRuleText).join("; ")}.`, { account: r.data as Record<string, unknown> });
  });

  tool("tasks", "polpo_task_auto_resume", {
    title: "Set a paused task's automatic resume",
    description: "A paused task resumes by itself at a time (ISO): one timer, no polling. A task paused by a subscription usage rule keeps its check (the "
      + "account's usage is read again first; still over the threshold → moved to the next reset). at: null clears it (it waits for someone to resume it).",
    inputSchema: {
      id: z.string().min(1).describe("The paused task's id"),
      at: z.string().nullable().describe("When it resumes (ISO date and time), or null to clear it"),
    },
    outputSchema: { id: z.string(), autoResume: looseObject.optional() },
    annotations: { title: "Set a paused task's automatic resume", ...UPDATE },
  }, async ({ id, at }) => {
    const r = await apiSend(deps, "PUT", `/tasks/${enc(id)}/auto-resume`, { at });
    if (!r.ok) return apiError(r, `Setting the automatic resume of ${id}`);
    const task = r.data as { pause?: { autoResume?: { at: string; check?: unknown } } };
    const ar = task.pause?.autoResume;
    return ok(ar ? `Task ${id} resumes by itself at ${ar.at}${ar.check ? " (after reading the account's usage again)" : ""}.` : `Task ${id} no longer resumes by itself: it waits for someone to resume it.`,
      { id, ...(ar ? { autoResume: ar as Record<string, unknown> } : {}) });
  });
}
