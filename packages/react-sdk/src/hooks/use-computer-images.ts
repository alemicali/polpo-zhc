import { useCallback, useEffect, useRef, useState } from "react";
import { usePolpoContext } from "../provider/polpo-context.js";
import { useEvents } from "./use-events.js";
import type {
  ComputerImage, ComputerImageBuild, ComputerImageBump, ComputerImageDiff, ComputerImageList, ComputerImageSpecInput, ComputerImageSummary, ComputerImageTarget,
  ComputerImageTargetInfo, ComputerImageVersion, ComputerImageVersionDetail,
} from "@polpo-ai/sdk";

/** Live: an image changed (draft, publish, rollback, restore, discard, delete) or one of its builds moved on. */
const IMAGE_EVENTS = ["computer-image:changed"];

/** Refetch when computer-image:changed arrives (after the first load); with `id`, only that image's. */
function useRefetchOn(refetch: () => void, id?: string) {
  const { events } = useEvents(IMAGE_EVENTS, 1);
  const last = events.at(-1);
  const handled = useRef(last?.id);
  useEffect(() => {
    if (!last?.id || handled.current === last.id) return;
    handled.current = last.id;
    const of = (last.data as { id?: string } | undefined)?.id;
    if (!id || !of || of === id) refetch();
  }, [last, refetch, id]);
}

export interface UseComputerImagesReturn {
  images: ComputerImageSummary[];
  /** The providers this instance can build on (and why not). */
  targets: ComputerImageTargetInfo[];
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** Create an image (its draft; publish: true publishes 1.0.0 at once). Every package and step needs why. */
  createImage: (input: { id: string; name: string; description: string } & ComputerImageSpecInput & { publish?: boolean; note?: string }) => Promise<ComputerImage>;
  /** Delete an image (refused while a computer uses it). */
  deleteImage: (id: string) => Promise<void>;
}

/** The computer images (ready-made, versioned machine images), live: changes and builds refresh them. */
export function useComputerImages(): UseComputerImagesReturn {
  const { client } = usePolpoContext();
  const [data, setData] = useState<ComputerImageList>({ images: [], targets: [] });
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const refetch = useCallback(async () => {
    try {
      setData(await client.getComputerImages());
      setError(null);
    } catch (err) {
      setError(err as Error);
    }
  }, [client]);
  useEffect(() => {
    setIsLoading(true);
    refetch().finally(() => setIsLoading(false));
  }, [refetch]);
  useRefetchOn(() => { void refetch(); });
  const createImage = useCallback(async (input: Parameters<UseComputerImagesReturn["createImage"]>[0]) => {
    const r = await client.createComputerImage(input);
    await refetch();
    return r;
  }, [client, refetch]);
  const deleteImage = useCallback(async (id: string) => {
    await client.deleteComputerImage(id);
    await refetch();
  }, [client, refetch]);
  return { images: data.images, targets: data.targets, isLoading, error, refetch, createImage, deleteImage };
}

export interface UseComputerImageReturn {
  /** The draft, its state against production, the versions (newest first), events and builds. */
  image: ComputerImage | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
  /** Change the draft (fields left out stay); publish: true publishes at once. */
  saveDraft: (input: ComputerImageSpecInput & { publish?: boolean; note?: string; bump?: ComputerImageBump; version?: string }) => Promise<ComputerImage>;
  /** Publish the draft as a new version in production. */
  publish: (o?: { bump?: ComputerImageBump; version?: string; note?: string }) => Promise<ComputerImageVersion>;
  /** Production back to an earlier version (default: the one before). */
  rollback: (o?: { to?: string; note?: string }) => Promise<ComputerImageVersion>;
  /** A version's spec back into the draft (publish: true publishes it at once). */
  restore: (version: string, o?: { publish?: boolean; note?: string }) => Promise<ComputerImage>;
  /** Throw the draft away. */
  discardDraft: () => Promise<boolean>;
  /** What changed between two sides: versions, "draft", "production", "latest". */
  diff: (from?: string, to?: string) => Promise<ComputerImageDiff>;
  /** One version in full (steps, Dockerfile, provider name, builds). */
  version: (version: string) => Promise<ComputerImageVersionDetail>;
  /** Build a published version (default production) on a provider: the queued build. */
  build: (target: ComputerImageTarget, o?: { version?: string; force?: boolean }) => Promise<ComputerImageBuild>;
}

/**
 * One computer image's lifecycle, like a skill's: the draft, publish (bump + note), rollback,
 * restore, discard, diffs, a version in full; and its builds per provider. Live:
 * computer-image:changed refetches it (a build's status too).
 */
export function useComputerImage(id: string | undefined): UseComputerImageReturn {
  const { client } = usePolpoContext();
  const [state, setState] = useState<{ key: string; image?: ComputerImage; error: Error | null } | null>(null);
  const key = id ?? "";
  const refetch = useCallback(async () => {
    if (!id) return;
    try {
      setState({ key: id, image: await client.getComputerImage(id), error: null });
    } catch (err) {
      setState({ key: id, error: err as Error });
    }
  }, [client, id]);
  useEffect(() => { void refetch(); }, [refetch]);
  useRefetchOn(() => { void refetch(); }, id);
  const need = () => { if (!id) throw new Error("No computer image"); return id; };
  const after = async <T,>(p: Promise<T>): Promise<T> => { const r = await p; await refetch(); return r; };
  const current = state?.key === key ? state : null;
  return {
    image: current?.image,
    isLoading: !!id && !current,
    error: current?.error ?? null,
    refetch,
    saveDraft: (input) => after(client.updateComputerImage(need(), input)),
    publish: async (o) => (await after(client.publishComputerImage(need(), o ?? {}))).version,
    rollback: async (o) => (await after(client.rollbackComputerImage(need(), o ?? {}))).to,
    restore: async (version, o) => (await after(client.restoreComputerImageVersion(need(), version, o ?? {}))).image,
    discardDraft: async () => (await after(client.discardComputerImageDraft(need()))).discarded,
    diff: (from, to) => client.diffComputerImage(need(), { ...(from ? { from } : {}), ...(to ? { to } : {}) }),
    version: (version) => client.getComputerImageVersion(need(), version),
    build: (target, o) => after(client.buildComputerImage(need(), target, o ?? {})),
  };
}
