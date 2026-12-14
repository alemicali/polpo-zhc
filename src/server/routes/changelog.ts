/**
 * What's new — the same entries the web UI shows on /changelog (src/changelog/entries.ts), for the
 * mobile apps. Mounted at /api/v1/changelog.
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { CHANGELOG, type ChangelogEntry } from "../../changelog/entries.js";

const entrySchema = z.object({
  id: z.string().openapi({ description: "Stable id (remember what the person has seen by it)." }),
  date: z.string().openapi({ description: "YYYY-MM-DD" }),
  publishedAt: z.string().optional().openapi({ description: "ISO datetime the entry went online, when known." }),
  kind: z.enum(["new", "improved", "fixed"]),
  title: z.string(),
  summary: z.string().openapi({ description: "One line." }),
  body: z.string().openapi({ description: "Markdown." }),
  highlight: z.boolean().optional().openapi({ description: "Promoted until seen." }),
  cta: z.object({ label: z.string(), to: z.string().openapi({ description: "A web UI path." }) }).optional(),
}).openapi("ChangelogEntry");

const query = z.object({
  limit: z.coerce.number().int().min(1).max(1000).optional().openapi({ description: "At most this many entries (newest first). Default: all." }),
  since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().openapi({ description: "Only entries dated on or after this day (YYYY-MM-DD)." }),
});

/** Entries newest first, optionally from a day on and capped. */
export function changelogEntries(opts: { limit?: number; since?: string } = {}, entries: ChangelogEntry[] = CHANGELOG): ChangelogEntry[] {
  const sorted = [...entries].sort((a, b) => b.date.localeCompare(a.date)); // stable: written order inside a day
  const filtered = opts.since ? sorted.filter((e) => e.date >= opts.since!) : sorted;
  return opts.limit ? filtered.slice(0, opts.limit) : filtered;
}

export function changelogRoutes(): OpenAPIHono {
  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success) return c.json({ ok: false, error: result.error.issues[0]?.message ?? "Invalid request" }, 400);
    },
  });
  app.openapi(createRoute({
    method: "get", path: "/", tags: ["Changelog"],
    summary: "What's new in Polpo",
    description: "The entries of the web UI's Novità page (newest first): title, one-line summary, Markdown body.",
    request: { query },
    responses: {
      200: { description: "Entries", content: { "application/json": { schema: z.object({
        ok: z.literal(true),
        data: z.object({ entries: z.array(entrySchema), total: z.number().openapi({ description: "All entries, before limit/since." }) }),
      }) } } },
    },
  }), (c) => {
    const q = c.req.valid("query");
    c.header("Cache-Control", "private, max-age=300");
    return c.json({ ok: true as const, data: { entries: changelogEntries(q), total: CHANGELOG.length } }, 200);
  });
  return app;
}
