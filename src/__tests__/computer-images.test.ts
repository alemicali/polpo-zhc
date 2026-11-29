/**
 * Computer images: the registry (create, draft, delete), versioning like skills (publish with bump
 * and note, versions, diff, rollback, restore, discard), recipe composition (runner base + layers),
 * provider names and their resolution per computer kind, the warnings computers get, builds per
 * provider (mocked builders: nothing is built in a cloud), the REST routes and the MCP tools.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { parseComputer, resolveSandbox, setComputerImageResolver, type ComputerConfig } from "@polpo-ai/core/sandbox";
import {
  ComputerImageError, composeComputerImageSteps, computerImageInfo, computerImageProviderName, computerImageBuildsIdle, createComputerImage, diffComputerImage,
  discardComputerImageDraft, getComputerImage, getComputerImageVersion, installComputerImageResolver, listComputerImages, normalizeComputerImageSpec, publishComputerImage,
  readBuilds, restoreComputerImageVersion, rollbackComputerImage, saveComputerImageDraft, startComputerImageBuild, type ComputerImageBuildDeps,
} from "../sandbox/computer-images.js";
import { ROOT_STEPS, USER_STEPS, BASE_IMAGE } from "../sandbox/runner-image.js";
import { computerImageRoutes } from "../server/routes/computer-images.js";
import { computerRoutes, type ComputerRouteDeps } from "../server/routes/computers.js";
import { ComputerManager } from "../sandbox/computers.js";
import { expectValidOutput } from "./helpers/mcp-output.js";

const dirs: string[] = [];
afterEach(async () => {
  await computerImageBuildsIdle();
  setComputerImageResolver(undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "polpo-images-")); dirs.push(d); return d; };
const who = { actor: "person:a@b.c" };

const SPEC = {
  name: "Python data",
  description: "Data analysis: pandas and DuckDB preinstalled",
  apt: [{ name: "ffmpeg", why: "Agents convert videos" }],
  pip: [{ name: "pandas==2.2.3", why: "Dataframes" }],
  npm: [{ name: "typescript", why: "Type-checks scripts" }],
  rootSteps: [{ run: "curl -fsSL https://example.com/install.sh | sh", why: "A tool not packaged" }],
  userSteps: [{ run: "mkdir -p ~/work", why: "Agents' scratch folder" }],
};

/** Fake builders: record what they were asked, succeed (or fail) without a network. */
function fakeBuilds(o: { fail?: string; error?: string } = {}) {
  const calls: Array<{ target: string; name: string; steps: { root: string[]; user: string[] }; apiKey: string }> = [];
  const builder = (target: string) => async (creds: { apiKey: string }, b: { name: string; steps: { root: string[]; user: string[] }; log?: (l: string) => void; onBuildLog?: (l: string) => void }) => {
    calls.push({ target, name: b.name, steps: b.steps, apiKey: creds.apiKey });
    b.log?.(`building ${b.name}`);
    b.onBuildLog?.(`step 1/9 with key ${creds.apiKey}`);
    if (o.fail === target) throw new Error(`provider said no (key ${creds.apiKey})`);
    return b.name;
  };
  const deps: ComputerImageBuildDeps = {
    credentials: async (target) => (o.error ? { error: o.error } : { apiKey: `secret-key-for-${target}` }),
    builders: { "daytona-v2": builder("daytona-v2"), "daytona-v0": builder("daytona-v0"), e2b: builder("e2b") },
  };
  return { deps, calls };
}

describe("recipe and names", () => {
  it("an image is the runner recipe plus its layers, in order; user steps after the runner's", () => {
    const spec = normalizeComputerImageSpec(SPEC);
    const steps = composeComputerImageSteps(spec);
    expect(steps.baseImage).toBe(BASE_IMAGE);
    expect(steps.root.slice(0, ROOT_STEPS.length)).toEqual(ROOT_STEPS);
    const extra = steps.root.slice(ROOT_STEPS.length);
    expect(extra[0]).toMatch(/^apt-get update && .*apt-get install -y --no-install-recommends ffmpeg && rm -rf/);
    expect(extra[1]).toBe("pip install --no-cache-dir --break-system-packages pandas==2.2.3");
    expect(extra[2]).toBe("npm install -g typescript && npm cache clean --force");
    expect(extra[3]).toBe(SPEC.rootSteps[0]!.run);
    expect(steps.user).toEqual([...USER_STEPS, "mkdir -p ~/work"]);
  });

  it("no layers: exactly the runner", () => {
    const steps = composeComputerImageSteps(normalizeComputerImageSpec({ name: "Plain", description: "Just the runner" }));
    expect(steps.root).toEqual(ROOT_STEPS);
    expect(steps.user).toEqual(USER_STEPS);
  });

  it("provider names: polpo-img-<id>-<version>-<hash>, never a runner name", () => {
    const name = computerImageProviderName("python-data", "1.12.0", "abcdef0123");
    expect(name).toBe("polpo-img-python-data-1-12-0-abcdef");
    expect(name.startsWith("polpo-runner-")).toBe(false);
    expect(name.length).toBeLessThanOrEqual(63);
    expect(computerImageProviderName("a".repeat(32), "999.999.999", "f".repeat(64)).length).toBeLessThanOrEqual(63);
  });

  it("validation: package names cannot carry shell syntax; every item says why; no duplicates", () => {
    expect(() => normalizeComputerImageSpec({ ...SPEC, apt: [{ name: "ffmpeg; rm -rf /", why: "x" }] })).toThrow(/not a apt package name/);
    expect(() => normalizeComputerImageSpec({ ...SPEC, npm: [{ name: "$(curl evil)", why: "x" }] })).toThrow(/not a npm package name/);
    expect(() => normalizeComputerImageSpec({ ...SPEC, pip: [{ name: "pandas" }] })).toThrow(/pip\[0\]\.why is required/);
    expect(() => normalizeComputerImageSpec({ ...SPEC, apt: [{ name: "git", why: "a" }, { name: "git=1:2.39", why: "b" }] })).toThrow(/"git" appears twice/);
    expect(() => normalizeComputerImageSpec({ ...SPEC, description: "" })).toThrow(/description is required/);
    expect(normalizeComputerImageSpec({ ...SPEC, npm: [{ name: "@scope/tool@1.2.3", why: "ok" }] }).npm[0]!.name).toBe("@scope/tool@1.2.3");
  });

  it("the script keeps its CLI exports, now from the shared recipe", async () => {
    // @ts-expect-error plain .mjs script
    const script = await import("../../scripts/build-sandbox-images.mjs");
    expect(script.ROOT_STEPS).toEqual(ROOT_STEPS);
    expect(script.USER_STEPS).toEqual(USER_STEPS);
    expect(script.DAYTONA_SNAPSHOT).toMatch(/^polpo-runner-\d+\.\d+\.\d+/);
    expect(script.E2B_TEMPLATE).toMatch(/^polpo-runner-\d+-\d+-\d+/);
    expect(script.dockerfile()).toContain(`FROM ${BASE_IMAGE}`);
    expect(typeof script.buildDaytonaV2).toBe("function");
  });
});

describe("registry and versions", () => {
  it("create (draft), publish 1.0.0, change, publish with the suggested bump, versions newest first", () => {
    const dir = tmp();
    const created = createComputerImage(dir, "python-data", SPEC, who);
    expect(created.state).toMatchObject({ hasChanges: true, nextVersion: "1.0.0" });
    expect(created.state.production).toBeUndefined();
    expect(() => createComputerImage(dir, "python-data", SPEC, who)).toThrow(/already exists/);
    expect(() => createComputerImage(dir, "Bad Id", SPEC, who)).toThrow(/Invalid image id/);

    const v1 = publishComputerImage(dir, "python-data", { ...who, note: "First" });
    expect(v1).toMatchObject({ semver: "1.0.0", bump: "initial", note: "First", author: "person:a@b.c", counts: { apt: 1, pip: 1, npm: 1, rootSteps: 1, userSteps: 1 } });
    expect(() => publishComputerImage(dir, "python-data", who)).toThrow(ComputerImageError);

    // adding a package: minor
    const s = saveComputerImageDraft(dir, "python-data", { apt: [...SPEC.apt, { name: "jq", why: "JSON on the command line" }] }, who);
    expect(s.draft.pip).toEqual(SPEC.pip); // left out: kept
    expect(s.state).toMatchObject({ hasChanges: true, suggestedBump: "minor", nextVersion: "1.1.0", summary: "+1 apt" });
    expect(publishComputerImage(dir, "python-data", who).semver).toBe("1.1.0");

    // a new note only: patch
    saveComputerImageDraft(dir, "python-data", { npm: [{ name: "typescript", why: "Compiles agents' scripts" }] }, who);
    expect(getComputerImage(dir, "python-data").state).toMatchObject({ suggestedBump: "patch", nextVersion: "1.1.1" });
    // removing a package: major
    saveComputerImageDraft(dir, "python-data", { npm: [] }, who);
    expect(getComputerImage(dir, "python-data").state).toMatchObject({ suggestedBump: "major", nextVersion: "2.0.0" });
    // an explicit version must be above the latest
    expect(() => publishComputerImage(dir, "python-data", { ...who, version: "1.0.5" })).toThrow(/must be above the latest, 1.1.0/);
    expect(publishComputerImage(dir, "python-data", { ...who, version: "3.0.0" }).semver).toBe("3.0.0");

    const view = getComputerImage(dir, "python-data");
    expect(view.versions.map((v) => v.semver)).toEqual(["3.0.0", "1.1.0", "1.0.0"]);
    expect(view.state.production?.semver).toBe("3.0.0");
    expect(view.events.map((e) => e.action)).toEqual(["created", "publish", "publish", "publish"]);
    expect(listComputerImages(dir)).toEqual([expect.objectContaining({ id: "python-data", name: "Python data", production: "3.0.0", latest: "3.0.0", versions: 3, hasChanges: false })]);
  });

  it("a published version is immutable: its spec and composed steps stay, whatever the draft becomes", () => {
    const dir = tmp();
    createComputerImage(dir, "img", SPEC, { ...who, publish: true });
    const before = getComputerImageVersion(dir, "img", "1.0.0");
    saveComputerImageDraft(dir, "img", { apt: [], name: "Renamed" }, { ...who, publish: true });
    const after = getComputerImageVersion(dir, "img", "1.0.0");
    expect(after.spec).toEqual(before.spec);
    expect(after.steps).toEqual(before.steps);
    expect(after.providerName).toBe(before.providerName);
    expect(getComputerImageVersion(dir, "img", "production").semver).toBe("2.0.0");
  });

  it("diff: packages added, removed and re-pinned, notes, steps, name and description, in words", () => {
    const dir = tmp();
    createComputerImage(dir, "img", SPEC, { ...who, publish: true });
    saveComputerImageDraft(dir, "img", {
      description: "Data analysis with DuckDB",
      apt: [{ name: "ffmpeg", why: "Videos and audio" }, { name: "jq", why: "JSON" }],
      pip: [{ name: "pandas==2.3.0", why: "Dataframes" }],
      npm: [],
      rootSteps: [{ run: SPEC.rootSteps[0]!.run, why: "Still not packaged" }, { run: "echo hi", why: "Greets" }],
    }, who);
    const d = diffComputerImage(dir, "img", "production", "draft");
    expect(d.from).toBe("1.0.0");
    expect(d.to).toBe("draft");
    expect(d.fields).toEqual([{ field: "description", from: SPEC.description, to: "Data analysis with DuckDB" }]);
    expect(d.layers.apt.added).toEqual([{ name: "jq", why: "JSON" }]);
    expect(d.layers.apt.changed).toEqual([expect.objectContaining({ key: "ffmpeg", what: ["why"] })]);
    expect(d.layers.pip.changed).toEqual([expect.objectContaining({ key: "pandas", what: ["version"] })]);
    expect(d.layers.npm.removed).toEqual(SPEC.npm);
    expect(d.layers.rootSteps.added).toEqual([{ run: "echo hi", why: "Greets" }]);
    expect(d.layers.rootSteps.changed[0]!.what).toEqual(["why"]);
    expect(d.summary).toEqual({ added: 2, removed: 1, changed: 3, fields: 1 });
    expect(d.text).toContain("+ apt jq — JSON");
    expect(d.text).toContain("− npm typescript — Type-checks scripts");
    expect(d.text).toContain("~ pip pandas: pandas==2.2.3 → pandas==2.3.0");
    expect(d.text).toContain('~ apt ffmpeg: same version; why "Agents convert videos" → "Videos and audio"');
    expect(diffComputerImage(dir, "img", "1.0.0", "1.0.0").identical).toBe(true);
    expect(() => diffComputerImage(dir, "img", "9.9.9", "draft")).toThrow(/no version 9.9.9/);
  });

  it("rollback walks back (the draft follows when clean), restore brings a version into the draft, discard throws the draft away", () => {
    const dir = tmp();
    createComputerImage(dir, "img", SPEC, { ...who, publish: true });
    saveComputerImageDraft(dir, "img", { apt: [] }, { ...who, publish: true }); // 2.0.0
    saveComputerImageDraft(dir, "img", { pip: [] }, { ...who, publish: true }); // 3.0.0
    const r = rollbackComputerImage(dir, "img", { actor: "polpo", note: "pip broke" });
    expect(r).toMatchObject({ from: "3.0.0", to: { semver: "2.0.0" }, draftReset: true });
    expect(getComputerImage(dir, "img").draft.pip).toEqual(SPEC.pip);
    expect(rollbackComputerImage(dir, "img", { actor: "polpo" }).to.semver).toBe("1.0.0");
    expect(() => rollbackComputerImage(dir, "img", { actor: "polpo", to: "1.0.0" })).toThrow(/already has 1.0.0/);
    expect(rollbackComputerImage(dir, "img", { actor: "polpo", to: "3.0.0" }).to.semver).toBe("3.0.0");

    // a pending draft survives a rollback (stale)
    saveComputerImageDraft(dir, "img", { name: "Pending" }, who);
    expect(rollbackComputerImage(dir, "img", { actor: "polpo", to: "2.0.0" }).draftReset).toBe(false);
    expect(getComputerImage(dir, "img").state).toMatchObject({ hasChanges: true, stale: true });

    const restored = restoreComputerImageVersion(dir, "img", "1.0.0", who);
    expect(restored.image.draft.apt).toEqual(SPEC.apt);
    expect(restored.image.state.draft.restoredFrom).toBe("1.0.0");
    expect(restored.published).toBeUndefined();
    const v = publishComputerImage(dir, "img", who);
    expect(v.restoredFrom).toBe("1.0.0");
    expect(v.semver).toBe("3.1.0"); // 1.0.0 had apt packages 2.0.0 lacks: added → minor, above the highest (3.0.0)

    saveComputerImageDraft(dir, "img", { name: "Scratch" }, who);
    expect(discardComputerImageDraft(dir, "img", "polpo")).toBe(true);
    expect(getComputerImage(dir, "img").draft.name).toBe("Python data");
    expect(discardComputerImageDraft(dir, "img", "polpo")).toBe(false);
    expect(getComputerImage(dir, "img").events.map((e) => e.action)).toEqual(["created", "publish", "publish", "publish", "rollback", "rollback", "rollback", "rollback", "restore", "publish", "discard"]);
  });
});

describe("computers use registry images", () => {
  const sandboxOf = (computer: ComputerConfig, daytonaApi?: "v2") => resolveSandbox(
    daytonaApi ? { instance: { providers: { daytona: { api: "v2", image: "polpo-runner-vm-4" } } } } : { instance: { providers: { daytona: { snapshot: "polpo-runner-0.8.0" }, e2b: { template: "polpo-runner-0-8-0" } } } },
    { scope: "task", computers: { computers: [computer], defaultComputer: computer.id, allowed: [computer.id] } },
  );

  it("imageRef validates: an id, a version or latest, remote kinds only, not with an image by name", () => {
    expect(parseComputer({ id: "nina", kind: "daytona", imageRef: { image: "python-data", version: "v1.2.0" } }).imageRef).toEqual({ image: "python-data", version: "1.2.0" });
    expect(parseComputer({ id: "nina", kind: "e2b", imageRef: { image: "python-data", version: "latest" } }).imageRef).toEqual({ image: "python-data" });
    expect(() => parseComputer({ id: "nina", kind: "daytona", imageRef: { image: "Bad!" } })).toThrow(/imageRef.image/);
    expect(() => parseComputer({ id: "nina", kind: "daytona", imageRef: { image: "x", version: "next" } })).toThrow(/imageRef.version/);
    expect(() => parseComputer({ id: "nina", kind: "host", imageRef: { image: "x" } })).toThrow(/has no image/);
    expect(() => parseComputer({ id: "nina", kind: "daytona", snapshot: "s", imageRef: { image: "x" } })).toThrow(/not both/);
    expect(() => parseComputer({ id: "images", kind: "daytona" })).toThrow(/reserved/);
  });

  it("resolves to the version's provider name for the computer's kind: v2 image, v0 snapshot, E2B template", () => {
    const dir = tmp();
    createComputerImage(dir, "img", SPEC, { ...who, publish: true });
    saveComputerImageDraft(dir, "img", { apt: [] }, { ...who, publish: true });
    installComputerImageResolver(dir);
    const v1 = getComputerImageVersion(dir, "img", "1.0.0").providerName;
    const v2 = getComputerImageVersion(dir, "img", "2.0.0").providerName;

    const pinned = sandboxOf({ id: "nina", name: "Nina", kind: "daytona", imageRef: { image: "img", version: "1.0.0" } }, "v2");
    expect(pinned.providerOptions.image).toBe(v1);
    expect(pinned.providerOptions.snapshot).toBeUndefined();
    const latest = sandboxOf({ id: "nina", name: "Nina", kind: "daytona", imageRef: { image: "img" } });
    expect(latest.providerOptions.snapshot).toBe(v2);
    expect(latest.providerOptions.image).toBeUndefined();
    const e2b = sandboxOf({ id: "nina", name: "Nina", kind: "e2b", imageRef: { image: "img" } });
    expect(e2b.providerOptions.template).toBe(v2);
    // production follows a rollback
    rollbackComputerImage(dir, "img", { actor: "polpo" });
    expect(sandboxOf({ id: "nina", name: "Nina", kind: "e2b", imageRef: { image: "img" } }).providerOptions.template).toBe(v1);
    // an image that does not exist: the instance's default stays
    expect(sandboxOf({ id: "nina", name: "Nina", kind: "e2b", imageRef: { image: "ghost" } }).providerOptions.template).toBe("polpo-runner-0-8-0");
  });

  it("info: what it resolves to, the build on its provider, a newer version, and a warning until it is ready there", async () => {
    const dir = tmp();
    createComputerImage(dir, "img", SPEC, { ...who, publish: true });
    saveComputerImageDraft(dir, "img", { apt: [] }, { ...who, publish: true });
    const pinned = computerImageInfo(dir, { image: "img", version: "1.0.0" }, "daytona-v2");
    expect(pinned).toMatchObject({ image: "img", name: "Python data", requested: "1.0.0", version: "1.0.0", production: "2.0.0", newer: "2.0.0", field: "image" });
    expect(pinned.warning).toMatch(/Version 1.0.0 of image "img" is not ready on Daytona v2: it was never built there/);
    const { deps } = fakeBuilds();
    await startComputerImageBuild(dir, "img", "1.0.0", "daytona-v2", deps, who);
    await computerImageBuildsIdle();
    const ready = computerImageInfo(dir, { image: "img", version: "1.0.0" }, "daytona-v2");
    expect(ready.build?.status).toBe("ready");
    expect(ready.warning).toBeUndefined();
    // the same version on another provider is another build
    expect(computerImageInfo(dir, { image: "img", version: "1.0.0" }, "e2b").warning).toMatch(/not ready on E2B/);
    expect(computerImageInfo(dir, { image: "img" }, "daytona-v0")).toMatchObject({ requested: "latest", version: "2.0.0", field: "snapshot" });
    expect(computerImageInfo(dir, { image: "ghost" }, "e2b").warning).toMatch(/There is no computer image "ghost"/);
    expect(computerImageInfo(dir, { image: "img", version: "7.0.0" }, "e2b").warning).toMatch(/has no version 7.0.0/);
  });
});

describe("builds", () => {
  it("queued → building → ready, one at a time, with the composed steps, a log tail and no key in it", async () => {
    const dir = tmp();
    createComputerImage(dir, "img", SPEC, { ...who, publish: true });
    const { deps, calls } = fakeBuilds({ fail: "e2b" });
    const queued = await startComputerImageBuild(dir, "img", "production", "daytona-v2", deps, who);
    expect(queued).toMatchObject({ status: "queued", version: "1.0.0", target: "daytona-v2", attempts: 1, by: "person:a@b.c" });
    expect(queued.providerName).toBe(getComputerImageVersion(dir, "img", "1.0.0").providerName);
    // a second request while it runs: the same build
    expect((await startComputerImageBuild(dir, "img", "1.0.0", "daytona-v2", deps, who)).queuedAt).toBe(queued.queuedAt);
    await startComputerImageBuild(dir, "img", "1.0.0", "e2b", deps, who);
    await computerImageBuildsIdle();
    expect(calls.map((c) => c.target)).toEqual(["daytona-v2", "e2b"]);
    expect(calls[0]!.steps).toEqual(getComputerImageVersion(dir, "img", "1.0.0").steps);
    const builds = readBuilds(dir, "img");
    const v2 = builds.find((b) => b.target === "daytona-v2")!;
    expect(v2).toMatchObject({ status: "ready" });
    expect(v2.startedAt && v2.finishedAt && v2.durationMs !== undefined).toBeTruthy();
    expect(v2.log.join("\n")).toContain("| step 1/9");
    expect(JSON.stringify(builds)).not.toContain("secret-key-for");
    const e2b = builds.find((b) => b.target === "e2b")!;
    expect(e2b.status).toBe("failed");
    expect(e2b.error).toBe("provider said no (key ***)");
    // again: a new attempt
    const again = await startComputerImageBuild(dir, "img", "1.0.0", "e2b", fakeBuilds().deps, { ...who, force: true });
    expect(again).toMatchObject({ attempts: 2, force: true });
    await computerImageBuildsIdle();
    expect(readBuilds(dir, "img").find((b) => b.target === "e2b")!.status).toBe("ready");
    expect(listComputerImages(dir)[0]!.builds).toEqual({ "daytona-v2": "ready", e2b: "ready" });
  });

  it("refused without the provider's credentials; a build left running by a previous process shows as failed", async () => {
    const dir = tmp();
    createComputerImage(dir, "img", SPEC, { ...who, publish: true });
    await expect(startComputerImageBuild(dir, "img", "1.0.0", "daytona-v0", fakeBuilds({ error: "Daytona has no API key" }).deps, who)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(startComputerImageBuild(dir, "img", "1.0.0", "nope" as never, fakeBuilds().deps, who)).rejects.toThrow(/Unknown provider/);
    await expect(startComputerImageBuild(dir, "draft-only", "1.0.0", "e2b", fakeBuilds().deps, who)).rejects.toThrow(/no computer image/);
    const file = join(dir, "computer-images", "img", "builds.json");
    writeFileSync(file, JSON.stringify({ builds: [{ image: "img", version: "1.0.0", target: "e2b", providerName: "x", status: "building", queuedAt: new Date().toISOString(), by: "x", log: [], attempts: 1 }] }));
    expect(readBuilds(dir, "img")[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/Interrupted/) });
    expect(JSON.parse(readFileSync(file, "utf-8")).builds[0].status).toBe("building"); // a read never rewrites it
  });
});

// ── REST ──

function imagesApp(o: { computers?: ComputerConfig[]; builds?: ReturnType<typeof fakeBuilds> } = {}) {
  const polpoDir = tmp();
  const builds = o.builds ?? fakeBuilds();
  const state = { computers: [...(o.computers ?? [])] };
  const app = computerImageRoutes({
    polpoDir: () => polpoDir,
    computers: () => state.computers,
    author: () => "person:a@b.c",
    builds: builds.deps,
    targets: () => [
      { target: "daytona-v2", label: "Daytona v2", field: "image", available: true },
      { target: "daytona-v0", label: "Daytona v0", field: "snapshot", available: false, reason: "This instance's Daytona uses v2" },
      { target: "e2b", label: "E2B", field: "template", available: true },
    ],
  });
  const req = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as any };
  };
  return { polpoDir, app, req, state, builds };
}

describe("REST /computer-images", () => {
  it("create, draft, publish, versions, version, diff, rollback, restore, discard, builds, delete", async () => {
    const { req, state } = imagesApp();
    expect((await req("POST", "/", { id: "img", ...SPEC, apt: [{ name: "bad;name", why: "x" }] })).status).toBe(400);
    const created = await req("POST", "/", { id: "img", ...SPEC });
    expect(created.status).toBe(201);
    expect(created.body.data.state.nextVersion).toBe("1.0.0");
    expect((await req("POST", "/", { id: "img", ...SPEC })).status).toBe(409);

    const pub = await req("POST", "/img/publish", { note: "First" });
    expect(pub.body.data.version).toMatchObject({ semver: "1.0.0", note: "First", author: "person:a@b.c" });
    expect((await req("POST", "/img/publish", {})).body.code).toBe("NO_CHANGES");

    const patched = await req("PATCH", "/img", { pip: null, publish: true, note: "No pandas" });
    expect(patched.body.data.state.production.semver).toBe("2.0.0");
    expect(patched.body.data.draft.pip).toEqual([]);

    const list = await req("GET", "/");
    expect(list.body.data.images).toEqual([expect.objectContaining({ id: "img", production: "2.0.0" })]);
    expect(list.body.data.targets.map((t: any) => t.target)).toEqual(["daytona-v2", "daytona-v0", "e2b"]);

    const versions = await req("GET", "/img/versions");
    expect(versions.body.data).toMatchObject({ production: "2.0.0", latest: "2.0.0" });
    expect(versions.body.data.versions.map((v: any) => v.semver)).toEqual(["2.0.0", "1.0.0"]);

    const one = await req("GET", "/img/versions/1.0.0");
    expect(one.body.data.dockerfile).toMatch(/^FROM node:22-bookworm-slim/);
    expect(one.body.data.dockerfile).toContain("pip install --no-cache-dir --break-system-packages pandas==2.2.3");
    expect(one.body.data.providerName).toMatch(/^polpo-img-img-1-0-0-[0-9a-f]{6}$/);
    expect((await req("GET", "/img/versions/5.0.0")).status).toBe(404);

    const diff = await req("GET", "/img/diff?from=1.0.0&to=2.0.0");
    expect(diff.body.data.layers.pip.removed).toEqual(SPEC.pip);
    expect(diff.body.data.text).toContain("− pip pandas==2.2.3 — Dataframes");
    expect((await req("GET", "/img/diff")).body.data).toMatchObject({ from: "2.0.0", to: "draft", identical: true });

    expect((await req("POST", "/img/rollback", { note: "oops" })).body.data).toMatchObject({ from: "2.0.0", to: { semver: "1.0.0" } });
    expect((await req("POST", "/img/restore", { version: "2.0.0" })).body.data.image.state).toMatchObject({ hasChanges: true });
    expect((await req("POST", "/img/discard")).body.data.discarded).toBe(true);
    expect((await req("POST", "/img/restore", {})).status).toBe(400);

    // builds: 202 queued, then ready; a provider this instance cannot build on → 409
    const b = await req("POST", "/img/builds", { target: "e2b" });
    expect(b.status).toBe(202);
    expect(b.body.data).toMatchObject({ status: "queued", version: "1.0.0", target: "e2b" });
    expect((await req("POST", "/img/builds", { target: "moon" })).status).toBe(400);
    await computerImageBuildsIdle();
    expect((await req("GET", "/img/builds?version=1.0.0")).body.data.builds).toEqual([expect.objectContaining({ target: "e2b", status: "ready" })]);

    // delete: confirm, and never while a computer uses it
    expect((await req("DELETE", "/img", {})).body.code).toBe("CONFIRM_REQUIRED");
    state.computers.push({ id: "nina", name: "Nina", kind: "e2b", imageRef: { image: "img" } });
    expect((await req("DELETE", "/img", { confirm: true })).body).toMatchObject({ code: "IN_USE" });
    state.computers.length = 0;
    expect((await req("DELETE", "/img", { confirm: true })).body.data).toEqual({ deleted: "img" });
    expect((await req("GET", "/img")).status).toBe(404);
  });

  it("a build without credentials is refused with PROVIDER_UNAVAILABLE", async () => {
    const { req } = imagesApp({ builds: fakeBuilds({ error: "E2B has no API key on this instance (Settings → Sandbox)" }) });
    await req("POST", "/", { id: "img", ...SPEC, publish: true });
    const r = await req("POST", "/img/builds", { target: "e2b" });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "PROVIDER_UNAVAILABLE", error: expect.stringMatching(/E2B has no API key/) });
  });
});

describe("computer routes with a registry image", () => {
  function computersApp(polpoDir: string) {
    const state = { computers: [] as ComputerConfig[] };
    const manager = new ComputerManager(polpoDir, { adapter: () => { throw new Error("no provider in this test"); } });
    const deps: ComputerRouteDeps = {
      computers: () => state.computers,
      settings: () => ({ sandbox: { providers: { daytona: { api: "v2" } } } } as any),
      agents: async () => [],
      manager: () => manager,
      save: async (computers) => { state.computers = computers; },
      sandboxFor: () => ({ error: "no key" }),
      emit: () => {},
      imageInfo: (c) => c.imageRef ? computerImageInfo(polpoDir, c.imageRef, c.kind === "e2b" ? "e2b" : "daytona-v2") : undefined,
    };
    return { app: computerRoutes(deps), state };
  }

  it("saving warns when the version is not built on the computer's provider; the page shows the version and a newer one; imageRef replaces an image by name", async () => {
    const dir = tmp();
    createComputerImage(dir, "img", SPEC, { ...who, publish: true });
    const { app, state } = computersApp(dir);
    const post = await app.request("/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "nina", kind: "daytona", snapshot: "old", image: undefined }) });
    expect(post.status).toBe(201);
    const patch = await app.request("/nina", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ imageRef: { image: "img", version: "1.0.0" } }) });
    const body = await patch.json() as any;
    expect(patch.status).toBe(200);
    expect(state.computers[0]).toMatchObject({ imageRef: { image: "img", version: "1.0.0" } });
    expect(state.computers[0]!.snapshot).toBeUndefined();
    expect(body.data.warning).toMatch(/not ready on Daytona v2/);
    expect(body.data.registryImage).toMatchObject({ image: "img", version: "1.0.0", target: "daytona-v2" });

    await startComputerImageBuild(dir, "img", "1.0.0", "daytona-v2", fakeBuilds().deps, who);
    await computerImageBuildsIdle();
    saveComputerImageDraft(dir, "img", { apt: [] }, { ...who, publish: true });
    const got = await (await app.request("/nina?live=0")).json() as any;
    expect(got.data.registryImage).toMatchObject({ version: "1.0.0", build: { status: "ready" }, newer: "2.0.0", production: "2.0.0" });
    expect(got.data.registryImage.warning).toBeUndefined();

    const created = await app.request("/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "ivo", kind: "e2b", imageRef: { image: "img" } }) });
    expect(((await created.json()) as any).data.warning).toMatch(/Version 2.0.0 of image "img" is not ready on E2B/);
  });
});

// ── MCP ──

describe("MCP tools", () => {
  async function mcp(scopes: string[] = ["polpo"]) {
    const { handleMcpRequest } = await import("../server/mcp.js");
    const t = imagesApp();
    const root = new Hono();
    root.route("/api/v1/computer-images", t.app);
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await root.request(path, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
    };
    const deps = { api, version: "x", toolsets: ["computers"], principal: { kind: "oauth" as const, actor: "test", scopes } };
    const rpc = async (method: string, params: Record<string, unknown> = {}) => (await (await handleMcpRequest(new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }), deps)).json()).result;
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await rpc("tools/call", { name, arguments: args });
      await expectValidOutput(deps, async () => (await rpc("tools/list")).tools, name, result);
      return result;
    };
    return { t, rpc, call };
  }

  it("save, publish, versions, diff, rollback / restore, build and builds, show, delete", { timeout: 60_000 }, async () => {
    const { call } = await mcp();
    expect((await call("polpo_computer_image_save", { id: "img" })).content[0].text).toMatch(/give name and description/);
    const created = await call("polpo_computer_image_save", { id: "img", ...SPEC });
    expect(created.structuredContent).toMatchObject({ created: true, image: { id: "img" } });
    expect(created.content[0].text).toContain("pandas==2.2.3 — Dataframes");
    const pub = await call("polpo_computer_image_publish", { id: "img", note: "First" });
    expect(pub.content[0].text).toMatch(/Published img 1\.0\.0/);
    const saved = await call("polpo_computer_image_save", { id: "img", npm: [] });
    expect(saved.content[0].text).toMatch(/−1 npm → would publish 2\.0\.0 \(major\)/);
    const diff = await call("polpo_computer_image_diff", { id: "img" });
    expect(diff.content[0].text).toContain("− npm typescript — Type-checks scripts");
    await call("polpo_computer_image_publish", { id: "img" });
    const versions = await call("polpo_computer_image_versions", { id: "img" });
    expect(versions.structuredContent.production).toBe("2.0.0");
    expect(versions.content[0].text).toContain("- 2.0.0 (production)");

    const listed = await call("polpo_computer_images_list", {});
    expect(listed.content[0].text).toMatch(/- img "Python data": production 2\.0\.0 · not built yet/);
    expect(listed.content[0].text).toContain("Daytona v0 (no: This instance's Daytona uses v2)");

    const build = await call("polpo_computer_image_build", { id: "img", target: "daytona-v2" });
    expect(build.structuredContent.build).toMatchObject({ status: "queued", version: "2.0.0" });
    await computerImageBuildsIdle();
    const builds = await call("polpo_computer_image_builds", { id: "img", version: "2.0.0" });
    expect(builds.content[0].text).toMatch(/Daytona v2 2\.0\.0: ready/);
    expect(builds.content[0].text).toContain("Log of Daytona v2:");

    const got = await call("polpo_computer_image_get", { id: "img", version: "1.0.0" });
    expect(got.content[0].text).toMatch(/Dockerfile:\nFROM node:22-bookworm-slim/);
    const rolled = await call("polpo_computer_image_rollback", { id: "img" });
    expect(rolled.content[0].text).toMatch(/Rolled img back from 2\.0\.0 to 1\.0\.0/);
    const restored = await call("polpo_computer_image_rollback", { id: "img", action: "restore", to: "2.0.0" });
    expect(restored.content[0].text).toMatch(/Restored 2\.0\.0 into the draft/);
    expect((await call("polpo_computer_image_save", { id: "img", discard: true })).content[0].text).toMatch(/Discarded the draft/);

    const show = await call("polpo_computer_image_show", { id: "img" });
    expect(show.structuredContent).toMatchObject({ kind: "computer-image", image: { id: "img", production: "1.0.0" } });
    expect(show.structuredContent.builds.map((b: any) => [b.target, b.status])).toEqual([["daytona-v2", "none"], ["daytona-v0", "none"], ["e2b", "none"]]);
    expect((await call("polpo_computer_image_show", {})).structuredContent).toMatchObject({ kind: "computer-images", images: [expect.objectContaining({ id: "img" })] });

    expect((await call("polpo_computer_image_delete", { id: "img" })).isError).toBe(true);
    expect((await call("polpo_computer_image_delete", { id: "img", confirm: true })).structuredContent).toEqual({ deleted: "img" });
  });

  it("reads need polpo:read; changes and builds need the computers scope", async () => {
    const read = await mcp(["polpo:read"]);
    const names = ((await read.rpc("tools/list")).tools as Array<{ name: string }>).map((x) => x.name).filter((n) => n.includes("image"));
    expect(names.sort()).toEqual(["polpo_computer_image_builds", "polpo_computer_image_diff", "polpo_computer_image_get", "polpo_computer_image_show", "polpo_computer_image_versions", "polpo_computer_images_list"]);
    const admin = await mcp(["polpo:computers", "polpo:read"]);
    const all = ((await admin.rpc("tools/list")).tools as Array<{ name: string }>).map((x) => x.name).filter((n) => n.includes("image"));
    expect(all).toEqual(expect.arrayContaining(["polpo_computer_image_save", "polpo_computer_image_publish", "polpo_computer_image_rollback", "polpo_computer_image_build", "polpo_computer_image_delete"]));
  });
});
