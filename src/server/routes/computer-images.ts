/**
 * Computer images over REST (/api/v1/computer-images): the registry of ready-made, versioned
 * machine images for computers (src/sandbox/computer-images.ts) — the Polpo runner recipe plus
 * apt / pip / npm packages and extra steps, each with why it is there.
 *
 *   GET    /                               the images (production, latest, draft changes, production's builds) and the providers
 *                                          this instance can build on
 *   POST   /                               create { id, name, description, apt?, pip?, npm?, rootSteps?, userSteps?, publish?, note? }
 *   GET    /{id}                           one image: the draft, its state against production, versions, events, builds
 *   PATCH  /{id}                           change the draft (fields left out stay); publish: true publishes at once
 *   DELETE /{id}                           { confirm: true }: refused while a computer uses it (IN_USE)
 *   GET    /{id}/versions                  versions newest first, production, the draft's state, the events
 *   GET    /{id}/versions/{version}        one version: spec, composed steps, Dockerfile, provider name, builds
 *   GET    /{id}/diff?from&to              what changed (default production → draft): packages added / removed / re-pinned, steps, notes
 *   POST   /{id}/publish                   { bump?, version?, note? }: the draft becomes a version in production
 *   POST   /{id}/rollback                  { to?, note? }: production back to an earlier version
 *   POST   /{id}/restore                   { version, publish?, note? }: a version's spec back into the draft
 *   POST   /{id}/discard                   throw the draft away
 *   GET    /{id}/builds                    the builds per version and provider (?version)
 *   POST   /{id}/builds                    { target, version?, force? }: build a published version on a provider (202, async)
 *
 * Builds use the instance's sandbox providers' keys (vault references), never shown or logged.
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { COMPUTER_IMAGE_TARGETS, type ComputerConfig, type ComputerImageTarget } from "@polpo-ai/core";
import {
  ComputerImageError, computerImageDockerfile, computerImageTargets, computersUsingImage, createComputerImage, deleteComputerImage, diffComputerImage,
  discardComputerImageDraft, getComputerImage, getComputerImageVersion, instanceComputerImageCredentials, listComputerImages, publishComputerImage,
  readBuilds, restoreComputerImageVersion, rollbackComputerImage, saveComputerImageDraft, startComputerImageBuild, type ComputerImageBuildDeps, type ComputerImageChangeOptions,
} from "../../sandbox/computer-images.js";

export interface ComputerImageRouteDeps {
  polpoDir: () => string;
  /** The computers (an image they use cannot be deleted). */
  computers: () => ComputerConfig[];
  /** Who makes the request ("person:<email>", "polpo", "mcp:<client>"). */
  author?: (c: Context) => string;
  /** Builders and credentials (tests inject fakes; default: the instance's sandbox providers). */
  builds?: Partial<ComputerImageBuildDeps>;
  /** The providers this instance can build on (default: from its sandbox providers' settings). */
  targets?: () => ReturnType<typeof computerImageTargets>;
}

// ── Schemas (OpenAPI) ─────────────────────────────────────────────────

const packageSchema = z.object({
  name: z.string().openapi({ description: "The package, optionally pinned: apt name=version, pip name==version, npm name@version", example: "ffmpeg" }),
  why: z.string().openapi({ description: "Why it is in the image", example: "Agents cut and convert videos" }),
}).openapi("ComputerImagePackage");
const stepSchema = z.object({
  run: z.string().openapi({ description: "A shell command", example: "curl -fsSL https://deno.land/install.sh | sh" }),
  why: z.string().openapi({ description: "Why it is in the image" }),
}).openapi("ComputerImageStep");
const specShape = {
  name: z.string().openapi({ description: "Display name", example: "Python data" }),
  description: z.string().openapi({ description: "What the image is for", example: "Data analysis: pandas, Jupyter and DuckDB preinstalled" }),
  apt: z.array(packageSchema).nullable().optional().openapi({ description: "Debian packages (apt-get install)" }),
  pip: z.array(packageSchema).nullable().optional().openapi({ description: "Python packages (pip install, system-wide)" }),
  npm: z.array(packageSchema).nullable().optional().openapi({ description: "Global npm packages (npm install -g)" }),
  rootSteps: z.array(stepSchema).nullable().optional().openapi({ description: "Extra shell steps as root, after the packages" }),
  userSteps: z.array(stepSchema).nullable().optional().openapi({ description: "Extra shell steps as the user commands run as (E2B: user; Daytona: root)" }),
};
const changeShape = {
  publish: z.boolean().optional().openapi({ description: "Publish at once as a new version in production (default: leave it in the draft)" }),
  note: z.string().optional().openapi({ description: "Release note (with publish)" }),
  bump: z.enum(["major", "minor", "patch"]).optional().openapi({ description: "With publish: how to number the version (default: suggested)" }),
  version: z.string().optional().openapi({ description: "With publish: an explicit version above the latest" }),
};
const targetSchema = z.enum(COMPUTER_IMAGE_TARGETS as [ComputerImageTarget, ...ComputerImageTarget[]]).openapi({ description: "daytona-v2 (an image), daytona-v0 (a snapshot) or e2b (a template)" });

const errorSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() });
const okAny = z.object({ ok: z.literal(true), data: z.any() });
const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ content: { "application/json": { schema } }, required: false });
const idParam = z.object({ id: z.string().openapi({ param: { name: "id", in: "path" }, example: "python-data" }) });
const TAGS = ["Computer images"];

export function computerImageRoutes(deps: ComputerImageRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  const authorOf = (c: Context) => deps.author?.(c) ?? "person:dashboard";
  const buildDeps = (): ComputerImageBuildDeps => ({ credentials: deps.builds?.credentials ?? instanceComputerImageCredentials, ...(deps.builds?.builders ? { builders: deps.builds.builders } : {}) });
  const targets = () => (deps.targets ?? computerImageTargets)();
  const guard = async (c: Context, fn: () => Response | Promise<Response>): Promise<Response> => {
    try { return await fn(); } catch (err) {
      if (err instanceof ComputerImageError) {
        const status = err.code === "INVALID" || err.code === "NO_CHANGES" ? 400 : err.code === "CONFLICT" || err.code === "UNAVAILABLE" ? 409 : 404;
        return c.json({ ok: false as const, error: err.message, code: err.code === "UNAVAILABLE" ? "PROVIDER_UNAVAILABLE" : err.code }, status);
      }
      throw err;
    }
  };
  const readBody = async (c: Context) => (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const changeOpts = (c: Context, b: Record<string, unknown>): ComputerImageChangeOptions => ({
    actor: authorOf(c), publish: b.publish === true,
    ...(typeof b.note === "string" ? { note: b.note } : {}),
    ...(b.bump === "major" || b.bump === "minor" || b.bump === "patch" ? { bump: b.bump as "major" | "minor" | "patch" } : {}),
    ...(typeof b.version === "string" && b.version ? { version: b.version } : {}),
  });
  const specOf = (b: Record<string, unknown>) => Object.fromEntries(Object.entries(b).filter(([k]) => k in specShape));

  app.openapi(createRoute({
    method: "get", path: "/", tags: TAGS,
    summary: "List computer images",
    description: "The registry: each image with its name, what it is for, the production version (what computers without a pinned version get), "
      + "the latest version, whether the draft has unpublished changes, and production's build status per provider. `targets`: the providers "
      + "this instance can build on (its sandbox providers: Daytona v2 or v0, E2B), with why not when it cannot.",
    responses: { 200: json(okAny, "The images") },
  }), (c) => c.json({ ok: true as const, data: { images: listComputerImages(deps.polpoDir()), targets: targets() } }, 200));

  app.openapi(createRoute({
    method: "post", path: "/", tags: TAGS,
    summary: "Create a computer image",
    description: "A new image: its draft (published as 1.0.0 at once with publish: true). It always includes the Polpo runner recipe (Chrome, the desktop, "
      + "rclone, Tailscale, node, pnpm…); its layers add apt, pip and global npm packages and extra shell steps. Every package and step needs `why`.",
    request: { body: body(z.object({ id: z.string().openapi({ description: "Slug (lowercase letters, digits and -, up to 32)", example: "python-data" }), ...specShape, ...changeShape })) },
    responses: { 201: json(okAny, "Created"), 400: json(errorSchema, "Invalid"), 409: json(errorSchema, "It exists") },
  }), (async (c: Context) => guard(c, async () => {
    const b = await readBody(c);
    const id = typeof b.id === "string" ? b.id.trim() : "";
    return c.json({ ok: true as const, data: createComputerImage(deps.polpoDir(), id, specOf(b), changeOpts(c, b)) }, 201);
  })) as never);

  app.openapi(createRoute({
    method: "get", path: "/{id}", tags: TAGS,
    summary: "Get a computer image",
    description: "The draft (name, description, layers with their notes), its state against production (changes in short, suggested bump, next version, "
      + "stale after a rollback), the versions newest first, the lifecycle events and the builds per version and provider.",
    request: { params: idParam },
    responses: { 200: json(okAny, "The image"), 404: json(errorSchema, "No such image") },
  }), (async (c: Context) => guard(c, () => c.json({ ok: true as const, data: getComputerImage(deps.polpoDir(), c.req.param("id")!) }, 200))) as never);

  app.openapi(createRoute({
    method: "patch", path: "/{id}", tags: TAGS,
    summary: "Change a computer image's draft",
    description: "Fields left out stay as they are; a list given replaces that list (null empties it). The change stays in the draft until it is published "
      + "(publish: true publishes at once). Computers keep the version they run until a new machine (reset).",
    request: { params: idParam, body: body(z.object({ ...specShape, name: specShape.name.optional(), description: specShape.description.optional(), ...changeShape })) },
    responses: { 200: json(okAny, "The image"), 400: json(errorSchema, "Invalid"), 404: json(errorSchema, "No such image") },
  }), (async (c: Context) => guard(c, async () => {
    const b = await readBody(c);
    return c.json({ ok: true as const, data: saveComputerImageDraft(deps.polpoDir(), c.req.param("id")!, specOf(b), changeOpts(c, b)) }, 200);
  })) as never);

  app.openapi(createRoute({
    method: "delete", path: "/{id}", tags: TAGS,
    summary: "Delete a computer image",
    description: "Deletes the image and its history (needs confirm: true). Refused (409 IN_USE) while a computer references it. The images already built "
      + "at the providers stay there (delete them in the provider's dashboard).",
    request: { params: idParam, body: body(z.object({ confirm: z.boolean().optional() })) },
    responses: { 200: json(okAny, "Deleted"), 400: json(errorSchema, "Confirm required"), 404: json(errorSchema, "No such image"), 409: json(errorSchema, "In use") },
  }), (async (c: Context) => guard(c, async () => {
    const id = c.req.param("id")!;
    const b = await readBody(c);
    if (b.confirm !== true && c.req.query("confirm") !== "true") return c.json({ ok: false as const, error: `Deleting image "${id}" deletes its versions and history: send { "confirm": true }`, code: "CONFIRM_REQUIRED" }, 400);
    getComputerImage(deps.polpoDir(), id);
    const users = computersUsingImage(id, deps.computers());
    if (users.length) return c.json({ ok: false as const, error: `Image "${id}" is used by computer${users.length > 1 ? "s" : ""} ${users.join(", ")}: give ${users.length > 1 ? "them" : "it"} another image first`, code: "IN_USE" }, 409);
    deleteComputerImage(deps.polpoDir(), id);
    return c.json({ ok: true as const, data: { deleted: id } }, 200);
  })) as never);

  app.openapi(createRoute({
    method: "get", path: "/{id}/versions", tags: TAGS,
    summary: "A computer image's versions",
    description: "The versions newest first (semver, date, author, release note, the version it was edited from, the runner base, counts per layer), "
      + "`production`, the draft's `state` and the `events` (created, publish, rollback, restore, discard: who, when, from → to, note).",
    request: { params: idParam },
    responses: { 200: json(okAny, "The versions"), 404: json(errorSchema, "No such image") },
  }), (async (c: Context) => guard(c, () => {
    const v = getComputerImage(deps.polpoDir(), c.req.param("id")!);
    return c.json({ ok: true as const, data: { id: v.id, versions: v.versions, ...(v.state.production ? { production: v.state.production.semver } : {}), ...(v.state.latest ? { latest: v.state.latest } : {}), state: v.state, events: v.events } }, 200);
  })) as never);

  app.openapi(createRoute({
    method: "get", path: "/{id}/versions/{version}", tags: TAGS,
    summary: "One version of a computer image",
    description: "Its spec (layers with their notes), the composed steps every provider builds (runner base + layers), the equivalent Dockerfile, "
      + "its provider-side name (the same on Daytona v2, Daytona v0 and E2B) and its builds. `version`: a semver, production or latest.",
    request: { params: idParam.extend({ version: z.string().openapi({ param: { name: "version", in: "path" }, example: "1.2.0" }) }) },
    responses: { 200: json(okAny, "The version"), 404: json(errorSchema, "No such image or version") },
  }), (async (c: Context) => guard(c, () => {
    const id = c.req.param("id")!;
    const v = getComputerImageVersion(deps.polpoDir(), id, c.req.param("version")!);
    return c.json({ ok: true as const, data: { ...v, dockerfile: computerImageDockerfile(v, id) } }, 200);
  })) as never);

  app.openapi(createRoute({
    method: "get", path: "/{id}/diff", tags: TAGS,
    summary: "Diff two versions of a computer image",
    description: "What changed from `from` to `to` (each a version, draft, production or latest; default production → draft): name and description, "
      + "per layer the packages added, removed and changed (a new version pin, a new note) and the steps added, removed or with a new note; "
      + "`text` says it in plain words.",
    request: { params: idParam, query: z.object({ from: z.string().optional(), to: z.string().optional() }) },
    responses: { 200: json(okAny, "The diff"), 404: json(errorSchema, "No such image or version") },
  }), (async (c: Context) => guard(c, () => {
    const id = c.req.param("id")!;
    const view = getComputerImage(deps.polpoDir(), id);
    const from = c.req.query("from") || (view.state.production ? "production" : "draft");
    const to = c.req.query("to") || "draft";
    return c.json({ ok: true as const, data: diffComputerImage(deps.polpoDir(), id, from, to) }, 200);
  })) as never);

  app.openapi(createRoute({
    method: "post", path: "/{id}/publish", tags: TAGS,
    summary: "Publish a computer image's draft",
    description: "The draft becomes a new immutable version (its spec and composed steps) and production points at it: computers without a pinned version "
      + "get it on their next new machine. The number: the latest bumped by `bump` (default suggested: major when packages or steps are removed, minor when "
      + "added or re-pinned, patch for notes) or `version`. 400 NO_CHANGES when the draft equals production. Build it on the providers next.",
    request: { params: idParam, body: body(z.object({ bump: changeShape.bump, version: changeShape.version, note: changeShape.note })) },
    responses: { 200: json(okAny, "Published"), 400: json(errorSchema, "No changes or invalid"), 404: json(errorSchema, "No such image"), 409: json(errorSchema, "Version not above the latest") },
  }), (async (c: Context) => guard(c, async () => {
    const id = c.req.param("id")!;
    const b = await readBody(c);
    const version = publishComputerImage(deps.polpoDir(), id, changeOpts(c, b));
    return c.json({ ok: true as const, data: { version, image: getComputerImage(deps.polpoDir(), id) } }, 200);
  })) as never);

  app.openapi(createRoute({
    method: "post", path: "/{id}/rollback", tags: TAGS,
    summary: "Roll a computer image back",
    description: "Production points back at an earlier version (`to`, default the one before): computers without a pinned version get it on their next new "
      + "machine. A draft without changes follows; a pending draft is kept (stale).",
    request: { params: idParam, body: body(z.object({ to: z.string().optional(), note: z.string().optional() })) },
    responses: { 200: json(okAny, "Rolled back"), 400: json(errorSchema, "Already there"), 404: json(errorSchema, "No such image or version") },
  }), (async (c: Context) => guard(c, async () => {
    const id = c.req.param("id")!;
    const b = await readBody(c);
    const r = rollbackComputerImage(deps.polpoDir(), id, { actor: authorOf(c), ...(typeof b.to === "string" && b.to ? { to: b.to } : {}), ...(typeof b.note === "string" ? { note: b.note } : {}) });
    return c.json({ ok: true as const, data: { ...r, image: getComputerImage(deps.polpoDir(), id) } }, 200);
  })) as never);

  app.openapi(createRoute({
    method: "post", path: "/{id}/restore", tags: TAGS,
    summary: "Restore a version of a computer image",
    description: "Puts a version's spec back into the draft (publish: true publishes it at once as a new version).",
    request: { params: idParam, body: body(z.object({ version: z.string(), publish: z.boolean().optional(), note: z.string().optional() })) },
    responses: { 200: json(okAny, "Restored"), 404: json(errorSchema, "No such image or version") },
  }), (async (c: Context) => guard(c, async () => {
    const b = await readBody(c);
    if (typeof b.version !== "string" || !b.version) return c.json({ ok: false as const, error: "Send { version }", code: "VALIDATION_ERROR" }, 400);
    return c.json({ ok: true as const, data: restoreComputerImageVersion(deps.polpoDir(), c.req.param("id")!, b.version, changeOpts(c, b)) }, 200);
  })) as never);

  app.openapi(createRoute({
    method: "post", path: "/{id}/discard", tags: TAGS,
    summary: "Discard a computer image's draft",
    description: "The draft becomes production's spec again. `discarded: false` when there was nothing to discard.",
    request: { params: idParam },
    responses: { 200: json(okAny, "Discarded"), 404: json(errorSchema, "No such image"), 409: json(errorSchema, "Nothing published") },
  }), (async (c: Context) => guard(c, () => {
    const id = c.req.param("id")!;
    const discarded = discardComputerImageDraft(deps.polpoDir(), id, authorOf(c));
    return c.json({ ok: true as const, data: { discarded, image: getComputerImage(deps.polpoDir(), id) } }, 200);
  })) as never);

  app.openapi(createRoute({
    method: "get", path: "/{id}/builds", tags: TAGS,
    summary: "A computer image's builds",
    description: "The latest build per version and provider, newest first: status (queued, building, ready, failed), when it was queued, started and "
      + "finished, who asked, the provider-side name, the last lines of its log and the error. `?version` filters one version.",
    request: { params: idParam, query: z.object({ version: z.string().optional() }) },
    responses: { 200: json(okAny, "The builds"), 404: json(errorSchema, "No such image") },
  }), (async (c: Context) => guard(c, () => {
    const id = c.req.param("id")!;
    getComputerImage(deps.polpoDir(), id);
    const version = c.req.query("version");
    const builds = readBuilds(deps.polpoDir(), id).filter((b) => !version || b.version === version.replace(/^v/, ""));
    return c.json({ ok: true as const, data: { builds, targets: targets() } }, 200);
  })) as never);

  app.openapi(createRoute({
    method: "post", path: "/{id}/builds", tags: TAGS,
    summary: "Build a computer image version on a provider",
    description: "Builds a published version (default: production) on daytona-v2 (an image), daytona-v0 (a snapshot) or e2b (a template), with the "
      + "instance's provider key. Asynchronous: answers 202 with the build (queued); follow it with GET /{id}/builds or computer-image:changed events. "
      + "Idempotent: an image the provider already has is kept (force: true rebuilds it). 409 PROVIDER_UNAVAILABLE when this instance cannot build there.",
    request: { params: idParam, body: body(z.object({ target: targetSchema, version: z.string().optional(), force: z.boolean().optional() })) },
    responses: { 202: json(okAny, "Queued"), 400: json(errorSchema, "Invalid"), 404: json(errorSchema, "No such image or version"), 409: json(errorSchema, "Provider unavailable") },
  }), (async (c: Context) => guard(c, async () => {
    const id = c.req.param("id")!;
    const b = await readBody(c);
    const target = b.target as ComputerImageTarget;
    if (!COMPUTER_IMAGE_TARGETS.includes(target)) return c.json({ ok: false as const, error: `target must be one of ${COMPUTER_IMAGE_TARGETS.join(", ")}`, code: "VALIDATION_ERROR" }, 400);
    const version = typeof b.version === "string" && b.version ? b.version : "production";
    const build = await startComputerImageBuild(deps.polpoDir(), id, version, target, buildDeps(), { actor: authorOf(c), force: b.force === true });
    return c.json({ ok: true as const, data: build }, 202);
  })) as never);

  return app;
}
