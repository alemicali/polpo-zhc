/**
 * Subscription usage over REST (/api/v1/subscription-usage): how much of each plan account (Claude
 * Code CLI accounts "cli:<id>", ChatGPT plans used by Codex "gateway:<id>") is used, per window, and
 * the rules that act on it.
 *
 *   GET  /                          every account: usage, highest window, rules, agents / profiles on it
 *   GET  /{account}                 one account
 *   POST /{account}/refresh         read it now with the official program (Claude's /usage, Codex's rate limits)
 *   PUT  /{account}/rules           { rules: [{ threshold, window, action, profileId?, autoResume? }] | null }
 *   POST /refresh-busy              read again the accounts with running or queued tasks
 *
 * A paused task's automatic resume is set on the task: PUT /tasks/{id}/auto-resume.
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { UsageAccountError, type SubscriptionUsageService } from "../../usage/service.js";

export interface SubscriptionUsageRouteDeps {
  service: () => SubscriptionUsageService | undefined;
}

const errorSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() });
const okAny = z.object({ ok: z.literal(true), data: z.any() });
const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const TAGS = ["Subscription usage"];
const errors = { 400: json(errorSchema, "Invalid input"), 404: json(errorSchema, "Not found"), 409: json(errorSchema, "Cannot be read now (computer not running, not signed in…)") };
const accountParam = z.object({ account: z.string().openapi({ param: { name: "account", in: "path" }, example: "cli:claude-max-01", description: "\"cli:<CLI account id>\" or \"gateway:<ChatGPT subscription gateway id>\"" }) });

export const usageRuleSchema = z.object({
  threshold: z.number().min(1).max(100).openapi({ description: "Used percent at which the rule applies", example: 95 }),
  window: z.string().default("any").openapi({ description: "\"any\", \"five_hour\", \"week\", \"week:<model>\"", example: "week" }),
  action: z.enum(["notify", "continue", "pause-new", "switch-profile", "pause-running"]),
  profileId: z.string().optional().openapi({ description: "switch-profile: the engine profile new tasks run on instead" }),
  autoResume: z.boolean().optional().openapi({ description: "Pause actions: the paused tasks resume by themselves at the window's reset, once the usage is checked again" }),
}).openapi("SubscriptionUsageRule");

export function subscriptionUsageRoutes(deps: SubscriptionUsageRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  const svc = (): SubscriptionUsageService => {
    const s = deps.service();
    if (!s) throw new UsageAccountError("Instance not initialized", "UNAVAILABLE");
    return s;
  };
  const guard = async (c: Context, fn: () => Promise<Response>): Promise<Response> => {
    try { return await fn(); } catch (err) {
      if (err instanceof UsageAccountError) {
        const status = err.code === "NOT_FOUND" ? 404 : err.code === "VALIDATION_ERROR" ? 400 : 409;
        return c.json({ ok: false, error: err.message, code: err.code }, status);
      }
      throw err;
    }
  };
  const account = (c: Context) => decodeURIComponent((c.req.valid("param" as never) as { account: string }).account);

  app.openapi(createRoute({ method: "get", path: "/", tags: TAGS, summary: "Subscription accounts and their usage", description: "Every plan account (CLI accounts and ChatGPT subscription gateways): its last known usage per window, the highest window, its rules (or the defaults: notify at 85% and 100%), and the agents and profiles that run on it.", responses: { 200: json(okAny, "The accounts") } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: { accounts: await svc().list() } }, 200)) as never);
  app.openapi(createRoute({ method: "post", path: "/refresh-busy", tags: TAGS, summary: "Read again the busy accounts", description: "Reads the usage of the accounts with running or queued tasks (idle accounts are never read on a schedule).", responses: { 200: json(okAny, "The accounts read") } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: { accounts: await svc().refreshBusy() } }, 200)) as never);
  app.openapi(createRoute({ method: "get", path: "/{account}", tags: TAGS, summary: "One subscription account", request: { params: accountParam }, responses: { 200: json(okAny, "The account"), 404: errors[404] } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: await svc().get(account(c)) }, 200)) as never);
  app.openapi(createRoute({ method: "post", path: "/{account}/refresh", tags: TAGS, summary: "Read an account's usage now", description: "With the official program where the sign-in lives: `claude -p /usage` (no tokens) or Codex's app server account/rateLimits/read (no model call). A computer that is not running is not woken up (409; the last usage is kept).", request: { params: accountParam }, responses: { 200: json(okAny, "The account, read now"), ...errors } }),
    (c) => guard(c, async () => {
      const key = account(c);
      await svc().refresh(key);
      return c.json({ ok: true as const, data: await svc().get(key) }, 200);
    }) as never);
  app.openapi(createRoute({ method: "put", path: "/{account}/rules", tags: TAGS, summary: "Set an account's usage rules", description: "Each rule: threshold (percent), window, action (notify, continue, pause-new, switch-profile, pause-running), profileId (switch-profile), autoResume (pause actions). The matching rule with the highest threshold decides before each run. null or [] goes back to the defaults (notify at 85% and 100%).", request: { params: accountParam, body: { content: { "application/json": { schema: z.object({ rules: z.array(usageRuleSchema).nullable() }) } }, required: true } }, responses: { 200: json(okAny, "The account with its rules"), ...errors } }),
    (c) => guard(c, async () => {
      const b = await c.req.json().catch(() => ({})) as { rules?: unknown };
      return c.json({ ok: true as const, data: await svc().setRules(account(c), b.rules ?? null) }, 200);
    }) as never);
  return app;
}
