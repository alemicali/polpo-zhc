/**
 * Gateways and engine profiles over REST (/api/v1/engines, docs/engine-profiles.md):
 *
 *   GET    /                          gateways, profiles (settings + derived, who uses each), the default profile, warnings
 *   GET    /gateways                  the gateways
 *   POST   /gateways                  create a settings gateway { id, kind, credentialRef?, … } (secrets only as vault references)
 *   GET    /gateways/{id}             one gateway (its credential's vault status, budget status, the profiles using it)
 *   PUT    /gateways/{id}             replace a settings gateway (a new version; the change is logged)
 *   DELETE /gateways/{id}             delete (?force=true when profiles / agents / missions use it)
 *   GET    /profiles                  the profiles
 *   POST   /profiles                  create { id, harness, gateway?, model?, params?, computers? }
 *   GET    /profiles/{id}             one profile (enabled, problem, usage, pausedTasks)
 *   PUT    /profiles/{id}             replace a settings profile (enabled: the safety switch; absent keeps it)
 *   POST   /profiles/{id}/enable      the safety switch on: the tasks paused for it resume
 *   POST   /profiles/{id}/disable     the safety switch off: new runs naming it are paused (running ones go on)
 *   DELETE /profiles/{id}             delete (?force=true when in use)
 *   PUT    /default                   { profile: id | null }: the instance level of the cascade
 *   GET    /history                   the change log (?kind=gateway|profile&id&limit), newest first
 *   GET    /budgets                   the gateways' monthly budgets against this month's spend
 *   POST   /resolve                   { agent, missionId?, taskId?, run? }: which engine a run would use (nothing changes)
 *   PUT    /missions/{id}             { engineProfile?, agentEngineProfiles? }: a mission's engine selections (null clears)
 *   POST   /migrations/secrets        { dryRun? }: env keys → vault "$gateways", OAuth sign-ins → "$oauth" (idempotent)
 *   POST   /migrations/clones         { dryRun? (default true), clones? }: clone agents → profiles of their base agent
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { parseEngineSelection, type Mission } from "@polpo-ai/core";
import { EngineConfigError, type EngineConfigService } from "../engine-config.js";
import type { SecretMigrationResult } from "../../vault/application-secrets.js";
import type { CloneMigrationResult } from "../engine-migrations.js";

export interface EngineRouteDeps {
  service: () => EngineConfigService | undefined;
  /** Who makes the request ("person:<email>", "polpo", "mcp:<client>"). */
  author?: (c: Context) => string | undefined;
  getMission: (id: string) => Promise<Mission | undefined>;
  updateMission: (id: string, updates: { data: string }) => Promise<Mission>;
  migrateSecrets: (o: { dryRun: boolean }) => Promise<SecretMigrationResult>;
  migrateClones: (o: { dryRun: boolean; clones?: Record<string, string>; by?: string }) => Promise<CloneMigrationResult>;
}

const errorSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() });
const okAny = z.object({ ok: z.literal(true), data: z.any() });
const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const body = <T extends z.ZodTypeAny>(schema: T, required = true) => ({ content: { "application/json": { schema } }, required });
const idParam = z.object({ id: z.string().openapi({ param: { name: "id", in: "path" }, example: "nina-sol" }) });
const forceQuery = z.object({ force: z.enum(["true", "false"]).optional().openapi({ description: "Delete even when in use" }) });
const TAGS = ["Engines"];
const errors = { 400: json(errorSchema, "Invalid input"), 404: json(errorSchema, "Not found"), 409: json(errorSchema, "Conflict (exists, in use, read-only)") };

const vaultRefSchema = z.object({
  owner: z.string().openapi({ description: "The vault entry's owner (an agent, or Polpo's sections $providers, $gateways, $oauth)", example: "polpo-infra" }),
  service: z.string().openapi({ description: "The entry's service name", example: "cloudflare-workers-ai" }),
}).openapi("EngineVaultRef");

const gatewaySchema = z.object({
  id: z.string().openapi({ example: "cf-workers-ai" }),
  label: z.string().optional(),
  description: z.string().optional(),
  kind: z.enum(["provider-api", "bedrock", "vertex", "vercel-ai-gateway", "custom", "chatgpt-subscription", "cli-plan"]),
  provider: z.string().optional().openapi({ description: "provider-api: the provider (anthropic, openai, google…)" }),
  preset: z.string().optional(),
  format: z.enum(["anthropic", "openai-responses", "openai-chat", "google"]).optional(),
  baseUrl: z.string().optional(),
  authScheme: z.string().optional(),
  headers: z.array(z.record(z.string(), z.unknown())).optional(),
  credentialRef: vaultRefSchema.optional().openapi({ description: "The key's vault entry (never the key: inline secrets are refused)" }),
  bedrock: z.object({ region: z.string() }).optional(),
  vertex: z.object({ region: z.string(), projectId: z.string() }).optional(),
  cli: z.object({ cli: z.string(), owner: z.string().optional(), accounts: z.array(z.string()) }).optional(),
  providerOptions: z.record(z.string(), z.unknown()).optional(),
  models: z.object({ main: z.string().optional(), haiku: z.string().optional(), sonnet: z.string().optional(), opus: z.string().optional(), available: z.array(z.string()).optional() }).optional(),
  nonClaude: z.boolean().optional(),
  pricing: z.record(z.string(), z.unknown()).optional(),
  budget: z.object({
    monthlyUsd: z.number().positive(),
    levels: z.array(z.object({ atPercent: z.number(), action: z.enum(["alert", "hold-new"]) })).optional(),
  }).optional().openapi({ description: "Monthly budget with levels: alert notifies, hold-new makes new runs wait (running runs never stop). Default levels 80% alert, 100% hold-new." }),
  rateLimits: z.object({ maxConcurrentRuns: z.number().int().optional(), rpm: z.number().int().optional() }).optional(),
  cloneOf: z.string().optional(),
}).passthrough().openapi("ModelGatewayInput");

const profileSchema = z.object({
  id: z.string().openapi({ example: "nina-sol" }),
  label: z.string().optional(),
  description: z.string().optional(),
  harness: z.enum(["polpo", "claude-code", "codex", "opencode", "cli"]),
  gateway: z.string().optional().openapi({ description: "A gateway id (absent: Polpo's engine routes by the model's provider)" }),
  model: z.string().optional(),
  params: z.object({
    effort: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
    maxBudgetUsd: z.number().optional(), loopGuardSteps: z.number().int().optional(),
    permissionMode: z.string().optional(), providerOptions: z.record(z.string(), z.unknown()).optional(),
    args: z.array(z.string()).optional(), cliAccount: z.string().optional(), cli: z.string().optional(), maxTurns: z.number().int().optional(),
  }).optional(),
  computers: z.array(z.string()).optional().openapi({ description: "Preferred computers (used when the task, mission and agent name none)" }),
  enabled: z.boolean().optional().openapi({ description: "The safety switch (default true). false: new runs whose engine cascade names this profile (at any level) are paused with the reason, never moved to another engine; running runs are not stopped. On a replace, absent keeps the current value." }),
}).passthrough().openapi("EngineProfileInput");

const selectionSchema = z.union([z.string(), z.record(z.string(), z.unknown())]);

export function engineRoutes(deps: EngineRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  const svc = (): EngineConfigService => {
    const s = deps.service();
    if (!s) throw new EngineConfigError("Instance not initialized", 409, "NOT_INITIALIZED");
    return s;
  };
  const by = (c: Context) => deps.author?.(c);
  const guard = async (c: Context, fn: () => Promise<Response>): Promise<Response> => {
    try { return await fn(); } catch (err) {
      if (err instanceof EngineConfigError) return c.json({ ok: false, error: err.message, code: err.code, ...(err.extra ?? {}) }, err.status);
      throw err;
    }
  };

  app.openapi(createRoute({ method: "get", path: "/", tags: TAGS, summary: "Gateways and engine profiles", description: "Settings and derived gateways and profiles, who uses each profile, the default profile, warnings.", responses: { 200: json(okAny, "The engines") } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: await svc().list() }, 200)) as never);

  // ── gateways
  app.openapi(createRoute({ method: "get", path: "/gateways", tags: TAGS, summary: "List model gateways", responses: { 200: json(okAny, "The gateways") } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: { gateways: (await svc().list()).gateways } }, 200)) as never);
  app.openapi(createRoute({ method: "post", path: "/gateways", tags: TAGS, summary: "Create a model gateway", description: "A settings gateway; its key is a vault reference (credentialRef), never inline.", request: { body: body(gatewaySchema) }, responses: { 201: json(okAny, "Created"), ...errors } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: await svc().saveGateway(c.req.valid("json" as never), { create: true, by: by(c) }) }, 201)) as never);
  app.openapi(createRoute({ method: "get", path: "/gateways/{id}", tags: TAGS, summary: "Get a model gateway", request: { params: idParam }, responses: { 200: json(okAny, "The gateway"), 404: errors[404] } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: await svc().getGateway((c.req.valid("param" as never) as { id: string }).id) }, 200)) as never);
  app.openapi(createRoute({ method: "put", path: "/gateways/{id}", tags: TAGS, summary: "Replace a model gateway", description: "A new version of a settings gateway (the change is logged with who and when).", request: { params: idParam, body: body(gatewaySchema.partial()) }, responses: { 200: json(okAny, "Updated"), ...errors } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: await svc().saveGateway(c.req.valid("json" as never), { id: (c.req.valid("param" as never) as { id: string }).id, by: by(c) }) }, 200)) as never);
  app.openapi(createRoute({ method: "delete", path: "/gateways/{id}", tags: TAGS, summary: "Delete a model gateway", request: { params: idParam, query: forceQuery }, responses: { 200: json(okAny, "Deleted"), ...errors } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: await svc().deleteGateway((c.req.valid("param" as never) as { id: string }).id, { force: c.req.query("force") === "true", by: by(c) }) }, 200)) as never);

  // ── profiles
  app.openapi(createRoute({ method: "get", path: "/profiles", tags: TAGS, summary: "List engine profiles", responses: { 200: json(okAny, "The profiles") } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: { profiles: (await svc().list()).profiles } }, 200)) as never);
  app.openapi(createRoute({ method: "post", path: "/profiles", tags: TAGS, summary: "Create an engine profile", request: { body: body(profileSchema) }, responses: { 201: json(okAny, "Created"), ...errors } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: await svc().saveProfile(c.req.valid("json" as never), { create: true, by: by(c) }) }, 201)) as never);
  app.openapi(createRoute({ method: "get", path: "/profiles/{id}", tags: TAGS, summary: "Get an engine profile", request: { params: idParam }, responses: { 200: json(okAny, "The profile"), 404: errors[404] } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: await svc().getProfile((c.req.valid("param" as never) as { id: string }).id) }, 200)) as never);
  app.openapi(createRoute({ method: "put", path: "/profiles/{id}", tags: TAGS, summary: "Replace an engine profile", request: { params: idParam, body: body(profileSchema.partial()) }, responses: { 200: json(okAny, "Updated"), ...errors } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: await svc().saveProfile(c.req.valid("json" as never), { id: (c.req.valid("param" as never) as { id: string }).id, by: by(c) }) }, 200)) as never);
  for (const enabled of [true, false]) {
    app.openapi(createRoute({
      method: "post", path: `/profiles/{id}/${enabled ? "enable" : "disable"}`, tags: TAGS,
      summary: enabled ? "Enable an engine profile" : "Disable an engine profile",
      description: enabled
        ? "Turn the profile's safety switch back on: the tasks paused because it was disabled resume (data.resumed). Logged (action enable) and announced (engine:changed enabled)."
        : "The safety switch: new runs whose engine cascade names this profile (instance default, agent, mission, mission agent, task or run) are paused with the reason, never moved to another engine; runs already going are not stopped. data.usage lists who names it. Logged (action disable) and announced (engine:changed disabled). Derived profiles cannot be disabled (409 READ_ONLY).",
      request: { params: idParam },
      responses: { 200: json(okAny, enabled ? "Enabled" : "Disabled"), ...errors },
    }), (c) => guard(c, async () => c.json({ ok: true as const, data: await svc().setProfileEnabled((c.req.valid("param" as never) as { id: string }).id, enabled, { by: by(c) }) }, 200)) as never);
  }
  app.openapi(createRoute({ method: "delete", path: "/profiles/{id}", tags: TAGS, summary: "Delete an engine profile", request: { params: idParam, query: forceQuery }, responses: { 200: json(okAny, "Deleted"), ...errors } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: await svc().deleteProfile((c.req.valid("param" as never) as { id: string }).id, { force: c.req.query("force") === "true", by: by(c) }) }, 200)) as never);

  app.openapi(createRoute({ method: "put", path: "/default", tags: TAGS, summary: "Set the default engine profile", description: "The instance level of the cascade: the engine of agents with no engine and no model of their own. null clears it.", request: { body: body(z.object({ profile: z.string().nullable() })) }, responses: { 200: json(okAny, "Set"), ...errors } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: await svc().setDefaultProfile((c.req.valid("json" as never) as { profile: string | null }).profile, { by: by(c) }) }, 200)) as never);

  app.openapi(createRoute({
    method: "get", path: "/history", tags: TAGS, summary: "Gateway and profile change log",
    request: { query: z.object({ kind: z.enum(["gateway", "profile"]).optional(), id: z.string().optional(), limit: z.string().optional() }) },
    responses: { 200: json(okAny, "Changes, newest first") },
  }), (c) => guard(c, async () => {
    const q = c.req.valid("query" as never) as { kind?: "gateway" | "profile"; id?: string; limit?: string };
    return c.json({ ok: true as const, data: { changes: svc().history({ ...(q.kind ? { kind: q.kind } : {}), ...(q.id ? { id: q.id } : {}), ...(q.limit ? { limit: Number(q.limit) || 100 } : {}) }) } }, 200);
  }) as never);

  app.openapi(createRoute({ method: "get", path: "/budgets", tags: TAGS, summary: "Gateway budgets", description: "Each gateway with a monthly budget: spent this month, percent, levels reached, whether new runs are held.", responses: { 200: json(okAny, "Budgets") } }),
    (c) => guard(c, async () => c.json({ ok: true as const, data: { budgets: await svc().budgets() } }, 200)) as never);

  app.openapi(createRoute({
    method: "post", path: "/resolve", tags: TAGS, summary: "Preview a run's engine",
    description: "Which engine a run of this agent would use (with a mission's and a task's selections and an extra run-level selection), level by level. Nothing changes.",
    request: { body: body(z.object({ agent: z.string(), missionId: z.string().optional(), taskId: z.string().optional(), run: selectionSchema.optional() })) },
    responses: { 200: json(okAny, "The resolution"), ...errors },
  }), (c) => guard(c, async () => {
    const b = c.req.valid("json" as never) as { agent: string; missionId?: string; taskId?: string; run?: unknown };
    const r = await svc().resolve(b);
    return c.json({ ok: true as const, data: { resolved: r.resolved, snapshot: r.snapshot, profileDriven: r.profileDriven, ...(r.problem ? { problem: r.problem } : {}), ...(r.computers ? { computers: r.computers } : {}) } }, 200);
  }) as never);

  app.openapi(createRoute({
    method: "put", path: "/missions/{id}", tags: TAGS, summary: "Set a mission's engine profiles",
    description: "The mission level (engineProfile) and the per-agent level (agentEngineProfiles: { agent: selection }) of the cascade, in the mission document. null clears one; agentEngineProfiles merges (an agent set to null is removed).",
    request: { params: idParam, body: body(z.object({ engineProfile: selectionSchema.nullable().optional(), agentEngineProfiles: z.record(z.string(), selectionSchema.nullable()).nullable().optional() })) },
    responses: { 200: json(okAny, "Updated"), ...errors },
  }), (c) => guard(c, async () => {
    const { id } = c.req.valid("param" as never) as { id: string };
    const b = c.req.valid("json" as never) as { engineProfile?: unknown; agentEngineProfiles?: Record<string, unknown> | null };
    const mission = await deps.getMission(id);
    if (!mission) throw new EngineConfigError(`Mission "${id}" not found`, 404, "NOT_FOUND");
    let doc: Record<string, unknown>;
    try { doc = JSON.parse(mission.data) as Record<string, unknown>; } catch { throw new EngineConfigError("The mission document is not valid JSON"); }
    if (b.engineProfile !== undefined) {
      if (b.engineProfile === null) delete doc.engineProfile;
      else { parseSel(b.engineProfile, "engineProfile"); doc.engineProfile = b.engineProfile; }
    }
    if (b.agentEngineProfiles !== undefined) {
      if (b.agentEngineProfiles === null) delete doc.agentEngineProfiles;
      else {
        const m = { ...((doc.agentEngineProfiles as Record<string, unknown> | undefined) ?? {}) };
        for (const [a, v] of Object.entries(b.agentEngineProfiles)) {
          if (v === null) delete m[a];
          else { parseSel(v, `agentEngineProfiles.${a}`); m[a] = v; }
        }
        if (Object.keys(m).length) doc.agentEngineProfiles = m; else delete doc.agentEngineProfiles;
      }
    }
    try {
      const updated = await deps.updateMission(id, { data: JSON.stringify(doc, null, 2) });
      return c.json({ ok: true as const, data: { id: updated.id, engineProfile: doc.engineProfile ?? null, agentEngineProfiles: doc.agentEngineProfiles ?? null } }, 200);
    } catch (err) {
      if ((err as Error)?.name === "TaskEngineOverrideError") throw new EngineConfigError((err as Error).message);
      throw err;
    }
  }) as never);

  app.openapi(createRoute({
    method: "post", path: "/migrations/secrets", tags: TAGS, summary: "Move env / OAuth provider secrets into the vault",
    description: "Copies this server's env provider keys into the vault section $gateways and its OAuth sign-ins into $oauth (only Polpo reads them). Idempotent, non-destructive (the env file and the sign-ins stay as a fallback). dryRun reports only.",
    request: { body: body(z.object({ dryRun: z.boolean().optional() }), false) },
    responses: { 200: json(okAny, "What moved"), ...errors },
  }), (c) => guard(c, async () => {
    const b = (await c.req.json().catch(() => ({}))) as { dryRun?: boolean };
    return c.json({ ok: true as const, data: await deps.migrateSecrets({ dryRun: !!b.dryRun }) }, 200);
  }) as never);

  app.openapi(createRoute({
    method: "post", path: "/migrations/clones", tags: TAGS, summary: "Turn clone agents into profiles of their base agent",
    description: "Each clone (default: nina-ds, nina-ink → nina; kimi-k3, kimi-k3pro, kimi-sol → kimi; claudio-max → claudio) becomes a profile with its engine; its open tasks and open missions' tasks go to the base agent with that profile; the clone stays, disabled. dryRun (default true) reports the plan only.",
    request: { body: body(z.object({ dryRun: z.boolean().optional(), clones: z.record(z.string(), z.string()).optional() }), false) },
    responses: { 200: json(okAny, "The plan or what was done"), ...errors },
  }), (c) => guard(c, async () => {
    const b = (await c.req.json().catch(() => ({}))) as { dryRun?: boolean; clones?: Record<string, string> };
    const author = by(c);
    return c.json({ ok: true as const, data: await deps.migrateClones({ dryRun: b.dryRun !== false, ...(b.clones ? { clones: b.clones } : {}), ...(author ? { by: author } : {}) }) }, 200);
  }) as never);

  return app;
}

function parseSel(v: unknown, where: string): void {
  try { parseEngineSelection(v, where); } catch (err) { throw new EngineConfigError((err as Error).message); }
}
