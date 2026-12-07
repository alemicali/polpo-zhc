/**
 * Task outputs storage (settings.outputs and the cascade instance → agent → mission → task): where
 * outputs live, the retry queue, the runs holding restored files and the explicit migration of
 * existing outputs to the bucket (docs/outputs-storage.md).
 *
 *   GET  /api/v1/outputs/storage          mode, bucket, queue (pending/failed moves), latest migration
 *   POST /api/v1/outputs/retry            retry the queued moves now (failed ones included)
 *   POST /api/v1/outputs/migrate          { dryRun?: true } → counts and bytes; { dryRun: false } → start the move
 *   GET  /api/v1/outputs/migrate          the running or latest migration (progress)
 *   POST /api/v1/outputs/migrate/cancel   stop the running migration after the current file
 *   POST /api/v1/outputs/repair-updated-at { dryRun? }  put back the updatedAt of finished tasks a move had touched
 *
 * The files themselves are read where they always were: GET /api/v1/files/read?path=<output path>
 * answers from the bucket once a file was moved (?redirect=1: a 5-minute signed URL instead).
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { OutputsStorage } from "../../outputs/outputs-storage.js";

export interface OutputsRouteDeps {
  service: () => OutputsStorage | undefined;
}

const counts = z.object({ dirs: z.number(), files: z.number(), bytes: z.number() });
const scanSchema = z.object({
  storage: z.enum(["local", "bucket"]),
  bucket: z.object({ id: z.string(), name: z.string() }).optional(),
  local: counts.openapi({ description: "On disk, movable now (folders of finished or unknown tasks)" }),
  inUse: counts.openapi({ description: "On disk, in folders of tasks still running: not moved" }),
  keptLocal: counts.openapi({ description: "On disk, in folders whose effective storage (instance → agent → mission → task) is local: moved only with all: true" }),
  inBucket: z.object({ files: z.number(), bytes: z.number() }).openapi({ description: "Already moved (index)" }),
}).openapi("OutputsScan");
const migrationSchema = z.object({
  id: z.string(),
  state: z.enum(["running", "done", "failed", "cancelled"]),
  bucket: z.object({ id: z.string(), name: z.string() }),
  all: z.boolean().openapi({ description: "true: every finished folder; false: only those whose effective storage is bucket" }),
  startedAt: z.string(), finishedAt: z.string().optional(),
  totalFiles: z.number(), totalBytes: z.number(), movedFiles: z.number(), movedBytes: z.number(),
  skippedFiles: z.number(), failedFiles: z.number(),
  current: z.string().optional().openapi({ description: "The output folder (task id) being moved" }),
  errors: z.array(z.object({ path: z.string(), error: z.string() })),
  error: z.string().optional(),
}).openapi("OutputsMigration");
const queueItemSchema = z.object({
  top: z.string().openapi({ description: "The output folder (task id)" }),
  enqueuedAt: z.string(), readyAt: z.string(), attempts: z.number(), lastError: z.string().optional(),
});
const statusSchema = z.object({
  storage: z.enum(["local", "bucket"]),
  settings: z.object({
    storage: z.enum(["local", "bucket"]), bucket: z.string().optional(), prefix: z.string().optional(),
    instance: z.string().optional(), keepLocalMinutes: z.number().optional(),
  }).optional(),
  bucket: z.object({ id: z.string(), name: z.string(), error: z.string().optional() }).optional(),
  queue: z.array(queueItemSchema).openapi({ description: "Finished tasks whose outputs are waiting to move (attempts > 0: failed, retried with a backoff; the files stay on this server)" }),
  held: z.array(z.object({ taskId: z.string(), tops: z.array(z.string()) })).openapi({ description: "Runs holding files restored from the bucket for them (task id → output folders): not moved until the run ends" }),
  migration: migrationSchema.optional(),
}).openapi("OutputsStatus");

const ok = <T extends z.ZodTypeAny>(data: T) => z.object({ ok: z.literal(true), data });
const errorSchema = z.object({ ok: z.literal(false), error: z.string() });
const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ content: { "application/json": { schema } }, description });

export function outputsRoutes(deps: OutputsRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  const need = () => {
    const s = deps.service();
    if (!s) throw Object.assign(new Error("Polpo is not initialized"), { status: 409 });
    return s;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- any Hono context
  const fail = (c: any, err: unknown) => {
    const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : 400;
    return c.json({ ok: false as const, error: err instanceof Error ? err.message : String(err) }, status);
  };

  app.openapi(createRoute({
    method: "get", path: "/storage", tags: ["Outputs"], summary: "Outputs storage status",
    description: "Where task outputs live (settings.outputs: this server's disk, or a bucket of the storage registry), the moves waiting or retried after a failure, and the latest migration.",
    responses: { 200: json(ok(statusSchema), "The status"), 409: json(errorSchema, "Not initialized") },
  }), (async (c: any) => {
    try { return c.json({ ok: true as const, data: await need().status() }, 200); } catch (err) { return fail(c, err); }
  }) as any);

  app.openapi(createRoute({
    method: "post", path: "/retry", tags: ["Outputs"], summary: "Retry queued moves",
    description: "Retry now the moves of finished tasks' outputs that are waiting after a failure (bucket unreachable, keys wrong…). Files are never deleted before their object is verified.",
    responses: { 200: json(ok(statusSchema), "The status after the retry"), 400: json(errorSchema, "Not in bucket mode"), 409: json(errorSchema, "Not initialized") },
  }), (async (c: any) => {
    try {
      const s = need();
      await s.retryNow();
      return c.json({ ok: true as const, data: await s.status() }, 200);
    } catch (err) { return fail(c, err); }
  }) as any);

  app.openapi(createRoute({
    method: "post", path: "/migrate", tags: ["Outputs"], summary: "Migrate existing outputs",
    description: "Move the outputs already on this server to the bucket of settings.outputs. `dryRun` (the default) only counts files and bytes. Otherwise the move starts in the background (poll GET /outputs/migrate): each file is streamed, verified (size and MD5), indexed, and only then deleted locally. Idempotent and resumable: run it again to move what is left. Folders of running tasks are skipped.",
    request: { body: { content: { "application/json": { schema: z.object({
      dryRun: z.boolean().optional().openapi({ description: "Default true: only count" }),
      all: z.boolean().optional().openapi({ description: "true: every finished folder, whatever its effective storage (e.g. to free the disk of old outputs); default: only the folders whose effective storage (instance → agent → mission → task) is bucket" }),
    }) } }, required: false } },
    responses: {
      200: json(ok(scanSchema), "The dry run"),
      202: json(ok(migrationSchema), "The migration started (or the one already running)"),
      400: json(errorSchema, "Not in bucket mode, or the bucket cannot be used"),
      409: json(errorSchema, "Not initialized"),
    },
  }), (async (c: any) => {
    try {
      const s = need();
      const body = await c.req.json().catch(() => ({}));
      const all = body?.all === true;
      if (body?.dryRun === false) return c.json({ ok: true as const, data: await s.startMigration({ all }) }, 202);
      return c.json({ ok: true as const, data: await s.scan({ all }) }, 200);
    } catch (err) { return fail(c, err); }
  }) as any);

  app.openapi(createRoute({
    method: "get", path: "/migrate", tags: ["Outputs"], summary: "Migration progress",
    description: "The running or latest migration of existing outputs (null when none ran).",
    responses: { 200: json(ok(migrationSchema.nullable()), "The migration"), 409: json(errorSchema, "Not initialized") },
  }), (async (c: any) => {
    try { return c.json({ ok: true as const, data: (await need().migrationStatus()) ?? null }, 200); } catch (err) { return fail(c, err); }
  }) as any);

  app.openapi(createRoute({
    method: "post", path: "/migrate/cancel", tags: ["Outputs"], summary: "Cancel the migration",
    description: "Stop the running migration after the file being moved (what moved stays moved; run it again to resume).",
    responses: { 200: json(ok(z.object({ cancelled: z.boolean() })), "Whether a migration was running"), 409: json(errorSchema, "Not initialized") },
  }), (async (c: any) => {
    try { return c.json({ ok: true as const, data: { cancelled: need().cancel() } }, 200); } catch (err) { return fail(c, err); }
  }) as any);

  app.openapi(createRoute({
    method: "post", path: "/repair-updated-at", tags: ["Outputs"], summary: "Repair task dates touched by a move",
    description: "Finished tasks whose outcomes were rewritten by a move before moves kept updatedAt (06/12/2026) look just updated: their updatedAt goes back to the end of their last run. Dry run unless { dryRun: false }.",
    request: { body: { required: false, content: { "application/json": { schema: z.object({ dryRun: z.boolean().optional() }) } } } },
    responses: { 200: json(ok(z.object({ checked: z.number(), repaired: z.array(z.object({ id: z.string(), from: z.string(), to: z.string() })) })), "What was (or would be) repaired"), 409: json(errorSchema, "Not initialized") },
  }), (async (c: any) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const result = await need().repairUpdatedAt({ dryRun: body?.dryRun !== false });
      return c.json({ ok: true as const, data: result }, 200);
    } catch (err) { return fail(c, err); }
  }) as any);

  return app;
}
