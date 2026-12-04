/**
 * Subscription usage through MCP (/api/v1/subscription-usage):
 *
 * - polpo_usage_list (read): every plan account (Claude Code CLI accounts "cli:<id>", ChatGPT plans
 *   used by Codex "gateway:<id>"), its windows (used %, reset), its rules, the agents on it.
 * - polpo_usage_refresh (read): read an account now with the official program (no tokens).
 * - polpo_usage_rules_set (settings, admin): an account's rules { threshold, window, action, … } and,
 *   for Codex plans, how many days before an unused reset credit expires it is announced.
 * - polpo_usage_reset_credit_use (settings, admin, confirm: true): spend one of a Codex plan's free
 *   reset credits (the list shows them and when each expires).
 * - polpo_task_auto_resume (tasks): set or clear a paused task's automatic resume.
 * - polpo_usage_show (card): usage-cards.ts.
 */
import { z } from "zod";
import { READ, UPDATE, apiError, apiGet, apiSend, confirmParam, enc, fail, looseObject, ok, type McpDeps, type Register } from "./kit.js";
import { usageAccountLine, usageRuleText, buildUsageCard, type UsageCardInput } from "../mcp-usage-card.js";

const ruleSchema = z.object({
  threshold: z.number().min(1).max(100).describe("Used percent (1–100) at which the rule applies"),
  window: z.string().optional().describe("\"any\" (default), \"five_hour\", \"week\" or \"week:<model>\" (e.g. week:fable)"),
  action: z.enum(["notify", "continue", "pause-new", "switch-profile", "pause-running", "use-reset-credit"]).describe("notify: only a notification; continue: nothing; pause-new: new tasks on the account are paused; switch-profile: new tasks run on profile_id; pause-running: its tasks are paused, the running ones too; use-reset-credit (Codex / ChatGPT plans only, opt-in): spend a free reset credit, once per window cycle (without one, the other rules decide)"),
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
      + "profiles on it; for Codex / ChatGPT plans, the free reset credits available and when each expires. account: only that one (\"cli:<id>\" or \"gateway:<id>\").",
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
      + "rules: [] goes back to the defaults (notify at 85% and 100%); omitted keeps them. creditExpiryNoticeDays (Codex plans): days before an unused reset "
      + "credit expires that it is announced (0 never, null the default 3).",
    inputSchema: {
      account: z.string().min(1).describe("\"cli:<CLI account id>\" or \"gateway:<ChatGPT gateway id>\""),
      rules: z.array(ruleSchema).max(20).optional().describe("The account's rules (replaces them all); [] for the defaults; omitted: kept"),
      creditExpiryNoticeDays: z.number().int().min(0).max(30).nullable().optional().describe("Codex / ChatGPT plans: days before an unused reset credit expires that it is announced (0: never; null: the default, 3)"),
    },
    outputSchema: { account: looseObject },
    annotations: { title: "Set a subscription's usage rules", ...UPDATE },
  }, async ({ account, rules, creditExpiryNoticeDays }) => {
    const body: Record<string, unknown> = {};
    if (rules !== undefined) body.rules = rules.length ? rules : null;
    if (creditExpiryNoticeDays !== undefined) body.creditExpiryNoticeDays = creditExpiryNoticeDays;
    if (!Object.keys(body).length) return fail("Nothing to change: pass rules and/or creditExpiryNoticeDays.");
    const r = await apiSend(deps, "PUT", `/subscription-usage/${enc(account)}/rules`, body);
    if (!r.ok) return apiError(r, `Setting the rules of ${account}`);
    const a = r.data as { rules: Array<{ threshold: number; window: string; action: string; profileId?: string; autoResume?: boolean }>; defaultRules: boolean };
    return ok(`Rules of ${account}: ${a.defaultRules ? "the defaults (notify at 85% and 100%)" : a.rules.map(usageRuleText).join("; ")}.`, { account: r.data as Record<string, unknown> });
  });

  tool("settings", "polpo_usage_reset_credit_use", {
    title: "Spend a reset credit",
    description: "Codex / ChatGPT plans only: spend one of the plan's free reset credits, which resets its limit windows at once. It cannot be undone, "
      + "so it needs confirm: true after the person agreed (polpo_usage_list first shows how many there are and when each expires: one about to "
      + "expire is the one to spend). creditId picks one (default: the soonest to expire). Runs where the plan's sign-in lives; an attempt that "
      + "got no answer is retried with the same idempotency key, so it never spends two. Outcome: reset, nothingToReset (no window needed it: "
      + "nothing spent), noCredit (none left), alreadyRedeemed.",
    inputSchema: {
      account: z.string().min(1).describe("A Codex plan: \"gateway:<ChatGPT gateway id>\" or \"cli:<Codex CLI account id>\""),
      creditId: z.string().optional().describe("Which reset credit (its id from polpo_usage_list); default: the soonest to expire"),
      confirm: confirmParam("spend a reset credit (it cannot be undone)"),
    },
    outputSchema: { outcome: z.string(), creditId: z.string().optional(), account: looseObject },
    annotations: { title: "Spend a reset credit", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async ({ account, creditId, confirm }) => {
    if (confirm !== true) return fail(`Spending a reset credit of ${account} cannot be undone (it resets the plan's limits now and the credit is gone): ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "POST", `/subscription-usage/${enc(account)}/reset-credit`, { confirm: true, ...(creditId ? { creditId } : {}) });
    if (!r.ok) return apiError(r, `Spending a reset credit of ${account}`);
    const d = r.data as { outcome: string; creditId?: string; retried?: boolean; account: UsageCardInput["accounts"][number] };
    const [line] = lines({ accounts: [d.account] });
    const what: Record<string, string> = {
      reset: "Reset credit used: the limits are reset.", nothingToReset: "Nothing to reset: no credit was spent.",
      noCredit: "No reset credit left: nothing was reset.", alreadyRedeemed: "This reset was already done (the same attempt answered before).",
    };
    return ok([`${what[d.outcome] ?? d.outcome}${d.retried ? " (a retry of the attempt that got no answer)" : ""}`, line ? usageAccountLine(line) : ""].filter(Boolean).join("\n"),
      { outcome: d.outcome, ...(d.creditId ? { creditId: d.creditId } : {}), account: d.account as unknown as Record<string, unknown> });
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
