/**
 * Computer images (/computer-images): the versioned registry of ready-made machine images for
 * computers — the Polpo runner recipe plus apt / pip / npm packages and extra steps, each with why it
 * is there — with versions like skills' (draft, publish, diff, rollback, restore) and builds per
 * provider (Daytona v2 image, Daytona v0 snapshot, E2B template).
 */

/** Where a version is built: Daytona v2 (an image), Daytona v0 (a snapshot), E2B (a template). */
export type ComputerImageTarget = "daytona-v2" | "daytona-v0" | "e2b";
export type ComputerImageBump = "major" | "minor" | "patch";
export type ComputerImageBuildStatus = "queued" | "building" | "ready" | "failed";
export type ComputerImageLayer = "apt" | "pip" | "npm" | "rootSteps" | "userSteps";

/** A package, optionally pinned (apt name=version, pip name==version, npm name@version), and why it is in the image. */
export interface ComputerImagePackage { name: string; why: string }
/** An extra shell step and why it is in the image. */
export interface ComputerImageStep { run: string; why: string }

export interface ComputerImageSpec {
  name: string;
  /** What the image is for. */
  description: string;
  apt: ComputerImagePackage[];
  pip: ComputerImagePackage[];
  npm: ComputerImagePackage[];
  rootSteps: ComputerImageStep[];
  userSteps: ComputerImageStep[];
}

/** A change: fields left out stay (a list replaces that list; null empties it). */
export type ComputerImageSpecInput = Partial<{ [K in keyof ComputerImageSpec]: K extends "name" | "description" ? string : ComputerImageSpec[K] | null }>;

export interface ComputerImageVersion {
  version: number;
  semver: string;
  createdAt: string;
  author: string;
  note?: string;
  bump?: ComputerImageBump | "custom" | "initial";
  previous?: string;
  restoredFrom?: string;
  hash: string;
  /** The Polpo runner recipe revision it was composed on. */
  base: string;
  name: string;
  description: string;
  counts: Record<ComputerImageLayer, number>;
}

export interface ComputerImageDraftMeta { updatedAt: string; updatedBy: string; base?: number; restoredFrom?: string }

export interface ComputerImageState {
  production?: ComputerImageVersion;
  latest?: string;
  hasChanges: boolean;
  summary?: string;
  suggestedBump?: ComputerImageBump;
  nextVersion?: string;
  stale?: boolean;
  draft: ComputerImageDraftMeta;
}

export interface ComputerImageEvent {
  id: string;
  action: "created" | "publish" | "rollback" | "restore" | "discard";
  from?: string;
  to?: string;
  actor: string;
  at: string;
  note?: string;
}

export interface ComputerImageBuild {
  image: string;
  version: string;
  target: ComputerImageTarget;
  /** The provider-side name (the same on every provider). */
  providerName: string;
  status: ComputerImageBuildStatus;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  by: string;
  /** The last lines of its log. */
  log: string[];
  error?: string;
  force?: boolean;
  attempts: number;
}

export interface ComputerImageTargetInfo {
  target: ComputerImageTarget;
  label: string;
  field: "image" | "snapshot" | "template";
  /** This instance can build there (its sandbox provider has a key, and Daytona the right service). */
  available: boolean;
  reason?: string;
}

export interface ComputerImageSummary {
  id: string;
  name: string;
  description: string;
  production?: string;
  latest?: string;
  versions: number;
  hasChanges: boolean;
  updatedAt: string;
  builds: Partial<Record<ComputerImageTarget, ComputerImageBuildStatus>>;
}

export interface ComputerImageList { images: ComputerImageSummary[]; targets: ComputerImageTargetInfo[] }

export interface ComputerImage {
  id: string;
  draft: ComputerImageSpec;
  state: ComputerImageState;
  /** Newest first. */
  versions: ComputerImageVersion[];
  events: ComputerImageEvent[];
  builds: ComputerImageBuild[];
  createdAt: string;
  createdBy: string;
}

export interface ComputerImageVersionDetail extends ComputerImageVersion {
  spec: ComputerImageSpec;
  /** The steps every provider builds: the runner's, then the layers. */
  steps: { baseImage: string; root: string[]; user: string[] };
  providerName: string;
  builds: ComputerImageBuild[];
  dockerfile: string;
}

export interface ComputerImageVersionList {
  id: string;
  versions: ComputerImageVersion[];
  production?: string;
  latest?: string;
  state: ComputerImageState;
  events: ComputerImageEvent[];
}

export interface ComputerImageItemChange<T> { key: string; from: T; to: T; what: Array<"version" | "why"> }
export interface ComputerImageLayerDiff<T> { added: T[]; removed: T[]; changed: ComputerImageItemChange<T>[] }

export interface ComputerImageDiff {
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
  base?: { from?: string; to?: string };
  /** The diff in plain words. */
  text: string;
}

/** A computer's registry image, as GET /computers/:id shows it (registryImage). */
export interface ComputerRegistryImage {
  image: string;
  name?: string;
  requested: string;
  version?: string;
  target?: ComputerImageTarget;
  providerName?: string;
  field?: "image" | "snapshot" | "template";
  build?: { status: ComputerImageBuildStatus; finishedAt?: string; error?: string };
  production?: string;
  newer?: string;
  warning?: string;
}

/** computer-image:changed */
export interface ComputerImageChangedEvent {
  id: string;
  action: "created" | "draft" | "published" | "rolled-back" | "restored" | "discarded" | "deleted" | "build";
  version?: string;
  target?: ComputerImageTarget;
  status?: ComputerImageBuildStatus;
}
