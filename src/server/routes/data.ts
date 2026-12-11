import { OpenAPIHono, createRoute, z as oz } from "@hono/zod-openapi";
import { nanoid } from "nanoid";
import { z } from "zod";
import type { VaultStore } from "../../core/vault-store.js";
import { normalizeDataTags, type DataRegistryStore } from "@polpo-ai/core/data-registry";
import { DATA_TX_LIMITS, type DataRuntime } from "../data-runtime.js";

const GrantSchema = z.object({
  id: z.string().optional(),
  agent: z.string().trim().min(1),
  capabilities: z.array(z.enum(["read", "write", "admin"])).min(1),
  datasets: z.array(z.string().trim().min(1)).default(["*"]),
  excludedFields: z.array(z.string().trim().min(1)).optional(),
});

const SourceSchema = z.object({
  name: z.string().trim().min(1),
  slug: z.string().trim().min(1).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: z.string().trim().optional(),
  kind: z.enum(["sqlite", "postgres", "rest", "json", "csv"]),
  environment: z.enum(["development", "staging", "production"]).default("development"),
  config: z.object({
    location: z.string().trim().min(1),
    port: z.number().int().min(1).max(65535).optional(),
    database: z.string().trim().optional(),
    username: z.string().trim().optional(),
    ssl: z.boolean().optional(),
    defaultDataset: z.string().trim().optional(),
  }),
  credentials: z.record(z.string(), z.string()).optional(),
  tags: z.array(z.string()).default([]),
  grants: z.array(GrantSchema).default([]),
});

const FilterSchema = z.object({
  field: z.string().min(1),
  operator: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "contains", "startsWith", "in", "isNull"]),
  value: z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))]).optional(),
});

const QuerySchema = z.object({
  sourceId: z.string().min(1),
  dataset: z.string().min(1),
  fields: z.array(z.string()).optional(),
  filters: z.array(FilterSchema).optional(),
  sort: z.array(z.object({ field: z.string().min(1), direction: z.enum(["asc", "desc"]) })).optional(),
  groupBy: z.array(z.string()).optional(),
  aggregates: z.array(z.object({
    field: z.string(), operation: z.enum(["count", "sum", "avg", "min", "max"]), as: z.string().optional(),
  })).optional(),
  limit: z.number().int().positive().max(1000).optional(),
  offset: z.number().int().nonnegative().optional(),
  includeTotal: z.boolean().optional(),
});

const ExpectRowsSchema = oz.union([
  oz.number().int().nonnegative(),
  oz.object({ min: oz.number().int().nonnegative().optional(), max: oz.number().int().nonnegative().optional() }).strict(),
]).openapi({ description: "Rows the statement must change (INSERT/UPDATE/DELETE) or return (SELECT): exactly n, or { min, max }. A mismatch rolls the transaction back." });

export const TransactionSchema = oz.object({
  statements: oz.array(oz.object({
    sql: oz.string().min(1).max(DATA_TX_LIMITS.maxSqlLength).openapi({ description: "One statement; placeholders $1, $2 (PostgreSQL) or ? (SQLite)" }),
    params: oz.array(oz.unknown()).max(DATA_TX_LIMITS.maxParams).optional().openapi({ description: "Bind parameters in placeholder order" }),
    expectRows: ExpectRowsSchema.optional(),
  }).strict()).min(1).max(DATA_TX_LIMITS.maxStatements),
  settings: oz.record(oz.string(), oz.string().max(DATA_TX_LIMITS.maxSettingValueLength)).optional()
    .openapi({ description: "PostgreSQL only: applied with set_config(key, value, true) (SET LOCAL). Keys namespace.name; built-in settings need the admin grant." }),
  readOnly: oz.boolean().optional().openapi({ description: "Run READ ONLY: only SELECT-like statements" }),
  timeoutMs: oz.number().int().min(DATA_TX_LIMITS.minTimeoutMs).max(DATA_TX_LIMITS.maxTimeoutMs).optional()
    .openapi({ description: "Statement and lock timeout, and the longest the transaction may run (default 15000, max 60000)" }),
}).strict();

const TransactionResultSchema = oz.object({
  sourceId: oz.string(),
  status: oz.enum(["committed", "rolled_back"]),
  readOnly: oz.boolean(),
  durationMs: oz.number(),
  statements: oz.array(oz.object({
    index: oz.number().int(),
    command: oz.string(),
    rowCount: oz.number().int(),
    rows: oz.array(oz.record(oz.string(), oz.unknown())).optional(),
    truncated: oz.boolean().optional(),
  })),
  failed: oz.object({ index: oz.number().int(), reason: oz.enum(["error", "expect_rows", "timeout"]), message: oz.string() }).optional(),
});

const transactionRoute = createRoute({
  method: "post",
  path: "/{id}/transaction",
  tags: ["Data"],
  summary: "Run several SQL statements in one transaction",
  description: "PostgreSQL and SQLite sources. BEGIN; settings (SET LOCAL); every statement with bind parameters; COMMIT. "
    + "A failing statement or an expectRows mismatch rolls everything back: status \"rolled_back\" and failed say which statement and why. "
    + "Transaction control, SET/RESET, SET ROLE, SESSION AUTHORIZATION, COPY ... PROGRAM and more than one statement per sql are refused.",
  request: {
    params: oz.object({ id: oz.string().openapi({ description: "Data source ID or slug" }) }),
    body: { content: { "application/json": { schema: TransactionSchema } }, required: true },
  },
  responses: {
    200: { content: { "application/json": { schema: oz.object({ ok: oz.boolean(), data: TransactionResultSchema }) } }, description: "Committed or rolled back" },
    400: { content: { "application/json": { schema: oz.object({ ok: oz.boolean(), error: oz.string() }) } }, description: "Invalid or refused transaction" },
  },
});

const StatsSchema = oz.object({
  sourceId: oz.string(),
  kind: oz.enum(["sqlite", "postgres", "rest", "json", "csv"]),
  sizeBytes: oz.number().optional().openapi({ description: "Bytes on disk: the database (PostgreSQL), the file plus its -wal (SQLite), the file (JSON, CSV); absent for REST" }),
  schemas: oz.number().int(),
  tables: oz.number().int(),
  views: oz.number().int(),
  rows: oz.number().optional().openapi({ description: "Rows across the tables: exact for SQLite (files up to 64 MB) and JSON/CSV, the planner's estimate for PostgreSQL; absent when unknown" }),
  largest: oz.array(oz.object({
    name: oz.string().openapi({ description: "Dataset name, as queries take it (schema.table on PostgreSQL)" }),
    namespace: oz.string().optional(),
    rows: oz.number().optional(),
    sizeBytes: oz.number().optional().openapi({ description: "Table with its indexes (and TOAST on PostgreSQL)" }),
  })).openapi({ description: "Up to 10 tables, largest first (by size, then rows)" }),
  measuredAt: oz.string(),
}).openapi("DataSourceStats");

const statsRoute = createRoute({
  method: "get",
  path: "/{id}/stats",
  tags: ["Data"],
  summary: "How heavy a data source is",
  description: "Size on disk, schemas, tables, views, rows and the 10 largest tables. Cheap: PostgreSQL reads the catalog "
    + "(pg_database_size, row estimates, pg_total_relation_size; 10 s timeout); SQLite counts rows exactly and sizes tables with dbstat "
    + "only for files up to 64 MB; JSON/CSV files are parsed to count rows; a REST API is never called.",
  request: { params: oz.object({ id: oz.string().openapi({ description: "Data source ID or slug" }) }) },
  responses: {
    200: { content: { "application/json": { schema: oz.object({ ok: oz.boolean(), data: StatsSchema }) } }, description: "The source's weight" },
    400: { content: { "application/json": { schema: oz.object({ ok: oz.boolean(), error: oz.string() }) } }, description: "Unknown source or measuring failed" },
  },
});

export function dataRoutes(getDeps: () => { runtime: DataRuntime; store: DataRegistryStore; vaultStore?: VaultStore }): OpenAPIHono {
  const app = new OpenAPIHono();

  app.get("/", async (c) => c.json({ ok: true, data: await getDeps().runtime.listSources() }));

  app.post("/", async (c) => {
    const parsed = SourceSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return invalid(c, parsed.error.issues[0]?.message);
    const { credentials, ...input } = parsed.data;
    try {
      const created = await getDeps().store.createSource({
        ...input,
        tags: normalizeDataTags(input.tags),
        grants: input.grants.map((grant) => ({ ...grant, id: grant.id ?? nanoid() })),
      });
      if (credentials && Object.keys(credentials).length) await saveCredentials(getDeps().vaultStore, created.id, credentials);
      return c.json({ ok: true, data: created }, 201);
    } catch (error) { return failure(c, error); }
  });

  app.post("/query", async (c) => {
    const parsed = QuerySchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return invalid(c, parsed.error.issues[0]?.message);
    try { return c.json({ ok: true, data: await getDeps().runtime.query(parsed.data) }); }
    catch (error) { return failure(c, error); }
  });

  app.post("/sql", async (c) => {
    const parsed = z.object({ sourceId: z.string().min(1), sql: z.string().min(1) }).safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return invalid(c, parsed.error.issues[0]?.message);
    try { return c.json({ ok: true, data: await getDeps().runtime.rawSql(parsed.data.sourceId, parsed.data.sql, { admin: true }) }); }
    catch (error) { return failure(c, error); }
  });

  app.post("/mutate", async (c) => {
    const parsed = z.object({
      sourceId: z.string().min(1), dataset: z.string().min(1),
      operation: z.enum(["insert", "update", "delete"]),
      values: z.record(z.string(), z.unknown()).optional(), filters: z.array(FilterSchema).optional(),
    }).safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return invalid(c, parsed.error.issues[0]?.message);
    try { return c.json({ ok: true, data: await getDeps().runtime.mutate(parsed.data, { admin: true }) }); }
    catch (error) { return failure(c, error); }
  });

  // Several statements in one transaction: all commit or none (status "rolled_back" says which statement failed and why)
  app.openapi(transactionRoute, async (c) => {
    const body = c.req.valid("json");
    try { return c.json({ ok: true, data: await getDeps().runtime.transaction({ sourceId: c.req.valid("param").id, ...body }, { admin: true }) }, 200); }
    catch (error) { return c.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 400); }
  }, (result, c) => {
    if (!result.success) {
      const issue = result.error.issues[0];
      return c.json({ ok: false, error: issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid request" }, 400);
    }
  });

  app.get("/:id", async (c) => {
    const source = await getDeps().store.getSource(c.req.param("id"));
    if (!source) return c.json({ ok: false, error: "Data source not found" }, 404);
    // which credentials are stored (field names only, never values): the dashboard and MCP's setup hand-off
    const entry = await getDeps().vaultStore?.get("$data", `data:${source.id}`).catch(() => undefined);
    return c.json({ ok: true, data: { ...source, credentialKeys: Object.keys(entry?.credentials ?? {}) } });
  });

  app.put("/:id", async (c) => {
    const parsed = SourceSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return invalid(c, parsed.error.issues[0]?.message);
    const { credentials, ...input } = parsed.data;
    try {
      const current = await getDeps().store.getSource(c.req.param("id"));
      if (!current) return c.json({ ok: false, error: "Data source not found" }, 404);
      const updated = await getDeps().store.updateSource(current.id, {
        ...input, tags: normalizeDataTags(input.tags),
        grants: input.grants.map((grant) => ({ ...grant, id: grant.id ?? nanoid() })),
      });
      if (credentials && Object.keys(credentials).length) await saveCredentials(getDeps().vaultStore, current.id, credentials);
      return c.json({ ok: true, data: updated! });
    } catch (error) { return failure(c, error); }
  });

  app.delete("/:id", async (c) => {
    const current = await getDeps().store.getSource(c.req.param("id"));
    if (!current) return c.json({ ok: false, error: "Data source not found" }, 404);
    await getDeps().store.deleteSource(current.id);
    await getDeps().vaultStore?.remove("$data", `data:${current.id}`).catch(() => undefined);
    return c.json({ ok: true });
  });

  app.post("/:id/test", async (c) => {
    try { return c.json({ ok: true, data: await getDeps().runtime.test(c.req.param("id")) }); }
    catch (error) { return failure(c, error); }
  });

  app.get("/:id/schema", async (c) => {
    try { return c.json({ ok: true, data: await getDeps().runtime.discover(c.req.param("id")) }); }
    catch (error) { return failure(c, error); }
  });

  app.openapi(statsRoute, async (c) => {
    try { return c.json({ ok: true, data: await getDeps().runtime.stats(c.req.valid("param").id) }, 200); }
    catch (error) { return failure(c, error); }
  });

  app.get("/:id/activity", async (c) => {
    const limit = Number(c.req.query("limit") ?? 100);
    return c.json({ ok: true, data: await getDeps().store.listActivity(c.req.param("id"), limit) });
  });

  return app;
}

async function saveCredentials(vaultStore: VaultStore | undefined, sourceId: string, credentials: Record<string, string>): Promise<void> {
  if (!vaultStore) throw new Error("Vault is unavailable; data source credentials could not be stored securely");
  const service = `data:${sourceId}`;
  const existing = await vaultStore.get("$data", service);
  await vaultStore.set("$data", service, {
    type: "custom", label: `Data source ${sourceId}`,
    credentials: { ...(existing?.credentials ?? {}), ...credentials },
  });
}

function invalid(c: any, error = "Invalid request") { return c.json({ ok: false, error }, 400); }
function failure(c: any, error: unknown) { return c.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 400); }
