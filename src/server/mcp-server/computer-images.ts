/**
 * Computer images: the registry of ready-made, versioned machine images for computers (the Polpo
 * runner recipe plus apt / pip / npm packages and extra steps, each with why it is there), so agents
 * stop reinstalling the same tools on every new machine. List and read them, change the draft,
 * publish (bump + note), versions, diff, rollback and restore, build a version on a provider
 * (Daytona v2, Daytona v0, E2B) and follow the build. A computer uses one with polpo_computer_save
 * imageRef. Changes and builds need polpo:computers (builds cost money at the provider).
 */
import { z } from "zod";
import { DESTRUCTIVE, READ, UPDATE, apiError, apiGet, apiSend, confirmParam, enc, fail, looseObject, ok, type McpDeps, type Register } from "./kit.js";

type Version = { version: number; semver: string; createdAt: string; author: string; note?: string; bump?: string; previous?: string; restoredFrom?: string; base: string; counts: Record<string, number> };
type Build = { image: string; version: string; target: string; providerName: string; status: string; queuedAt: string; startedAt?: string; finishedAt?: string; durationMs?: number; by: string; log: string[]; error?: string; attempts: number };
type Pkg = { name: string; why: string };
type Step = { run: string; why: string };
type Spec = { name: string; description: string; apt: Pkg[]; pip: Pkg[]; npm: Pkg[]; rootSteps: Step[]; userSteps: Step[] };
type State = { production?: Version; latest?: string; hasChanges: boolean; summary?: string; suggestedBump?: string; nextVersion?: string; stale?: boolean };
type ImageView = { id: string; draft: Spec; state: State; versions: Version[]; events: Array<{ action: string; from?: string; to?: string; actor: string; at: string; note?: string }>; builds: Build[] };
type Summary = { id: string; name: string; description: string; production?: string; latest?: string; versions: number; hasChanges: boolean; builds: Record<string, string> };
type Target = { target: string; label: string; field: string; available: boolean; reason?: string };

const TARGETS = ["daytona-v2", "daytona-v0", "e2b"] as const;
const TARGET_LABEL: Record<string, string> = { "daytona-v2": "Daytona v2", "daytona-v0": "Daytona v0", e2b: "E2B" };

const pkg = z.object({
  name: z.string().min(1).describe("The package, optionally pinned (apt name=version, pip name==version, npm name@version)"),
  why: z.string().min(1).describe("Why it is in the image, in a line"),
});
const step = z.object({ run: z.string().min(1).describe("A shell command"), why: z.string().min(1).describe("Why it is in the image, in a line") });
const imageItem = z.object({ id: z.string(), name: z.string() }).passthrough();

const notFound = (id: string) => fail(`There is no computer image "${id}". List them with polpo_computer_images_list.`);

const buildLine = (b: Build) => `${TARGET_LABEL[b.target] ?? b.target} ${b.version}: ${b.status}${b.finishedAt ? ` at ${b.finishedAt}` : b.startedAt ? ` since ${b.startedAt}` : ` (queued ${b.queuedAt})`}`
  + `${b.durationMs !== undefined ? `, ${Math.round(b.durationMs / 1000)} s` : ""} → ${b.providerName}${b.error ? ` — ${b.error}` : ""}`;

const summaryLine = (s: Summary) => {
  const builds = Object.entries(s.builds).map(([t, st]) => `${TARGET_LABEL[t] ?? t} ${st}`).join(", ");
  return `- ${s.id} "${s.name}": ${s.production ? `production ${s.production}` : "not published yet"}${s.latest && s.latest !== s.production ? ` (latest ${s.latest})` : ""}`
    + `${s.hasChanges ? ", draft has changes" : ""}${builds ? ` · built: ${builds}` : s.production ? " · not built yet" : ""} — ${s.description}`;
};

function specLines(spec: Spec): string[] {
  const lines = [`${spec.name}: ${spec.description}`, "Always included: the Polpo runner recipe (Google Chrome, the XFCE desktop, rclone, mountpoint-s3, Tailscale, node 22, pnpm, python3, git, agent-browser)."];
  for (const l of ["apt", "pip", "npm"] as const) if (spec[l].length) lines.push(`${l}:`, ...spec[l].map((p) => `  - ${p.name} — ${p.why}`));
  if (spec.rootSteps.length) lines.push("Steps as root:", ...spec.rootSteps.map((s) => `  - ${s.run} — ${s.why}`));
  if (spec.userSteps.length) lines.push("Steps as the user:", ...spec.userSteps.map((s) => `  - ${s.run} — ${s.why}`));
  return lines;
}

const versionLine = (v: Version, production?: string) => `- ${v.semver}${v.semver === production ? " (production)" : ""} · ${v.createdAt} · ${v.author}${v.note ? ` — ${v.note}` : ""}`
  + `${v.restoredFrom ? ` (restored ${v.restoredFrom})` : ""} · apt ${v.counts.apt ?? 0}, pip ${v.counts.pip ?? 0}, npm ${v.counts.npm ?? 0}, steps ${(v.counts.rootSteps ?? 0) + (v.counts.userSteps ?? 0)} · base ${v.base}`;

const stateLine = (id: string, s: State) => s.hasChanges
  ? `Draft of ${id}: ${s.summary ?? "unpublished changes"}${s.nextVersion ? ` → would publish ${s.nextVersion}${s.suggestedBump ? ` (${s.suggestedBump})` : ""}` : ""}${s.stale ? ". Production was rolled back since this draft started" : ""}.`
  : `Draft of ${id}: no changes against production${s.production ? ` ${s.production.semver}` : ""}.`;

export function registerComputerImageTools(tool: Register, deps: McpDeps): void {
  tool("computers", "polpo_computer_images_list", {
    title: "List computer images",
    description: "The computer images: ready-made, versioned machine images (the Polpo runner recipe plus packages and steps, each with why) a computer "
      + "can be created from, so agents do not reinstall the same tools on every new machine. Each with what it is for, production version, draft changes "
      + "and production's builds per provider; and the providers this instance can build on.",
    inputSchema: {},
    outputSchema: { items: z.array(imageItem), targets: z.array(looseObject) },
    annotations: READ,
  }, async () => {
    const r = await apiGet(deps, "/computer-images");
    if (!r.ok) return apiError(r, "Listing computer images");
    const d = r.data as { images: Summary[]; targets: Target[] };
    const lines = d.images.length ? d.images.map(summaryLine) : ["No computer images yet: create one with polpo_computer_image_save."];
    lines.push(`Can build on: ${d.targets.map((t) => `${t.label}${t.available ? "" : ` (no: ${t.reason})`}`).join("; ")}`);
    return ok(lines.join("\n"), { items: d.images, targets: d.targets });
  });

  tool("computers", "polpo_computer_image_get", {
    title: "Get a computer image",
    description: "One computer image: its draft (name, what it is for, apt / pip / npm packages and steps with why each is there), the draft's state "
      + "against production (what changed, suggested bump, next version), its versions and builds. With version (a semver, production or latest): that "
      + "version in full — its spec, the composed steps every provider builds, the equivalent Dockerfile and its provider-side name.",
    inputSchema: {
      id: z.string().min(1).describe("The image's id (polpo_computer_images_list)"),
      version: z.string().optional().describe("A version (1.2.0, production, latest): that version in full instead of the draft"),
    },
    outputSchema: { image: looseObject },
    annotations: READ,
  }, async ({ id, version }) => {
    if (version) {
      const r = await apiGet(deps, `/computer-images/${enc(id)}/versions/${enc(version)}`);
      if (!r.ok) return r.status === 404 ? fail(`${r.error}. See polpo_computer_image_versions.`) : apiError(r, `Reading ${id} ${version}`);
      const v = r.data as Version & { spec: Spec; providerName: string; builds: Build[]; dockerfile: string };
      const lines = [`${id} ${v.semver} (published ${v.createdAt} by ${v.author}${v.note ? ` — ${v.note}` : ""}), provider name ${v.providerName}, base ${v.base}`, ...specLines(v.spec)];
      lines.push(v.builds.length ? `Builds: ${v.builds.map(buildLine).join("; ")}` : "Not built on any provider yet (polpo_computer_image_build).");
      lines.push("Dockerfile:", v.dockerfile);
      return ok(lines.join("\n"), { image: v as unknown as Record<string, unknown> });
    }
    const r = await apiGet(deps, `/computer-images/${enc(id)}`);
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Reading computer image ${id}`);
    const v = r.data as ImageView;
    const prod = v.state.production?.semver;
    const lines = [`${id}: ${prod ? `production ${prod}` : "not published yet"}${v.state.latest && v.state.latest !== prod ? `, latest ${v.state.latest}` : ""}`, ...specLines(v.draft), stateLine(id, v.state)];
    if (v.versions.length) lines.push(`Versions: ${v.versions.slice(0, 8).map((x) => x.semver).join(", ")}${v.versions.length > 8 ? "…" : ""}`);
    if (v.builds.length) lines.push("Builds:", ...v.builds.slice(0, 9).map((b) => `- ${buildLine(b)}`));
    return ok(lines.join("\n"), { image: v as unknown as Record<string, unknown> });
  });

  tool("computers", "polpo_computer_image_save", {
    title: "Create or change a computer image",
    description: "Create a computer image or change its draft. An image is the Polpo runner recipe (always included: Chrome, the desktop, rclone, Tailscale, "
      + "node, pnpm…) plus its layers: apt, pip and global npm packages and extra shell steps (as root, as the user). Every package and step needs why "
      + "(one line: why it is in the image). Fields left out stay as they are; a list given replaces that list. Changes stay in the draft until published "
      + "(publish: true here, or polpo_computer_image_publish); discard: true throws the draft away. Then build the version on the computer's provider "
      + "(polpo_computer_image_build) and point a computer at it (polpo_computer_save imageRef).",
    inputSchema: {
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "lowercase letters, digits and -, up to 32").describe("Slug, e.g. python-data"),
      name: z.string().optional().describe("Display name (needed to create)"),
      description: z.string().optional().describe("What the image is for (needed to create)"),
      apt: z.array(pkg).nullable().optional().describe("Debian packages (apt-get install)"),
      pip: z.array(pkg).nullable().optional().describe("Python packages (pip install, system-wide)"),
      npm: z.array(pkg).nullable().optional().describe("Global npm packages (npm install -g)"),
      rootSteps: z.array(step).nullable().optional().describe("Extra shell steps as root, after the packages"),
      userSteps: z.array(step).nullable().optional().describe("Extra shell steps as the user commands run as (E2B: user; Daytona: root)"),
      publish: z.boolean().optional().describe("Publish at once as a new version in production"),
      note: z.string().optional().describe("Release note (with publish)"),
      bump: z.enum(["major", "minor", "patch"]).optional().describe("With publish: how to number it (default: suggested)"),
      discard: z.boolean().optional().describe("Throw the draft away (it becomes production's spec again); nothing else is changed"),
    },
    outputSchema: { image: looseObject, created: z.boolean() },
    annotations: UPDATE,
  }, async ({ id, discard, ...fields }) => {
    if (discard) {
      const r = await apiSend(deps, "POST", `/computer-images/${enc(id)}/discard`);
      if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Discarding the draft of ${id}`);
      const d = r.data as { discarded: boolean; image: ImageView };
      return ok(d.discarded ? `Discarded the draft of ${id}: it is production's spec again.` : `${id} had no draft changes.`, { image: d.image as unknown as Record<string, unknown>, created: false });
    }
    const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    const cur = await apiGet(deps, `/computer-images/${enc(id)}`);
    if (cur.ok) {
      if (!Object.keys(body).length) return fail("Nothing to change: give at least one field.");
      const r = await apiSend(deps, "PATCH", `/computer-images/${enc(id)}`, body);
      if (!r.ok) return apiError(r, `Changing computer image ${id}`);
      const v = r.data as ImageView;
      return ok(`${fields.publish ? `Published ${id} ${v.state.production?.semver ?? ""}` : `Saved the draft of ${id}`}.\n${stateLine(id, v.state)}`, { image: v as unknown as Record<string, unknown>, created: false });
    }
    if (cur.status !== 404) return apiError(cur, `Reading computer image ${id}`);
    if (!fields.name || !fields.description) return fail(`There is no computer image "${id}" yet: give name and description (what it is for) to create it.`);
    const r = await apiSend(deps, "POST", "/computer-images", { id, ...body });
    if (!r.ok) return apiError(r, `Creating computer image ${id}`);
    const v = r.data as ImageView;
    return ok(`Created computer image ${id}${v.state.production ? ` and published ${v.state.production.semver}` : " (a draft: publish it with polpo_computer_image_publish)"}.\n${specLines(v.draft).join("\n")}`,
      { image: v as unknown as Record<string, unknown>, created: true });
  });

  tool("computers", "polpo_computer_image_publish", {
    title: "Publish a computer image",
    description: "The draft becomes a new immutable version (its packages, steps and the composed recipe) and production points at it: computers without a "
      + "pinned version get it on their next new machine. Number: the latest bumped by bump (default suggested: major when packages or steps are removed, "
      + "minor when added or re-pinned, patch for notes) or an explicit version. Build it next (polpo_computer_image_build).",
    inputSchema: {
      id: z.string().min(1).describe("The image's id"),
      bump: z.enum(["major", "minor", "patch"]).optional().describe("How to number the version (default: suggested)"),
      version: z.string().optional().describe("An explicit version above the latest, e.g. 2.0.0"),
      note: z.string().optional().describe("Release note: what changed and why"),
    },
    outputSchema: { version: looseObject },
    annotations: UPDATE,
  }, async ({ id, ...b }) => {
    const r = await apiSend(deps, "POST", `/computer-images/${enc(id)}/publish`, b);
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Publishing ${id}`);
    const d = r.data as { version: Version; image: ImageView };
    return ok(`Published ${id} ${d.version.semver}${d.version.previous ? ` (from ${d.version.previous})` : ""}: it is production now. Build it on the computers' provider with polpo_computer_image_build.`,
      { version: d.version as unknown as Record<string, unknown> });
  });

  tool("computers", "polpo_computer_image_versions", {
    title: "A computer image's versions",
    description: "The versions of a computer image, newest first (semver, date, author, release note, counts per layer, runner base), which one is in "
      + "production, the draft's state and the history (publishes, rollbacks, restores, discards: who, when, from → to).",
    inputSchema: { id: z.string().min(1).describe("The image's id") },
    outputSchema: { versions: z.array(looseObject), production: z.string().optional(), events: z.array(looseObject) },
    annotations: READ,
  }, async ({ id }) => {
    const r = await apiGet(deps, `/computer-images/${enc(id)}/versions`);
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Versions of ${id}`);
    const d = r.data as { versions: Version[]; production?: string; state: State; events: ImageView["events"] };
    const lines = [d.versions.length ? `Versions of ${id}:` : `${id} has no published version yet.`, ...d.versions.map((v) => versionLine(v, d.production)), stateLine(id, d.state)];
    const recent = d.events.slice(-8).reverse();
    if (recent.length) lines.push("History:", ...recent.map((e) => `- ${e.at} ${e.action}${e.from ? ` ${e.from} →` : ""}${e.to ? ` ${e.to}` : ""} by ${e.actor}${e.note ? ` — ${e.note}` : ""}`));
    return ok(lines.join("\n"), { versions: d.versions as unknown as Record<string, unknown>[], ...(d.production ? { production: d.production } : {}), events: d.events as unknown as Record<string, unknown>[] });
  });

  tool("computers", "polpo_computer_image_diff", {
    title: "Diff two versions of a computer image",
    description: "What changed between two sides of a computer image (each a version, draft, production or latest; default production → draft): name and "
      + "description, packages added, removed or re-pinned and notes changed, per layer (apt, pip, npm), and steps added, removed or with a new note.",
    inputSchema: {
      id: z.string().min(1).describe("The image's id"),
      from: z.string().optional().describe("Default production"),
      to: z.string().optional().describe("Default draft"),
    },
    outputSchema: { diff: looseObject },
    annotations: READ,
  }, async ({ id, from, to }) => {
    const q = new URLSearchParams({ ...(from ? { from } : {}), ...(to ? { to } : {}) });
    const r = await apiGet(deps, `/computer-images/${enc(id)}/diff${q.size ? `?${q}` : ""}`);
    if (!r.ok) return r.status === 404 ? fail(`${r.error}.`) : apiError(r, `Diff of ${id}`);
    const d = r.data as { text: string };
    return ok(d.text, { diff: d as unknown as Record<string, unknown> });
  });

  tool("computers", "polpo_computer_image_rollback", {
    title: "Roll back or restore a computer image",
    description: "rollback (default): production points back at an earlier version (to, default the one before): computers without a pinned version get it "
      + "on their next new machine. restore: put a version's spec back into the draft (publish: true publishes it at once as a new version).",
    inputSchema: {
      id: z.string().min(1).describe("The image's id"),
      action: z.enum(["rollback", "restore"]).optional().describe("rollback (default) or restore"),
      to: z.string().optional().describe("rollback: the version to go back to; restore: the version to restore (needed)"),
      publish: z.boolean().optional().describe("restore: publish it at once"),
      note: z.string().optional().describe("Why"),
    },
    outputSchema: { image: looseObject },
    annotations: UPDATE,
  }, async ({ id, action = "rollback", to, publish, note }) => {
    if (action === "restore") {
      if (!to) return fail("Say which version to restore (to).");
      const r = await apiSend(deps, "POST", `/computer-images/${enc(id)}/restore`, { version: to, ...(publish ? { publish: true } : {}), ...(note ? { note } : {}) });
      if (!r.ok) return r.status === 404 ? fail(`${r.error}.`) : apiError(r, `Restoring ${id} ${to}`);
      const d = r.data as { restored: Version; published?: Version; image: ImageView };
      return ok(d.published ? `Restored ${d.restored.semver} and published it as ${d.published.semver}.` : `Restored ${d.restored.semver} into the draft of ${id}: publish it to make it production.`, { image: d.image as unknown as Record<string, unknown> });
    }
    const r = await apiSend(deps, "POST", `/computer-images/${enc(id)}/rollback`, { ...(to ? { to } : {}), ...(note ? { note } : {}) });
    if (!r.ok) return r.status === 404 ? fail(`${r.error}.`) : apiError(r, `Rolling ${id} back`);
    const d = r.data as { from?: string; to: Version; draftReset: boolean; image: ImageView };
    return ok(`Rolled ${id} back${d.from ? ` from ${d.from}` : ""} to ${d.to.semver}.${d.draftReset ? "" : " The pending draft was kept (it started from the newer version)."}`, { image: d.image as unknown as Record<string, unknown> });
  });

  tool("computers", "polpo_computer_image_build", {
    title: "Build a computer image",
    description: "Build a published version of a computer image (default production) on a provider: daytona-v2 (an image), daytona-v0 (a snapshot) or e2b "
      + "(a template), with this instance's provider key. It runs in the background (minutes): the answer is the queued build; follow it with "
      + "polpo_computer_image_builds. Idempotent (an image the provider already has is kept; force: true rebuilds it). It costs money at the provider: ask first.",
    inputSchema: {
      id: z.string().min(1).describe("The image's id"),
      target: z.enum(TARGETS).describe("Where: daytona-v2, daytona-v0 or e2b (the computer's provider)"),
      version: z.string().optional().describe("A published version (default production)"),
      force: z.boolean().optional().describe("Rebuild even if the provider already has it"),
    },
    outputSchema: { build: looseObject },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ id, target, version, force }) => {
    const r = await apiSend(deps, "POST", `/computer-images/${enc(id)}/builds`, { target, ...(version ? { version } : {}), ...(force ? { force: true } : {}) });
    if (!r.ok) return r.status === 404 ? fail(`${r.error}.`) : apiError(r, `Building ${id} on ${TARGET_LABEL[target]}`);
    const b = r.data as Build;
    return ok(`Build of ${id} ${b.version} on ${TARGET_LABEL[target]} ${b.status} (${b.providerName}). It takes minutes: check it with polpo_computer_image_builds.`, { build: b as unknown as Record<string, unknown> });
  });

  tool("computers", "polpo_computer_image_builds", {
    title: "A computer image's builds",
    description: "The builds of a computer image per version and provider: status (queued, building, ready, failed), when, how long, the provider-side "
      + "name and the error; with version, that version only, with each build's last log lines.",
    inputSchema: { id: z.string().min(1).describe("The image's id"), version: z.string().optional().describe("One version (with its log lines)") },
    outputSchema: { builds: z.array(looseObject) },
    annotations: READ,
  }, async ({ id, version }) => {
    const r = await apiGet(deps, `/computer-images/${enc(id)}/builds${version ? `?version=${enc(version)}` : ""}`);
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Builds of ${id}`);
    const d = r.data as { builds: Build[]; targets: Target[] };
    const lines = d.builds.length ? d.builds.map((b) => `- ${buildLine(b)}`) : [`No builds of ${id}${version ? ` ${version}` : ""} yet (polpo_computer_image_build).`];
    if (version) for (const b of d.builds) if (b.log.length) lines.push(`Log of ${TARGET_LABEL[b.target] ?? b.target}:`, ...b.log.slice(-15).map((l) => `  ${l}`));
    return ok(lines.join("\n"), { builds: d.builds as unknown as Record<string, unknown>[] });
  });

  tool("computers", "polpo_computer_image_delete", {
    title: "Delete a computer image",
    description: "Delete a computer image and its versions. Refused while a computer uses it. Images already built at the providers stay there. Needs confirm: true.",
    inputSchema: { id: z.string().min(1).describe("The image's id"), confirm: confirmParam("delete the image and its versions") },
    outputSchema: { deleted: z.string() },
    annotations: DESTRUCTIVE,
  }, async ({ id, confirm }) => {
    if (confirm !== true) return fail(`Deleting ${id} deletes its versions and history: ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "DELETE", `/computer-images/${enc(id)}`, { confirm: true });
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Deleting computer image ${id}`);
    return ok(`Deleted computer image ${id}.`, { deleted: id });
  });
}
