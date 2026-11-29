import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useComputerImage, useComputerImages } from "../hooks/use-computer-images.js";
import { createMockClient, createMockStore, createWrapper } from "./helpers.js";
import type { ComputerImage, PolpoClient, PolpoStore } from "@polpo-ai/sdk";

const image = (production: string, hasChanges = false): ComputerImage => ({
  id: "img", createdAt: "2026-11-28T10:00:00Z", createdBy: "person:a@b.c",
  draft: { name: "Python data", description: "Data analysis", apt: [{ name: "ffmpeg", why: "Videos" }], pip: [], npm: [], rootSteps: [], userSteps: [] },
  state: { hasChanges, draft: { updatedAt: "2026-11-28T10:00:00Z", updatedBy: "x" }, latest: production,
    production: { version: 1, semver: production, createdAt: "2026-11-28T10:00:00Z", author: "x", hash: "h", base: "polpo-runner-vm-4", name: "Python data", description: "Data analysis", counts: { apt: 1, pip: 0, npm: 0, rootSteps: 0, userSteps: 0 } } },
  versions: [], events: [], builds: [],
});

describe("computer image hooks", () => {
  let client: PolpoClient;
  let store: PolpoStore;
  let wrapper: React.ComponentType<{ children: React.ReactNode }>;
  let current: ComputerImage;

  beforeEach(() => {
    current = image("1.0.0", true);
    client = createMockClient({
      getComputerImages: vi.fn().mockResolvedValue({ images: [{ id: "img", name: "Python data", description: "Data analysis", versions: 1, hasChanges: false, updatedAt: "x", builds: {} }], targets: [{ target: "e2b", label: "E2B", field: "template", available: true }] }),
      createComputerImage: vi.fn().mockResolvedValue(image("1.0.0")),
      getComputerImage: vi.fn().mockImplementation(async () => current),
      publishComputerImage: vi.fn().mockImplementation(async () => { current = image("1.1.0"); return { version: current.state.production, image: current }; }),
      buildComputerImage: vi.fn().mockResolvedValue({ image: "img", version: "1.1.0", target: "e2b", providerName: "polpo-img-img-1-1-0-abcdef", status: "queued", queuedAt: "x", by: "x", log: [], attempts: 1 }),
      diffComputerImage: vi.fn().mockResolvedValue({ from: "1.0.0", to: "draft", text: "1.0.0 → draft: +1 apt." }),
    });
    store = createMockStore();
    wrapper = createWrapper(client, store);
  });

  it("useComputerImages lists the images and the providers, and creates one", async () => {
    const { result } = renderHook(() => useComputerImages(), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.images.map((i) => i.id)).toEqual(["img"]);
    expect(result.current.targets[0]!.target).toBe("e2b");
    await act(async () => { await result.current.createImage({ id: "img2", name: "N", description: "D" }); });
    expect(client.createComputerImage).toHaveBeenCalledWith({ id: "img2", name: "N", description: "D" });
    expect(client.getComputerImages).toHaveBeenCalledTimes(2);
  });

  it("useComputerImage publishes, diffs and builds, refetching after a change", async () => {
    const { result } = renderHook(() => useComputerImage("img"), { wrapper });
    await waitFor(() => expect(result.current.image?.state.production?.semver).toBe("1.0.0"));
    expect((await result.current.diff()).text).toContain("+1 apt");
    let v: unknown;
    await act(async () => { v = await result.current.publish({ note: "jq" }); });
    expect(client.publishComputerImage).toHaveBeenCalledWith("img", { note: "jq" });
    expect((v as { semver: string }).semver).toBe("1.1.0");
    expect(result.current.image?.state.production?.semver).toBe("1.1.0");
    await act(async () => { await result.current.build("e2b"); });
    expect(client.buildComputerImage).toHaveBeenCalledWith("img", "e2b", {});
  });

  it("does nothing without an id", async () => {
    const { result } = renderHook(() => useComputerImage(undefined), { wrapper });
    expect(result.current.image).toBeUndefined();
    expect(client.getComputerImage).not.toHaveBeenCalled();
    await expect(result.current.publish()).rejects.toThrow("No computer image");
  });
});
