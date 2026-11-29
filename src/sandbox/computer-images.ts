/**
 * Computer images — a versioned registry of ready-made machine images for computers, deployable on
 * every remote provider (Daytona v2, Daytona v0, E2B). Agents stop reinstalling the same tools on
 * every new machine: an image is the Polpo runner recipe (src/sandbox/runner-image.ts, always
 * included: Chrome, the desktop, rclone, Tailscale, node, pnpm… keep working) plus its own layers —
 * apt, pip and global npm packages and extra shell steps (as root, as the user) — each with a note
 * saying why it is there.
 *
 * Lifecycle, like skills' (src/llm/skill-versions.ts): a draft, semver versions, a production
 * pointer, publish with a bump and a release note, rollback, restore, diffs.
 *
 *   edit ──▶ draft ──publish──▶ 1.3.0 (immutable: its spec and its composed steps) = production
 *                                ◀── rollback (production back to 1.2.0) ──
 *
 * A published version keeps the full step list it was composed with (runner base + layers), so
 * building it later on another provider gives the same machine even after the runner recipe moved
 * on. Its provider-side name is fixed too: `polpo-img-<id>-<1-3-0>-<hash>` (the same on every
 * provider: Daytona v2 image, Daytona v0 snapshot, E2B template). The prefix never collides with
 * the runner's `polpo-runner-*`; the hash (of the composed steps) keeps two instances sharing a
 * provider account from overwriting each other's "1.0.0".
 *
 * Builds (per version, per provider) are async jobs run one at a time in the server process:
 * queued → building → ready | failed, with timestamps, a log tail and the provider-side name. The
 * credentials are the instance's sandbox providers' (vault references, settings.sandbox.providers):
 * read when a build starts, never logged. A build interrupted by a restart shows as failed (build
 * again: the builders are idempotent, an image the provider already finished is kept).
 *
 * Storage:
 *
 *   <polpoDir>/computer-images/<id>/
 *     index.json          versions (metadata), production pointer, draft metadata, events
 *     draft.json          the draft's spec (what people and tools edit)
 *     versions/<n>.json   a version: metadata, spec, composed steps
 *     builds.json         the latest build per version and provider
 *
 * Computers reference an image with `imageRef: { image, version? }` (no version: production). It
 * resolves to the version's provider name for the computer's kind (computerImageResolver, installed
 * in @polpo-ai/core by the server); as any image change, it applies to a new machine (reset).
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  COMPUTER_IMAGE_ID_PATTERN, COMPUTER_IMAGE_TARGETS, computerImageField, setComputerImageResolver,
  type ComputerImageRef, type ComputerImageTarget,
} from "@polpo-ai/core";
import {
  DAYTONA_V2_IMAGE, aptInstallStep, buildDaytonaSnapshot, buildDaytonaV2Image, buildE2BTemplate, dockerfileOf, npmInstallStep, pipInstallStep, runnerSteps,
  type ImageSteps, type ProviderBuild,
} from "./runner-image.js";
import { remoteProviderCredentials, remoteProviderSettings } from "./remote-providers.js";

export type { ComputerImageRef, ComputerImageTarget } from "@polpo-ai/core";
export { COMPUTER_IMAGE_TARGETS } from "@polpo-ai/core";

// ── Types ──

/** A package of a layer, with why it is in the image. `name` may pin a version (apt name=1.2, pip name==1.2, npm name@1.2). */
export interface ComputerImagePackage {
  name: string;
  why: string;
}

/** An extra shell step, with why it is in the image. */
export interface ComputerImageStep {
  run: string;
  why: string;
}

export type ComputerImageLayer = "apt" | "pip" | "npm" | "rootSteps" | "userSteps";
export const COMPUTER_IMAGE_LAYERS: readonly ComputerImageLayer[] = ["apt", "pip", "npm", "rootSteps", "userSteps"];

/** What an image is: a name, what it is for, and the layers added to the runner recipe. */
export interface ComputerImageSpec {
  name: string;
  /** What the image is for (shown next to it wherever it is chosen). */
  description: string;
  apt: ComputerImagePackage[];
  pip: ComputerImagePackage[];
  npm: ComputerImagePackage[];
  /** Shell steps run as root after the packages. */
  rootSteps: ComputerImageStep[];
  /** Shell steps run as the user commands run as (E2B: "user"; Daytona: root), after the runner's. */
  userSteps: ComputerImageStep[];
}

export type ComputerImageBump = "major" | "minor" | "patch";

export interface ComputerImageVersion {
  /** The storage number (1, 2, 3…; never reused). */
  version: number;
  semver: string;
  createdAt: string;
  /** Who: "person:<email>", "polpo", "mcp:<client>", an agent's name… */
  author: string;
  note?: string;
  bump?: ComputerImageBump | "custom" | "initial";
  /** The version the draft was edited from. */
  previous?: string;
  /** The version a restore brought back. */
  restoredFrom?: string;
  /** sha256 of the composed steps (the provider name carries its first characters). */
  hash: string;
  /** The runner recipe revision it was composed on (e.g. polpo-runner-vm-4). */
  base: string;
  /** The image's name and description at that time. */
  name: string;
  description: string;
  /** Packages and steps per layer (counts, for lists). */
  counts: Record<ComputerImageLayer, number>;
}

/** A version in full: its spec and the steps every provider builds. */
export interface ComputerImageVersionFull extends ComputerImageVersion {
  spec: ComputerImageSpec;
  steps: ImageSteps;
}

export interface ComputerImageDraftMeta {
  updatedAt: string;
  updatedBy: string;
  /** The version (number) production ran when the draft started. */
  base?: number;
  restoredFrom?: string;
}

export type ComputerImageEventAction = "created" | "publish" | "rollback" | "restore" | "discard";

export interface ComputerImageEvent {
  id: string;
  action: ComputerImageEventAction;
  from?: string;
  to?: string;
  actor: string;
  at: string;
  note?: string;
}

interface ComputerImageIndex {
  id: string;
  schema: 1;
  createdAt: string;
  createdBy: string;
  /** Oldest first. */
  versions: ComputerImageVersion[];
  next: number;
  /** The version (number) computers without a pinned version get ("latest published"). */
  production?: number;
  draft: ComputerImageDraftMeta;
  /** Oldest first, the last MAX_EVENTS. */
  events: ComputerImageEvent[];
}

export type ComputerImageBuildStatus = "queued" | "building" | "ready" | "failed";

/** One build of a version on a provider (the latest attempt per version and provider is kept). */
export interface ComputerImageBuild {
  image: string;
  version: string;
  target: ComputerImageTarget;
  /** The provider-side name (Daytona v2 image, Daytona v0 snapshot, E2B template). */
  providerName: string;
  status: ComputerImageBuildStatus;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  by: string;
  /** The last lines of the build's log (progress and the provider's own lines). */
  log: string[];
  error?: string;
  force?: boolean;
  /** Attempts so far for this version and provider. */
  attempts: number;
}

/** The draft against production: changes, the suggested bump, the next version. */
export interface ComputerImageState {
  production?: ComputerImageVersion;
  /** The highest published version (semver). */
  latest?: string;
  hasChanges: boolean;
  /** draft vs production, in short ("+2 apt, −1 npm, notes changed"). */
  summary?: string;
  suggestedBump?: ComputerImageBump;
  nextVersion?: string;
  /** Production moved away from the version the draft was edited from (a rollback). */
  stale?: boolean;
  draft: ComputerImageDraftMeta;
}

/** An image as the registry lists it. */
export interface ComputerImageSummary {
  id: string;
  name: string;
  description: string;
  production?: string;
  latest?: string;
  versions: number;
  hasChanges: boolean;
  updatedAt: string;
  /** Production's builds per provider. */
  builds: Partial<Record<ComputerImageTarget, ComputerImageBuildStatus>>;
}

/** One image in full: the draft, its state, the versions (newest first), the events, the builds. */
export interface ComputerImageView {
  id: string;
  draft: ComputerImageSpec;
  state: ComputerImageState;
  versions: ComputerImageVersion[];
  events: ComputerImageEvent[];
  builds: ComputerImageBuild[];
  createdAt: string;
  createdBy: string;
}

export class ComputerImageError extends Error {
  constructor(message: string, readonly code: "NOT_FOUND" | "INVALID" | "NO_CHANGES" | "CONFLICT" | "UNAVAILABLE" = "NOT_FOUND") {
    super(message);
    this.name = "ComputerImageError";
  }
}

const MAX_EVENTS = 200;
const MAX_LOG_LINES = 80;
/** Limits on what an image may hold. */
export const COMPUTER_IMAGE_LIMITS = { packages: 100, steps: 30, why: 300, run: 4000, name: 80, description: 1000 };

// ── Semver ──

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const isImageSemver = (v: string): boolean => SEMVER.test(v);

function parseSemver(v: string | undefined): [number, number, number] {
  const m = v ? SEMVER.exec(v) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

export function compareImageSemver(a: string | undefined, b: string | undefined): number {
  const pa = parseSemver(a), pb = parseSemver(b);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}

export function bumpImageSemver(v: string | undefined, bump: ComputerImageBump): string {
  const [ma, mi, pa] = parseSemver(v);
  if (bump === "major") return `${ma + 1}.0.0`;
  if (bump === "minor") return `${ma}.${mi + 1}.0`;
  return `${ma}.${mi}.${pa + 1}`;
}

// ── Validation ──

/** Package names: no shell syntax (they end up on an install command line). */
const PACKAGE_PATTERNS: Record<"apt" | "pip" | "npm", RegExp> = {
  apt: /^[a-z0-9][a-z0-9+.-]*(:[a-z0-9]+)?(=[A-Za-z0-9.+~:-]+)?$/,
  pip: /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,._-]+\])?((==|>=|<=|~=|!=|>|<)[A-Za-z0-9.*+!-]+(,(==|>=|<=|~=|!=|>|<)[A-Za-z0-9.*+!-]+)*)?$/,
  npm: /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[A-Za-z0-9.^~*+-]+)?$/,
};
const PACKAGE_EXAMPLES = { apt: "ffmpeg or ffmpeg=7:5.1.6-0+deb12u1", pip: "pandas or pandas==2.2.3", npm: "typescript or @scope/tool@1.2.3" };

/** A package's name without its version pin (what a diff matches on). */
export function packageKey(layer: "apt" | "pip" | "npm", name: string): string {
  if (layer === "apt") return name.split("=")[0]!;
  if (layer === "pip") return name.split(/[=<>~!\[]/)[0]!.toLowerCase().replace(/[-_.]+/g, "-");
  const at = name.indexOf("@", 1);
  return at > 0 ? name.slice(0, at) : name;
}

/** A package's version pin ("" when unpinned). */
function packagePin(layer: "apt" | "pip" | "npm", name: string): string {
  return name.slice(packageKey(layer, name).length).replace(/^(==|=|@)/, "");
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** A spec from raw input (API, MCP, Polpo), or an error naming the field. `base` fills fields the input leaves out (a partial update). */
export function normalizeComputerImageSpec(raw: unknown, base?: ComputerImageSpec): ComputerImageSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ComputerImageError("An image must be an object { name, description, apt, pip, npm, rootSteps, userSteps }", "INVALID");
  const r = raw as Record<string, unknown>;
  const L = COMPUTER_IMAGE_LIMITS;
  const name = r.name !== undefined ? str(r.name) : base?.name ?? "";
  if (!name) throw new ComputerImageError("name is required (what people see when they choose the image)", "INVALID");
  if (name.length > L.name) throw new ComputerImageError(`name is too long (at most ${L.name} characters)`, "INVALID");
  const description = r.description !== undefined ? str(r.description) : base?.description ?? "";
  if (!description) throw new ComputerImageError("description is required: say what the image is for (e.g. \"Data analysis: Python with pandas, Jupyter and DuckDB\")", "INVALID");
  if (description.length > L.description) throw new ComputerImageError(`description is too long (at most ${L.description} characters)`, "INVALID");
  const why = (v: unknown, where: string): string => {
    const w = str(v);
    if (!w) throw new ComputerImageError(`${where}.why is required: say why it is in the image`, "INVALID");
    if (w.length > L.why) throw new ComputerImageError(`${where}.why is too long (at most ${L.why} characters)`, "INVALID");
    return w;
  };
  const packages = (layer: "apt" | "pip" | "npm"): ComputerImagePackage[] => {
    if (r[layer] === undefined) return base ? base[layer].map((p) => ({ ...p })) : [];
    if (r[layer] === null) return [];
    if (!Array.isArray(r[layer])) throw new ComputerImageError(`${layer} must be a list of { name, why }`, "INVALID");
    const list = r[layer] as unknown[];
    if (list.length > L.packages) throw new ComputerImageError(`${layer}: at most ${L.packages} packages`, "INVALID");
    const seen = new Set<string>();
    return list.map((item, i) => {
      const where = `${layer}[${i}]`;
      const o = (typeof item === "string" ? { name: item } : item) as Record<string, unknown> | null;
      if (!o || typeof o !== "object") throw new ComputerImageError(`${where} must be { name, why }`, "INVALID");
      const n = str(o.name);
      if (!n || n.length > 200 || !PACKAGE_PATTERNS[layer].test(n)) throw new ComputerImageError(`${where}.name "${n}" is not a ${layer} package name (e.g. ${PACKAGE_EXAMPLES[layer]})`, "INVALID");
      const key = packageKey(layer, n);
      if (seen.has(key)) throw new ComputerImageError(`${layer}: "${key}" appears twice`, "INVALID");
      seen.add(key);
      return { name: n, why: why(o.why, where) };
    });
  };
  const steps = (layer: "rootSteps" | "userSteps"): ComputerImageStep[] => {
    if (r[layer] === undefined) return base ? base[layer].map((s) => ({ ...s })) : [];
    if (r[layer] === null) return [];
    if (!Array.isArray(r[layer])) throw new ComputerImageError(`${layer} must be a list of { run, why }`, "INVALID");
    const list = r[layer] as unknown[];
    if (list.length > L.steps) throw new ComputerImageError(`${layer}: at most ${L.steps} steps`, "INVALID");
    return list.map((item, i) => {
      const where = `${layer}[${i}]`;
      const o = item as Record<string, unknown> | null;
      if (!o || typeof o !== "object") throw new ComputerImageError(`${where} must be { run, why }`, "INVALID");
      const run = typeof o.run === "string" ? o.run.trim() : "";
      if (!run) throw new ComputerImageError(`${where}.run is required (a shell command)`, "INVALID");
      if (run.length > L.run) throw new ComputerImageError(`${where}.run is too long (at most ${L.run} characters)`, "INVALID");
      return { run, why: why(o.why, where) };
    });
  };
  return { name, description, apt: packages("apt"), pip: packages("pip"), npm: packages("npm"), rootSteps: steps("rootSteps"), userSteps: steps("userSteps") };
}

/** The runner recipe plus an image's layers, in order: apt, pip, npm, root steps; the user steps after the runner's. */
export function composeComputerImageSteps(spec: ComputerImageSpec): ImageSteps {
  const base = runnerSteps();
  const root = [...base.root];
  if (spec.apt.length) root.push(aptInstallStep(spec.apt.map((p) => p.name)));
  if (spec.pip.length) root.push(pipInstallStep(spec.pip.map((p) => p.name)));
  if (spec.npm.length) root.push(npmInstallStep(spec.npm.map((p) => p.name)));
  root.push(...spec.rootSteps.map((s) => s.run));
  return { baseImage: base.baseImage, root, user: [...base.user, ...spec.userSteps.map((s) => s.run)] };
}

function stepsHash(steps: ImageSteps): string {
  return createHash("sha256").update(JSON.stringify(steps)).digest("hex");
}

/**
 * The provider-side name of a version: `polpo-img-<id>-<1-2-0>-<hash6>`, the same on every
 * provider. Never collides with the runner's polpo-runner-*.
 */
export function computerImageProviderName(id: string, semver: string, hash: string): string {
  return `polpo-img-${id}-${semver.replace(/\./g, "-")}-${hash.slice(0, 6)}`;
}

/** The version's Dockerfile (for review: the same steps every provider builds). */
export function computerImageDockerfile(v: Pick<ComputerImageVersionFull, "steps" | "semver">, id: string): string {
  return dockerfileOf(v.steps, { title: `polpo-img-${id}`, version: v.semver });
}

const counts = (s: ComputerImageSpec): Record<ComputerImageLayer, number> =>
  ({ apt: s.apt.length, pip: s.pip.length, npm: s.npm.length, rootSteps: s.rootSteps.length, userSteps: s.userSteps.length });

const specHash = (s: ComputerImageSpec) => createHash("sha256").update(JSON.stringify(s)).digest("hex");

// ── Paths and files ──

export function computerImagesRoot(polpoDir: string): string {
  return join(polpoDir, "computer-images");
}

function assertId(id: string): void {
  if (!COMPUTER_IMAGE_ID_PATTERN.test(id)) throw new ComputerImageError(`Invalid image id "${id}": lowercase letters, digits and -, up to 32 (e.g. "python-data")`, "INVALID");
}

const dirOf = (polpoDir: string, id: string) => { assertId(id); return join(computerImagesRoot(polpoDir), id); };

function writeJson(path: string, value: unknown): void {
  const dir = join(path, "..");
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.tmp-${randomBytes(4).toString("hex")}.json`);
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf-8");
  renameSync(tmp, path);
}

function readJson<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, "utf-8")) as T; } catch { return undefined; }
}

function readIndex(polpoDir: string, id: string): ComputerImageIndex | undefined {
  const idx = readJson<ComputerImageIndex>(join(dirOf(polpoDir, id), "index.json"));
  return idx && Array.isArray(idx.versions) ? idx : undefined;
}

function requireIndex(polpoDir: string, id: string): ComputerImageIndex {
  const idx = readIndex(polpoDir, id);
  if (!idx) throw new ComputerImageError(`There is no computer image "${id}"`);
  return idx;
}

const writeIndex = (polpoDir: string, idx: ComputerImageIndex) => writeJson(join(dirOf(polpoDir, idx.id), "index.json"), idx);
const readDraft = (polpoDir: string, id: string) => readJson<ComputerImageSpec>(join(dirOf(polpoDir, id), "draft.json"));
const writeDraft = (polpoDir: string, id: string, spec: ComputerImageSpec) => writeJson(join(dirOf(polpoDir, id), "draft.json"), spec);
const versionFile = (polpoDir: string, id: string, n: number) => join(dirOf(polpoDir, id), "versions", `${n}.json`);

function readVersion(polpoDir: string, id: string, meta: ComputerImageVersion): ComputerImageVersionFull {
  const full = readJson<ComputerImageVersionFull>(versionFile(polpoDir, id, meta.version));
  if (!full?.spec || !full.steps) throw new ComputerImageError(`Version ${meta.semver} of "${id}" is missing on disk`);
  return { ...full, ...meta };
}

const eventId = () => `cim_${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;

function pushEvent(idx: ComputerImageIndex, e: Omit<ComputerImageEvent, "id" | "at">): ComputerImageEvent {
  const ev: ComputerImageEvent = { id: eventId(), at: new Date().toISOString(), ...e };
  idx.events = [...(idx.events ?? []), ev].slice(-MAX_EVENTS);
  return ev;
}

const findVersion = (idx: ComputerImageIndex, n: number | undefined) => (n === undefined ? undefined : idx.versions.find((v) => v.version === n));
const highest = (idx: ComputerImageIndex) => [...idx.versions].sort((a, b) => compareImageSemver(a.semver, b.semver)).at(-1);

/** A version by semver ("1.2.0"), number, "production" or "latest" (the highest). */
export function resolveImageVersionRef(idx: Pick<ComputerImageIndex, "versions" | "production">, ref: string | number | undefined): ComputerImageVersion | undefined {
  if (ref === undefined || ref === "" || ref === "production") return idx.production === undefined ? undefined : idx.versions.find((v) => v.version === idx.production);
  if (typeof ref === "number") return idx.versions.find((v) => v.version === ref);
  const r = ref.trim().replace(/^v(?=\d+\.\d+\.\d+$)/, "");
  if (r === "latest") return [...idx.versions].sort((a, b) => compareImageSemver(a.semver, b.semver)).at(-1);
  if (isImageSemver(r)) return idx.versions.find((v) => v.semver === r);
  const n = Number(r);
  return Number.isInteger(n) && n > 0 ? idx.versions.find((v) => v.version === n) : undefined;
}

// ── Listeners (the server turns changes into computer-image:changed) ──

export interface ComputerImageNotice {
  polpoDir: string;
  id: string;
  action: "created" | "draft" | "published" | "rolled-back" | "restored" | "discarded" | "deleted" | "build";
  version?: string;
  target?: ComputerImageTarget;
  status?: ComputerImageBuildStatus;
}

const listeners = new Set<(n: ComputerImageNotice) => void>();

/** Called after every change (any caller: routes, MCP, Polpo, builds). Returns the unsubscribe. */
export function onComputerImageChange(listener: (n: ComputerImageNotice) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify(n: ComputerImageNotice): void {
  for (const l of listeners) {
    try { l(n); } catch { /* a listener never breaks a change */ }
  }
}

// ── Reads ──

/** Every image id in the registry. */
export function listComputerImageIds(polpoDir: string): string[] {
  const root = computerImagesRoot(polpoDir);
  let names: string[] = [];
  try { names = readdirSync(root); } catch { return []; }
  return names.filter((n) => COMPUTER_IMAGE_ID_PATTERN.test(n) && existsSync(join(root, n, "index.json"))).sort();
}

export function hasComputerImage(polpoDir: string, id: string): boolean {
  return COMPUTER_IMAGE_ID_PATTERN.test(id) && !!readIndex(polpoDir, id);
}

function stateOf(polpoDir: string, idx: ComputerImageIndex, draft: ComputerImageSpec): ComputerImageState {
  const prod = findVersion(idx, idx.production);
  const top = highest(idx);
  const prodSpec = prod ? readVersion(polpoDir, idx.id, prod).spec : undefined;
  const hasChanges = !prodSpec || specHash(prodSpec) !== specHash(draft);
  const d = prodSpec && hasChanges ? diffSpecs(prodSpec, draft) : undefined;
  const suggestedBump = !prodSpec ? undefined : d ? suggestBump(d) : undefined;
  return {
    ...(prod ? { production: prod } : {}),
    ...(top ? { latest: top.semver } : {}),
    hasChanges,
    ...(d ? { summary: summarizeDiff(d) } : {}),
    ...(suggestedBump ? { suggestedBump } : {}),
    ...(hasChanges ? { nextVersion: top ? bumpImageSemver(top.semver, suggestedBump ?? "patch") : "1.0.0" } : {}),
    ...(prod && idx.draft.base !== undefined && idx.draft.base !== prod.version && hasChanges ? { stale: true } : {}),
    draft: idx.draft,
  };
}

/** The registry, one summary per image. */
export function listComputerImages(polpoDir: string): ComputerImageSummary[] {
  const out: ComputerImageSummary[] = [];
  for (const id of listComputerImageIds(polpoDir)) {
    const idx = readIndex(polpoDir, id);
    const draft = readDraft(polpoDir, id);
    if (!idx || !draft) continue;
    const prod = findVersion(idx, idx.production);
    const builds: ComputerImageSummary["builds"] = {};
    if (prod) for (const b of readBuilds(polpoDir, id)) if (b.version === prod.semver) builds[b.target] = b.status;
    out.push({
      id, name: draft.name, description: draft.description,
      ...(prod ? { production: prod.semver } : {}), ...(highest(idx) ? { latest: highest(idx)!.semver } : {}),
      versions: idx.versions.length, hasChanges: stateOf(polpoDir, idx, draft).hasChanges, updatedAt: idx.draft.updatedAt, builds,
    });
  }
  return out;
}

/** One image in full. */
export function getComputerImage(polpoDir: string, id: string): ComputerImageView {
  const idx = requireIndex(polpoDir, id);
  const draft = readDraft(polpoDir, id);
  if (!draft) throw new ComputerImageError(`The draft of "${id}" is missing on disk`);
  return {
    id, draft, state: stateOf(polpoDir, idx, draft),
    versions: [...idx.versions].sort((a, b) => compareImageSemver(b.semver, a.semver)),
    events: idx.events ?? [], builds: readBuilds(polpoDir, id), createdAt: idx.createdAt, createdBy: idx.createdBy,
  };
}

/** One version in full (spec and composed steps): a semver, a number, "production" or "latest". */
export function getComputerImageVersion(polpoDir: string, id: string, ref: string | number): ComputerImageVersionFull & { providerName: string; builds: ComputerImageBuild[] } {
  const idx = requireIndex(polpoDir, id);
  const meta = resolveImageVersionRef(idx, ref);
  if (!meta) throw new ComputerImageError(`"${id}" has no version ${ref}${idx.versions.length ? "" : " (nothing published yet)"}`);
  return { ...readVersion(polpoDir, id, meta), providerName: computerImageProviderName(id, meta.semver, meta.hash), builds: readBuilds(polpoDir, id).filter((b) => b.version === meta.semver) };
}

// ── Changes ──

export interface ComputerImageChangeOptions {
  actor: string;
  /** Publish at once as a new version in production (default: leave it in the draft). */
  publish?: boolean;
  note?: string;
  bump?: ComputerImageBump;
  /** An explicit semver for the version published (above the highest). */
  version?: string;
}

/** Create an image (its draft; published as 1.0.0 at once with publish: true). */
export function createComputerImage(polpoDir: string, id: string, raw: unknown, o: ComputerImageChangeOptions): ComputerImageView {
  assertId(id);
  if (readIndex(polpoDir, id)) throw new ComputerImageError(`A computer image "${id}" already exists`, "CONFLICT");
  const spec = normalizeComputerImageSpec(raw);
  const now = new Date().toISOString();
  const idx: ComputerImageIndex = {
    id, schema: 1, createdAt: now, createdBy: o.actor, versions: [], next: 1,
    draft: { updatedAt: now, updatedBy: o.actor }, events: [],
  };
  pushEvent(idx, { action: "created", actor: o.actor });
  writeDraft(polpoDir, id, spec);
  writeIndex(polpoDir, idx);
  notify({ polpoDir, id, action: "created" });
  if (o.publish) publishComputerImage(polpoDir, id, o);
  return getComputerImage(polpoDir, id);
}

/** Change the draft: fields left out stay as they are (a list given replaces that list). With publish: true, published at once. */
export function saveComputerImageDraft(polpoDir: string, id: string, raw: unknown, o: ComputerImageChangeOptions): ComputerImageView {
  const idx = requireIndex(polpoDir, id);
  const current = readDraft(polpoDir, id);
  const spec = normalizeComputerImageSpec(raw, current);
  const prod = findVersion(idx, idx.production);
  const unchanged = current && specHash(current) === specHash(spec);
  if (!unchanged) {
    writeDraft(polpoDir, id, spec);
    // a draft that starts now is edited from what production runs
    const startsNow = !current || !prod || specHash(readVersion(polpoDir, id, prod).spec) === specHash(current);
    idx.draft = { ...idx.draft, updatedAt: new Date().toISOString(), updatedBy: o.actor, ...(startsNow && prod ? { base: prod.version } : {}) };
    if (startsNow) delete idx.draft.restoredFrom;
    writeIndex(polpoDir, idx);
    notify({ polpoDir, id, action: "draft" });
  }
  if (o.publish) publishComputerImage(polpoDir, id, o);
  return getComputerImage(polpoDir, id);
}

/** The semver a publish gets. */
function nextSemver(idx: ComputerImageIndex, bump: ComputerImageBump | undefined, explicit: string | undefined): { semver: string; bump: ComputerImageVersion["bump"] } {
  const top = highest(idx)?.semver;
  if (explicit) {
    const v = explicit.trim().replace(/^v/, "");
    if (!isImageSemver(v)) throw new ComputerImageError(`"${explicit}" is not a version (major.minor.patch, e.g. 1.4.0)`, "INVALID");
    if (top && compareImageSemver(v, top) <= 0) throw new ComputerImageError(`Version ${v} must be above the latest, ${top}`, "CONFLICT");
    return { semver: v, bump: "custom" };
  }
  if (!top) return { semver: "1.0.0", bump: "initial" };
  const b = bump ?? "patch";
  return { semver: bumpImageSemver(top, b), bump: b };
}

/**
 * Publish the draft as a new version (its spec and composed steps, immutable) and point production
 * at it. The number: the highest version bumped by `bump` (default: suggested — major when packages
 * or steps are removed, minor when added or re-pinned, patch for notes and description) or `version`.
 */
export function publishComputerImage(polpoDir: string, id: string, o: ComputerImageChangeOptions): ComputerImageVersion {
  const idx = requireIndex(polpoDir, id);
  const draft = readDraft(polpoDir, id);
  if (!draft) throw new ComputerImageError(`The draft of "${id}" is missing on disk`);
  const prod = findVersion(idx, idx.production);
  const prodSpec = prod ? readVersion(polpoDir, id, prod).spec : undefined;
  if (prodSpec && specHash(prodSpec) === specHash(draft)) throw new ComputerImageError(`"${id}" has no draft changes to publish`, "NO_CHANGES");
  const suggested = o.bump ?? (prodSpec ? suggestBump(diffSpecs(prodSpec, draft)) : undefined);
  const next = nextSemver(idx, suggested, o.version);
  const steps = composeComputerImageSteps(draft);
  const base = findVersion(idx, idx.draft.base ?? prod?.version);
  const v: ComputerImageVersion = {
    version: idx.next, semver: next.semver, createdAt: new Date().toISOString(), author: o.actor,
    ...(o.note?.trim() ? { note: o.note.trim().slice(0, 2000) } : {}), ...(next.bump ? { bump: next.bump } : {}),
    ...(base ? { previous: base.semver } : {}), ...(idx.draft.restoredFrom ? { restoredFrom: idx.draft.restoredFrom } : {}),
    hash: stepsHash(steps), base: DAYTONA_V2_IMAGE, name: draft.name, description: draft.description, counts: counts(draft),
  };
  writeJson(versionFile(polpoDir, id, v.version), { ...v, spec: draft, steps } satisfies ComputerImageVersionFull);
  idx.versions.push(v);
  idx.next += 1;
  idx.production = v.version;
  idx.draft = { updatedAt: v.createdAt, updatedBy: o.actor, base: v.version };
  pushEvent(idx, { action: "publish", ...(prod ? { from: prod.semver } : {}), to: v.semver, actor: o.actor, ...(v.note ? { note: v.note } : {}) });
  writeIndex(polpoDir, idx);
  notify({ polpoDir, id, action: "published", version: v.semver });
  return v;
}

export interface ComputerImageRollbackResult {
  from?: string;
  to: ComputerImageVersion;
  /** The draft followed production (it had no changes); false: the draft was kept (now stale). */
  draftReset: boolean;
}

/**
 * Point production back at an earlier version: `to`, else the version production ran before the
 * publish that brought the current one, else the one below it. A draft without changes follows.
 */
export function rollbackComputerImage(polpoDir: string, id: string, o: { actor: string; to?: string; note?: string }): ComputerImageRollbackResult {
  const idx = requireIndex(polpoDir, id);
  const current = findVersion(idx, idx.production);
  let target: ComputerImageVersion | undefined;
  if (o.to) {
    target = resolveImageVersionRef(idx, o.to);
    if (!target) throw new ComputerImageError(`"${id}" has no version ${o.to}`);
  } else if (current) {
    const back = [...idx.events].reverse().find((e) => e.action === "publish" && e.to === current.semver && e.from && e.from !== current.semver);
    target = idx.versions.find((v) => v.semver === back?.from)
      ?? idx.versions.filter((v) => compareImageSemver(v.semver, current.semver) < 0).sort((a, b) => compareImageSemver(a.semver, b.semver)).at(-1);
  }
  if (!target) throw new ComputerImageError(`"${id}" has no earlier version to roll back to`);
  if (current && target.version === current.version) throw new ComputerImageError(`"${id}" already has ${target.semver} in production`, "NO_CHANGES");
  const draft = readDraft(polpoDir, id);
  const clean = !draft || (!!current && specHash(readVersion(polpoDir, id, current).spec) === specHash(draft));
  if (clean) {
    writeDraft(polpoDir, id, readVersion(polpoDir, id, target).spec);
    idx.draft = { updatedAt: new Date().toISOString(), updatedBy: o.actor, base: target.version };
  }
  idx.production = target.version;
  pushEvent(idx, { action: "rollback", ...(current ? { from: current.semver } : {}), to: target.semver, actor: o.actor, ...(o.note?.trim() ? { note: o.note.trim() } : {}) });
  writeIndex(polpoDir, idx);
  notify({ polpoDir, id, action: "rolled-back", version: target.semver });
  return { ...(current ? { from: current.semver } : {}), to: target, draftReset: clean };
}

/** Put a version's spec back into the draft (publish: true publishes it at once as a new version). */
export function restoreComputerImageVersion(polpoDir: string, id: string, ref: string | number, o: ComputerImageChangeOptions): { restored: ComputerImageVersion; published?: ComputerImageVersion; image: ComputerImageView } {
  const idx = requireIndex(polpoDir, id);
  const meta = resolveImageVersionRef(idx, ref);
  if (!meta) throw new ComputerImageError(`"${id}" has no version ${ref}`);
  const spec = readVersion(polpoDir, id, meta).spec;
  writeDraft(polpoDir, id, spec);
  const prod = findVersion(idx, idx.production);
  idx.draft = { updatedAt: new Date().toISOString(), updatedBy: o.actor, ...(prod ? { base: prod.version } : {}), restoredFrom: meta.semver };
  pushEvent(idx, { action: "restore", to: meta.semver, actor: o.actor, ...(o.note?.trim() ? { note: o.note.trim() } : {}) });
  writeIndex(polpoDir, idx);
  notify({ polpoDir, id, action: "restored", version: meta.semver });
  let published: ComputerImageVersion | undefined;
  if (o.publish) {
    const prodSpec = prod ? readVersion(polpoDir, id, prod).spec : undefined;
    if (!prodSpec || specHash(prodSpec) !== specHash(spec)) published = publishComputerImage(polpoDir, id, { ...o, note: o.note ?? `Restored ${meta.semver}` });
  }
  return { restored: meta, ...(published ? { published } : {}), image: getComputerImage(polpoDir, id) };
}

/** Throw the draft away (it becomes production's spec again). False when there was nothing to discard. */
export function discardComputerImageDraft(polpoDir: string, id: string, actor: string): boolean {
  const idx = requireIndex(polpoDir, id);
  const prod = findVersion(idx, idx.production);
  if (!prod) throw new ComputerImageError(`"${id}" has no published version: there is nothing to go back to`, "CONFLICT");
  const spec = readVersion(polpoDir, id, prod).spec;
  const draft = readDraft(polpoDir, id);
  if (draft && specHash(draft) === specHash(spec)) return false;
  writeDraft(polpoDir, id, spec);
  idx.draft = { updatedAt: new Date().toISOString(), updatedBy: actor, base: prod.version };
  pushEvent(idx, { action: "discard", to: prod.semver, actor });
  writeIndex(polpoDir, idx);
  notify({ polpoDir, id, action: "discarded", version: prod.semver });
  return true;
}

/** Delete an image and its history (the images built at the providers stay: delete them there). */
export function deleteComputerImage(polpoDir: string, id: string): void {
  requireIndex(polpoDir, id);
  if (activeBuildFor(id)) throw new ComputerImageError(`"${id}" is being built: wait for the build to finish`, "CONFLICT");
  rmSync(dirOf(polpoDir, id), { recursive: true, force: true });
  notify({ polpoDir, id, action: "deleted" });
}

// ── Diff ──

export interface ComputerImageItemChange<T> {
  key: string;
  from: T;
  to: T;
  /** What changed: the version pin, the why, the command. */
  what: Array<"version" | "why">;
}

export interface ComputerImageLayerDiff<T> {
  added: T[];
  removed: T[];
  changed: ComputerImageItemChange<T>[];
}

export interface ComputerImageDiff {
  /** The sides' labels: "1.2.0", "draft", "production". */
  from: string;
  to: string;
  a?: ComputerImageVersion;
  b?: ComputerImageVersion;
  fields: Array<{ field: "name" | "description"; from: string; to: string }>;
  layers: {
    apt: ComputerImageLayerDiff<ComputerImagePackage>;
    pip: ComputerImageLayerDiff<ComputerImagePackage>;
    npm: ComputerImageLayerDiff<ComputerImagePackage>;
    rootSteps: ComputerImageLayerDiff<ComputerImageStep>;
    userSteps: ComputerImageLayerDiff<ComputerImageStep>;
  };
  summary: { added: number; removed: number; changed: number; fields: number };
  identical: boolean;
  /** The runner base the sides were composed on, when it differs. */
  base?: { from?: string; to?: string };
  /** What the diff says in plain text (for chats and MCP clients). */
  text: string;
}

function diffPackages(layer: "apt" | "pip" | "npm", a: ComputerImagePackage[], b: ComputerImagePackage[]): ComputerImageLayerDiff<ComputerImagePackage> {
  const ka = new Map(a.map((p) => [packageKey(layer, p.name), p]));
  const kb = new Map(b.map((p) => [packageKey(layer, p.name), p]));
  const out: ComputerImageLayerDiff<ComputerImagePackage> = { added: [], removed: [], changed: [] };
  for (const [k, p] of kb) if (!ka.has(k)) out.added.push(p);
  for (const [k, p] of ka) if (!kb.has(k)) out.removed.push(p);
  for (const [k, from] of ka) {
    const to = kb.get(k);
    if (!to) continue;
    const what: Array<"version" | "why"> = [];
    if (packagePin(layer, from.name) !== packagePin(layer, to.name)) what.push("version");
    if (from.why !== to.why) what.push("why");
    if (what.length) out.changed.push({ key: k, from, to, what });
  }
  return out;
}

function diffSteps(a: ComputerImageStep[], b: ComputerImageStep[]): ComputerImageLayerDiff<ComputerImageStep> {
  const ka = new Map(a.map((s) => [s.run, s]));
  const kb = new Map(b.map((s) => [s.run, s]));
  const out: ComputerImageLayerDiff<ComputerImageStep> = { added: [], removed: [], changed: [] };
  for (const [k, s] of kb) if (!ka.has(k)) out.added.push(s);
  for (const [k, s] of ka) if (!kb.has(k)) out.removed.push(s);
  for (const [k, from] of ka) {
    const to = kb.get(k);
    if (to && to.why !== from.why) out.changed.push({ key: k.length > 80 ? `${k.slice(0, 77)}…` : k, from, to, what: ["why"] });
  }
  return out;
}

type SpecDiff = Pick<ComputerImageDiff, "fields" | "layers" | "summary" | "identical">;

function diffSpecs(a: ComputerImageSpec, b: ComputerImageSpec): SpecDiff {
  const fields: SpecDiff["fields"] = [];
  for (const f of ["name", "description"] as const) if (a[f] !== b[f]) fields.push({ field: f, from: a[f], to: b[f] });
  const layers: SpecDiff["layers"] = {
    apt: diffPackages("apt", a.apt, b.apt), pip: diffPackages("pip", a.pip, b.pip), npm: diffPackages("npm", a.npm, b.npm),
    rootSteps: diffSteps(a.rootSteps, b.rootSteps), userSteps: diffSteps(a.userSteps, b.userSteps),
  };
  const all = Object.values(layers) as ComputerImageLayerDiff<unknown>[];
  const summary = {
    added: all.reduce((s, l) => s + l.added.length, 0), removed: all.reduce((s, l) => s + l.removed.length, 0),
    changed: all.reduce((s, l) => s + l.changed.length, 0), fields: fields.length,
  };
  return { fields, layers, summary, identical: !summary.added && !summary.removed && !summary.changed && !summary.fields };
}

/** major: packages or steps removed; minor: added or re-pinned; patch: notes, name, description. */
function suggestBump(d: SpecDiff): ComputerImageBump | undefined {
  if (d.identical) return undefined;
  if (d.summary.removed) return "major";
  const repinned = (["apt", "pip", "npm"] as const).some((l) => d.layers[l].changed.some((c) => c.what.includes("version")));
  if (d.summary.added || repinned) return "minor";
  return "patch";
}

const LAYER_LABEL: Record<ComputerImageLayer, string> = { apt: "apt", pip: "pip", npm: "npm", rootSteps: "root step", userSteps: "user step" };

function summarizeDiff(d: SpecDiff): string {
  const parts: string[] = [];
  for (const l of COMPUTER_IMAGE_LAYERS) {
    const x = d.layers[l];
    if (x.added.length) parts.push(`+${x.added.length} ${LAYER_LABEL[l]}`);
    if (x.removed.length) parts.push(`−${x.removed.length} ${LAYER_LABEL[l]}`);
    if (x.changed.length) parts.push(`~${x.changed.length} ${LAYER_LABEL[l]}`);
  }
  for (const f of d.fields) parts.push(`${f.field} changed`);
  return parts.join(", ") || "no changes";
}

function diffText(d: SpecDiff, from: string, to: string, base?: ComputerImageDiff["base"]): string {
  if (d.identical && !base) return `${from} → ${to}: the same image.`;
  const lines = [`${from} → ${to}: ${summarizeDiff(d)}.`];
  for (const f of d.fields) lines.push(`${f.field}: "${f.from}" → "${f.to}"`);
  for (const l of ["apt", "pip", "npm"] as const) {
    const x = d.layers[l];
    for (const p of x.added) lines.push(`+ ${l} ${p.name} — ${p.why}`);
    for (const p of x.removed) lines.push(`− ${l} ${p.name} — ${p.why}`);
    for (const c of x.changed) {
      lines.push(`~ ${l} ${c.key}: ${c.what.includes("version") ? `${c.from.name} → ${c.to.name}` : "same version"}${c.what.includes("why") ? `; why "${c.from.why}" → "${c.to.why}"` : ""}`);
    }
  }
  for (const l of ["rootSteps", "userSteps"] as const) {
    const x = d.layers[l];
    for (const s of x.added) lines.push(`+ ${LAYER_LABEL[l]}: ${s.run} — ${s.why}`);
    for (const s of x.removed) lines.push(`− ${LAYER_LABEL[l]}: ${s.run} — ${s.why}`);
    for (const c of x.changed) lines.push(`~ ${LAYER_LABEL[l]} ${c.key}: why "${c.from.why}" → "${c.to.why}"`);
  }
  if (base) lines.push(`Runner base: ${base.from ?? "?"} → ${base.to ?? "?"} (the Polpo runner recipe changed between them)`);
  return lines.join("\n");
}

/**
 * What changed from one side to the other: each side a version (semver, number), "draft",
 * "production" or "latest". Packages match by name (a new pin is a change), steps by command.
 */
export function diffComputerImage(polpoDir: string, id: string, from: string | number, to: string | number): ComputerImageDiff {
  const idx = requireIndex(polpoDir, id);
  const side = (ref: string | number): { label: string; spec: ComputerImageSpec; meta?: ComputerImageVersion } => {
    if (ref === "draft") {
      const draft = readDraft(polpoDir, id);
      if (!draft) throw new ComputerImageError(`The draft of "${id}" is missing on disk`);
      return { label: "draft", spec: draft };
    }
    const meta = resolveImageVersionRef(idx, ref);
    if (!meta) throw new ComputerImageError(`"${id}" has no version ${ref}`);
    return { label: meta.semver, spec: readVersion(polpoDir, id, meta).spec, meta };
  };
  const a = side(from), b = side(to);
  const d = diffSpecs(a.spec, b.spec);
  const base = a.meta && b.meta && a.meta.base !== b.meta.base ? { from: a.meta.base, to: b.meta.base } : undefined;
  return {
    from: a.label, to: b.label, ...(a.meta ? { a: a.meta } : {}), ...(b.meta ? { b: b.meta } : {}),
    ...d, ...(base ? { base } : {}), text: diffText(d, a.label, b.label, base),
  };
}

// ── Resolution (computers) ──

/** The provider name a computer's imageRef resolves to (the same on every target), or undefined. */
export function resolveComputerImageName(polpoDir: string, ref: ComputerImageRef): string | undefined {
  if (!COMPUTER_IMAGE_ID_PATTERN.test(ref.image)) return undefined;
  const idx = readIndex(polpoDir, ref.image);
  if (!idx) return undefined;
  const meta = resolveImageVersionRef(idx, ref.version ?? "production");
  return meta ? computerImageProviderName(ref.image, meta.semver, meta.hash) : undefined;
}

/** Install the registry of this instance as @polpo-ai/core's resolver (sandbox resolution of computers with imageRef). */
export function installComputerImageResolver(polpoDir: string): void {
  setComputerImageResolver((ref) => resolveComputerImageName(polpoDir, ref));
}

/** What a computer's page shows about its registry image. */
export interface ComputerImageInfo {
  image: string;
  /** The image's name (its draft's), when it exists. */
  name?: string;
  /** What the computer asks for: a version, or "latest" (production). */
  requested: string;
  /** The version it resolves to. */
  version?: string;
  target?: ComputerImageTarget;
  /** The provider name a new machine is made from. */
  providerName?: string;
  /** Where it goes: Daytona v2 image, Daytona v0 snapshot, E2B template. */
  field?: "image" | "snapshot" | "template";
  /** That version's build on the computer's provider (none: never built there). */
  build?: Pick<ComputerImageBuild, "status" | "finishedAt" | "error">;
  /** The production version. */
  production?: string;
  /** A published version above the one it runs (pinned computers only, or production behind latest). */
  newer?: string;
  /** Why a new machine of this computer would not come from this image (not found, not built…). */
  warning?: string;
}

const TARGET_LABEL: Record<ComputerImageTarget, string> = { "daytona-v2": "Daytona v2", "daytona-v0": "Daytona v0", e2b: "E2B" };
export const computerImageTargetLabel = (t: ComputerImageTarget): string => TARGET_LABEL[t];

/** A computer's registry image: what it resolves to on its provider, the build there, a newer version, and why it may not work. */
export function computerImageInfo(polpoDir: string, ref: ComputerImageRef, target: ComputerImageTarget | undefined): ComputerImageInfo {
  const requested = ref.version ?? "latest";
  const base: ComputerImageInfo = { image: ref.image, requested, ...(target ? { target, field: computerImageField(target) } : {}) };
  const idx = COMPUTER_IMAGE_ID_PATTERN.test(ref.image) ? readIndex(polpoDir, ref.image) : undefined;
  if (!idx) return { ...base, warning: `There is no computer image "${ref.image}": a new machine comes from the provider's default image` };
  const name = readDraft(polpoDir, ref.image)?.name;
  const prod = findVersion(idx, idx.production);
  const top = highest(idx);
  const meta = resolveImageVersionRef(idx, ref.version ?? "production");
  const info: ComputerImageInfo = { ...base, ...(name ? { name } : {}), ...(prod ? { production: prod.semver } : {}) };
  if (!meta) {
    return { ...info, warning: ref.version ? `Image "${ref.image}" has no version ${ref.version}` : `Image "${ref.image}" has no published version yet: publish it first` };
  }
  info.version = meta.semver;
  info.providerName = computerImageProviderName(ref.image, meta.semver, meta.hash);
  if (top && compareImageSemver(top.semver, meta.semver) > 0) info.newer = top.semver;
  if (!target) return info;
  const build = readBuilds(polpoDir, ref.image).find((b) => b.version === meta.semver && b.target === target);
  if (build) info.build = { status: build.status, ...(build.finishedAt ? { finishedAt: build.finishedAt } : {}), ...(build.error ? { error: build.error } : {}) };
  if (build?.status !== "ready") {
    const state = !build ? "it was never built there" : build.status === "failed" ? `its last build failed${build.error ? ` (${build.error})` : ""}` : `its build is ${build.status}`;
    info.warning = `Version ${meta.semver} of image "${ref.image}" is not ready on ${TARGET_LABEL[target]}: ${state}. Build it (Computers → Images) before this computer gets a new machine, or creating it fails`;
  }
  return info;
}

// ── Builds ──

const buildsFile = (polpoDir: string, id: string) => join(dirOf(polpoDir, id), "builds.json");

/** Builds running or queued in this process: "<polpoDir>\0<id>\0<version>\0<target>". */
const active = new Map<string, { record: ComputerImageBuild; polpoDir: string }>();
const keyOf = (polpoDir: string, id: string, version: string, target: string) => `${polpoDir}\0${id}\0${version}\0${target}`;
const activeBuildFor = (id: string) => [...active.values()].some((a) => a.record.image === id);

/** The latest build per version and provider; one left queued or building by a previous process shows as failed (interrupted). */
export function readBuilds(polpoDir: string, id: string): ComputerImageBuild[] {
  const list = readJson<{ builds?: ComputerImageBuild[] }>(buildsFile(polpoDir, id))?.builds ?? [];
  return list.map((b) => (b.status === "queued" || b.status === "building") && !active.has(keyOf(polpoDir, id, b.version, b.target))
    ? { ...b, status: "failed" as const, error: b.error ?? "Interrupted (the server restarted): build it again — a finished image at the provider is kept" }
    : b)
    .sort((a, b) => (Date.parse(b.queuedAt) || 0) - (Date.parse(a.queuedAt) || 0));
}

function saveBuild(polpoDir: string, record: ComputerImageBuild): void {
  if (!existsSync(dirOf(polpoDir, record.image))) return; // the image was deleted meanwhile
  const list = (readJson<{ builds?: ComputerImageBuild[] }>(buildsFile(polpoDir, record.image))?.builds ?? [])
    .filter((b) => !(b.version === record.version && b.target === record.target));
  writeJson(buildsFile(polpoDir, record.image), { builds: [...list, record] });
}

/** Provider credentials for a target (the instance's sandbox providers), or why there are none. */
export type ComputerImageCredentials = { apiKey: string; apiUrl?: string; target?: string; region?: string; domain?: string };

/** What builds need from the server: the credentials, and the builders (injectable in tests). */
export interface ComputerImageBuildDeps {
  credentials: (target: ComputerImageTarget) => Promise<ComputerImageCredentials | { error: string }>;
  builders?: Partial<Record<ComputerImageTarget, (creds: ComputerImageCredentials, build: ProviderBuild) => Promise<string>>>;
}

/** Why this instance cannot build on a target (undefined: it can): the provider needs a key, and Daytona the right service. */
export function computerImageTargetProblem(target: ComputerImageTarget): string | undefined {
  const provider = target === "e2b" ? "e2b" : "daytona";
  const s = remoteProviderSettings(provider);
  if (!s.credential) return `${provider === "e2b" ? "E2B" : "Daytona"} has no API key on this instance (Settings → Sandbox)`;
  if (target === "daytona-v2" && s.api !== "v2") return "This instance's Daytona uses v0 (snapshots): build for daytona-v0, or switch providers.daytona.api to v2";
  if (target === "daytona-v0" && s.api === "v2") return "This instance's Daytona uses v2 (images): build for daytona-v2";
  return undefined;
}

/** Every target, and whether this instance can build on it (its sandbox providers' settings). */
export function computerImageTargets(): Array<{ target: ComputerImageTarget; label: string; field: "image" | "snapshot" | "template"; available: boolean; reason?: string }> {
  return COMPUTER_IMAGE_TARGETS.map((target) => {
    const reason = computerImageTargetProblem(target);
    return { target, label: TARGET_LABEL[target], field: computerImageField(target), available: !reason, ...(reason ? { reason } : {}) };
  });
}

/** The instance's credentials for a target (from the vault entries its sandbox providers reference), never logged. */
export async function instanceComputerImageCredentials(target: ComputerImageTarget): Promise<ComputerImageCredentials | { error: string }> {
  const problem = computerImageTargetProblem(target);
  if (problem) return { error: problem };
  const creds = await remoteProviderCredentials(target === "e2b" ? "e2b" : "daytona");
  if (!creds?.apiKey) return { error: `${target === "e2b" ? "E2B" : "Daytona"}'s vault entry holds no API key (Settings → Sandbox)` };
  return {
    apiKey: creds.apiKey, ...(creds.apiUrl ? { apiUrl: creds.apiUrl } : {}), ...(creds.target ? { target: creds.target } : {}),
    ...(creds.region ? { region: creds.region } : {}), ...(creds.domain ? { domain: creds.domain } : {}),
  };
}

const DEFAULT_BUILDERS: Record<ComputerImageTarget, (creds: ComputerImageCredentials, build: ProviderBuild) => Promise<string>> = {
  "daytona-v2": (creds, b) => buildDaytonaV2Image({ apiKey: creds.apiKey, region: creds.region }, b),
  "daytona-v0": (creds, b) => buildDaytonaSnapshot({ apiKey: creds.apiKey, apiUrl: creds.apiUrl, target: creds.target }, b),
  e2b: (creds, b) => buildE2BTemplate({ apiKey: creds.apiKey, domain: creds.domain }, b),
};

let queue: Promise<void> = Promise.resolve();

/** Replace every occurrence of a secret in a line (provider logs never carry keys, but just in case). */
function redact(line: string, secrets: string[]): string {
  let out = line;
  for (const s of secrets) if (s && s.length >= 8) out = out.split(s).join("***");
  return out.slice(0, 500);
}

export interface StartComputerImageBuildOptions {
  actor: string;
  force?: boolean;
}

/**
 * Queue a build of a published version on a provider: the record at once (queued), the build in
 * the background, one at a time; computer-image:changed on every status change. A build already
 * queued or running for that version and provider is returned as is. Refused when the provider has
 * no credentials on this instance (UNAVAILABLE).
 */
export async function startComputerImageBuild(
  polpoDir: string, id: string, versionRef: string, target: ComputerImageTarget, deps: ComputerImageBuildDeps, o: StartComputerImageBuildOptions,
): Promise<ComputerImageBuild> {
  if (!COMPUTER_IMAGE_TARGETS.includes(target)) throw new ComputerImageError(`Unknown provider "${target}" (${COMPUTER_IMAGE_TARGETS.join(", ")})`, "INVALID");
  const v = getComputerImageVersion(polpoDir, id, versionRef);
  const key = keyOf(polpoDir, id, v.semver, target);
  const running = active.get(key);
  if (running) return running.record;
  const creds = await deps.credentials(target);
  if ("error" in creds) throw new ComputerImageError(creds.error, "UNAVAILABLE");
  const previous = readBuilds(polpoDir, id).find((b) => b.version === v.semver && b.target === target);
  const record: ComputerImageBuild = {
    image: id, version: v.semver, target, providerName: v.providerName, status: "queued", queuedAt: new Date().toISOString(),
    by: o.actor, log: [], ...(o.force ? { force: true } : {}), attempts: (previous?.attempts ?? 0) + 1,
  };
  active.set(key, { record, polpoDir });
  saveBuild(polpoDir, record);
  notify({ polpoDir, id, action: "build", version: v.semver, target, status: "queued" });
  const builder = deps.builders?.[target] ?? DEFAULT_BUILDERS[target];
  const secrets = [creds.apiKey];
  let lastSave = 0;
  const push = (line: string) => {
    record.log = [...record.log, redact(line, secrets)].slice(-MAX_LOG_LINES);
    if (Date.now() - lastSave > 2000) { lastSave = Date.now(); saveBuild(polpoDir, record); }
  };
  const run = async () => {
    record.status = "building";
    record.startedAt = new Date().toISOString();
    push(`Building ${v.providerName} (${id} ${v.semver}) on ${TARGET_LABEL[target]}${o.force ? ", rebuilding it" : ""}`);
    saveBuild(polpoDir, record);
    notify({ polpoDir, id, action: "build", version: v.semver, target, status: "building" });
    try {
      await builder(creds, { name: v.providerName, steps: v.steps, force: o.force, log: push, onBuildLog: (l) => push(`| ${l}`) });
      record.status = "ready";
      push(`Ready: ${v.providerName}`);
    } catch (err) {
      record.status = "failed";
      record.error = redact(err instanceof Error ? err.message : String(err), secrets);
      push(`Failed: ${record.error}`);
    } finally {
      record.finishedAt = new Date().toISOString();
      record.durationMs = Date.parse(record.finishedAt) - Date.parse(record.startedAt!);
      active.delete(key);
      saveBuild(polpoDir, record);
      notify({ polpoDir, id, action: "build", version: v.semver, target, status: record.status });
    }
  };
  queue = queue.then(run, run);
  return { ...record };
}

/** Wait for the builds of this process to settle (tests, shutdown). */
export function computerImageBuildsIdle(): Promise<void> {
  return queue.then(() => undefined, () => undefined);
}

/** Every image a computer references (to refuse deleting one in use). */
export function computersUsingImage(id: string, computers: ReadonlyArray<{ id: string; imageRef?: ComputerImageRef }>): string[] {
  return computers.filter((c) => c.imageRef?.image === id).map((c) => c.id);
}
