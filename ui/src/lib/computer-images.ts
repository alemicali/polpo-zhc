/** Computer images in the dashboard: labels, the recipe form and its validation (pure helpers). */
import type { ComputerImageBuildStatus, ComputerImageLayer, ComputerImagePackage, ComputerImageSpec, ComputerImageStep, ComputerImageTarget } from "@polpo-ai/react";

export const LAYER_LABELS: Record<ComputerImageLayer, string> = {
  apt: "apt packages", pip: "pip packages", npm: "npm packages (global)", rootSteps: "Steps as root", userSteps: "Steps as the user",
};

export const TARGET_LABELS: Record<ComputerImageTarget, string> = { "daytona-v2": "Daytona v2", "daytona-v0": "Daytona v0", e2b: "E2B" };

export const BUILD_STATUS_LABELS: Record<ComputerImageBuildStatus | "none", string> = {
  none: "Not built", queued: "Queued", building: "Building", ready: "Ready", failed: "Failed",
};

/** A build status as a badge's token classes. */
export function buildTone(status: ComputerImageBuildStatus | "none" | undefined): string {
  if (status === "ready") return "text-success border-success/30 bg-success/10";
  if (status === "failed") return "text-destructive border-destructive/30 bg-destructive/10";
  if (status === "queued" || status === "building") return "text-info border-info/30 bg-info/10";
  return "text-muted-foreground";
}

/** What always comes with an image (the Polpo runner recipe). */
export const RUNNER_BASE_NOTE = "Always included: the Polpo runner — Google Chrome, the XFCE desktop, rclone and mountpoint-s3, Tailscale, node 22, pnpm, python3, git, agent-browser.";

export const IMAGE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

const PACKAGE_PATTERNS: Record<"apt" | "pip" | "npm", RegExp> = {
  apt: /^[a-z0-9][a-z0-9+.-]*(:[a-z0-9]+)?(=[A-Za-z0-9.+~:-]+)?$/,
  pip: /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,._-]+\])?((==|>=|<=|~=|!=|>|<)[A-Za-z0-9.*+!-]+(,(==|>=|<=|~=|!=|>|<)[A-Za-z0-9.*+!-]+)*)?$/,
  npm: /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[A-Za-z0-9.^~*+-]+)?$/,
};
export const PACKAGE_PLACEHOLDERS = { apt: "ffmpeg", pip: "pandas==2.2.3", npm: "typescript" } as const;

/** The editor's copy of a spec (rows may be half-filled while typing). */
export type RecipeForm = ComputerImageSpec;

export const emptyRecipe = (): RecipeForm => ({ name: "", description: "", apt: [], pip: [], npm: [], rootSteps: [], userSteps: [] });

/** Problems per field ("apt.0.name": …), empty when the recipe can be saved. */
export function validateRecipe(r: RecipeForm): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!r.name.trim()) errors.name = "A name";
  if (!r.description.trim()) errors.description = "Say what the image is for";
  for (const l of ["apt", "pip", "npm"] as const) {
    const seen = new Set<string>();
    r[l].forEach((p: ComputerImagePackage, i) => {
      const n = p.name.trim();
      if (!PACKAGE_PATTERNS[l].test(n)) errors[`${l}.${i}.name`] = `Not a ${l} package name (e.g. ${PACKAGE_PLACEHOLDERS[l]})`;
      else if (seen.has(n.toLowerCase())) errors[`${l}.${i}.name`] = "Listed twice";
      seen.add(n.toLowerCase());
      if (!p.why.trim()) errors[`${l}.${i}.why`] = "Why is it in the image?";
    });
  }
  for (const l of ["rootSteps", "userSteps"] as const) {
    r[l].forEach((s: ComputerImageStep, i) => {
      if (!s.run.trim()) errors[`${l}.${i}.run`] = "A shell command";
      if (!s.why.trim()) errors[`${l}.${i}.why`] = "Why is it in the image?";
    });
  }
  return errors;
}

/** The recipe as the API takes it (trimmed). */
export function recipeInput(r: RecipeForm): ComputerImageSpec {
  const pk = (list: ComputerImagePackage[]) => list.map((p) => ({ name: p.name.trim(), why: p.why.trim() }));
  const st = (list: ComputerImageStep[]) => list.map((s) => ({ run: s.run.trim(), why: s.why.trim() }));
  return { name: r.name.trim(), description: r.description.trim(), apt: pk(r.apt), pip: pk(r.pip), npm: pk(r.npm), rootSteps: st(r.rootSteps), userSteps: st(r.userSteps) };
}

/** Whether two recipes are the same (the editor has unsaved changes when not). */
export function sameRecipe(a: RecipeForm, b: RecipeForm): boolean {
  return JSON.stringify(recipeInput(a)) === JSON.stringify(recipeInput(b));
}
