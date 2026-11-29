/**
 * The computer image card (MCP App, widgets/computer-image-card): the registry of computer images,
 * or one image — what it is for, its layers with why each item is there, production and the draft's
 * changes, its versions, and production's build on each provider with a Build button (calls
 * polpo_computer_image_build). Built from the REST shapes (GET /computer-images, /computer-images/:id);
 * the text form is what hosts without apps (and the model) read.
 */
import type { CardAppearance } from "./mcp-server/card-appearance.js";

export interface ComputerImageCardItem { name: string; why: string }
export interface ComputerImageCardStep { run: string; why: string }
export interface ComputerImageCardTarget { target: string; label: string; available: boolean; reason?: string }
export interface ComputerImageCardBuild { target: string; version: string; status: string; providerName: string; finishedAt?: string; startedAt?: string; queuedAt: string; error?: string }
export interface ComputerImageCardVersion { semver: string; createdAt: string; author: string; note?: string }

export interface ComputerImageListCard {
  kind: "computer-images";
  key: { createdAt: number; seq: number };
  generatedAt: string;
  images: Array<{ id: string; name: string; description: string; production?: string; latest?: string; hasChanges: boolean; builds: Record<string, string> }>;
  targets: ComputerImageCardTarget[];
  link?: string;
  appearance?: CardAppearance;
}

export interface ComputerImageDetailCard {
  kind: "computer-image";
  key: { createdAt: number; seq: number };
  generatedAt: string;
  image: {
    id: string; name: string; description: string;
    production?: string; latest?: string;
    draft: { hasChanges: boolean; summary?: string; nextVersion?: string; stale?: boolean };
    layers: { apt: ComputerImageCardItem[]; pip: ComputerImageCardItem[]; npm: ComputerImageCardItem[]; rootSteps: ComputerImageCardStep[]; userSteps: ComputerImageCardStep[] };
  };
  /** Newest first, at most 8. */
  versions: ComputerImageCardVersion[];
  /** Production's build per provider (one entry per target; status "none" when never built). */
  builds: Array<ComputerImageCardTarget & { status: string; providerName?: string; at?: string; error?: string }>;
  link?: string;
  appearance?: CardAppearance;
}

export type ComputerImageCard = ComputerImageListCard | ComputerImageDetailCard;

type Key = { createdAt: number; seq: number };

export function buildComputerImageListCard(i: { images: ComputerImageListCard["images"]; targets: ComputerImageCardTarget[]; key: Key; link?: string }): ComputerImageListCard {
  return {
    kind: "computer-images", key: i.key, generatedAt: new Date().toISOString(),
    images: i.images.map((x) => ({
      id: x.id, name: x.name, description: x.description, hasChanges: x.hasChanges, builds: { ...x.builds },
      ...(x.production ? { production: x.production } : {}), ...(x.latest ? { latest: x.latest } : {}),
    })),
    targets: i.targets.map((t) => ({ target: t.target, label: t.label, available: t.available, ...(t.reason ? { reason: t.reason } : {}) })),
    ...(i.link ? { link: i.link } : {}),
  };
}

export interface ComputerImageDetailInput {
  image: {
    id: string;
    draft: { name: string; description: string; apt: ComputerImageCardItem[]; pip: ComputerImageCardItem[]; npm: ComputerImageCardItem[]; rootSteps: ComputerImageCardStep[]; userSteps: ComputerImageCardStep[] };
    state: { production?: { semver: string }; latest?: string; hasChanges: boolean; summary?: string; nextVersion?: string; stale?: boolean };
    versions: ComputerImageCardVersion[];
    builds: ComputerImageCardBuild[];
  };
  targets: ComputerImageCardTarget[];
  key: Key;
  link?: string;
}

export function buildComputerImageDetailCard(i: ComputerImageDetailInput): ComputerImageDetailCard {
  const v = i.image;
  const prod = v.state.production?.semver;
  return {
    kind: "computer-image", key: i.key, generatedAt: new Date().toISOString(),
    image: {
      id: v.id, name: v.draft.name, description: v.draft.description,
      ...(prod ? { production: prod } : {}), ...(v.state.latest ? { latest: v.state.latest } : {}),
      draft: {
        hasChanges: v.state.hasChanges, ...(v.state.summary ? { summary: v.state.summary } : {}),
        ...(v.state.nextVersion ? { nextVersion: v.state.nextVersion } : {}), ...(v.state.stale ? { stale: true } : {}),
      },
      layers: {
        apt: v.draft.apt.map((p) => ({ name: p.name, why: p.why })), pip: v.draft.pip.map((p) => ({ name: p.name, why: p.why })), npm: v.draft.npm.map((p) => ({ name: p.name, why: p.why })),
        rootSteps: v.draft.rootSteps.map((s) => ({ run: s.run, why: s.why })), userSteps: v.draft.userSteps.map((s) => ({ run: s.run, why: s.why })),
      },
    },
    versions: v.versions.slice(0, 8).map((x) => ({ semver: x.semver, createdAt: x.createdAt, author: x.author, ...(x.note ? { note: x.note } : {}) })),
    builds: i.targets.map((t) => {
      const b = prod ? v.builds.find((x) => x.version === prod && x.target === t.target) : undefined;
      return {
        target: t.target, label: t.label, available: t.available, ...(t.reason ? { reason: t.reason } : {}),
        status: b?.status ?? "none", ...(b ? { providerName: b.providerName } : {}),
        ...(b?.finishedAt ?? b?.startedAt ?? b?.queuedAt ? { at: b?.finishedAt ?? b?.startedAt ?? b?.queuedAt } : {}), ...(b?.error ? { error: b.error } : {}),
      };
    }),
    ...(i.link ? { link: i.link } : {}),
  };
}

export function computerImageCardText(c: ComputerImageCard): string {
  if (c.kind === "computer-images") {
    if (!c.images.length) return "No computer images yet.";
    return [
      "Computer images:",
      ...c.images.map((x) => `- ${x.name} [${x.id}]: ${x.production ? `production ${x.production}` : "not published"}${x.hasChanges ? ", draft has changes" : ""}`
        + `${Object.keys(x.builds).length ? ` · ${Object.entries(x.builds).map(([t, s]) => `${t} ${s}`).join(", ")}` : ""} — ${x.description}`),
      ...(c.link ? [`Dashboard: ${c.link}`] : []),
    ].join("\n");
  }
  const x = c.image;
  const lines = [
    `Computer image ${x.name} [${x.id}]: ${x.production ? `production ${x.production}` : "not published yet"}. ${x.description}`,
    x.draft.hasChanges ? `Draft: ${x.draft.summary ?? "unpublished changes"}${x.draft.nextVersion ? ` (would publish ${x.draft.nextVersion})` : ""}.` : "Draft: no changes.",
  ];
  for (const l of ["apt", "pip", "npm"] as const) if (x.layers[l].length) lines.push(`${l}: ${x.layers[l].map((p) => `${p.name} (${p.why})`).join("; ")}`);
  for (const l of ["rootSteps", "userSteps"] as const) if (x.layers[l].length) lines.push(`${l === "rootSteps" ? "root steps" : "user steps"}: ${x.layers[l].map((s) => `${s.run} (${s.why})`).join("; ")}`);
  if (x.production) lines.push(`Builds of ${x.production}: ${c.builds.map((b) => `${b.label} ${b.status}${b.available ? "" : " (not available here)"}`).join(", ")}`);
  if (c.versions.length) lines.push(`Versions: ${c.versions.map((v) => v.semver).join(", ")}`);
  if (c.link) lines.push(`Dashboard: ${c.link}`);
  return lines.join("\n");
}
