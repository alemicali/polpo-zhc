/**
 * Computers → Images: the list (production, draft changes, builds per provider), an image's page
 * (recipe editor with why per item, save and publish), the versions panel (draft diff, compare two,
 * rollback, restore) and the builds panel (Build on a provider, status, log). The SDK hooks are
 * mocked: these test the screens.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ComputerImage, ComputerImageDiff } from "@polpo-ai/react";

const state = vi.hoisted(() => ({
  list: {} as Record<string, unknown>,
  image: {} as Record<string, unknown>,
}));
vi.mock("@polpo-ai/react", () => ({
  useComputerImages: () => state.list,
  useComputerImage: () => state.image,
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }) }));

import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ComputerImagesPage } from "../src/pages/computer-images";
import { ComputerImageDetailPage } from "../src/pages/computer-image-detail";
import { ComputerImageVersionsPanel } from "../src/components/computer-images/image-versions-panel";
import { ComputerImageBuildsPanel } from "../src/components/computer-images/image-builds-panel";
import { validateRecipe, recipeInput } from "../src/lib/computer-images";

const TARGETS = [
  { target: "daytona-v2", label: "Daytona v2", field: "image", available: true },
  { target: "daytona-v0", label: "Daytona v0", field: "snapshot", available: false, reason: "This instance's Daytona uses v2" },
  { target: "e2b", label: "E2B", field: "template", available: true },
] as const;

const version = (semver: string, n: number) => ({
  version: n, semver, createdAt: "2026-11-28T10:00:00Z", author: "person:ale@x.it", hash: "abc", base: "polpo-runner-vm-4", name: "Python data", description: "Data",
  counts: { apt: 1, pip: 1, npm: 0, rootSteps: 0, userSteps: 0 },
});

const IMAGE: ComputerImage = {
  id: "python-data", createdAt: "2026-11-28T10:00:00Z", createdBy: "person:ale@x.it",
  draft: { name: "Python data", description: "Data analysis", apt: [{ name: "ffmpeg", why: "Videos" }, { name: "jq", why: "JSON" }], pip: [{ name: "pandas", why: "Dataframes" }], npm: [], rootSteps: [], userSteps: [] },
  state: { hasChanges: true, summary: "+1 apt", suggestedBump: "minor", nextVersion: "1.2.0", latest: "1.1.0", production: version("1.1.0", 2), draft: { updatedAt: "2026-11-28T11:00:00Z", updatedBy: "polpo" } },
  versions: [version("1.1.0", 2), version("1.0.0", 1)],
  events: [{ id: "e1", action: "created", actor: "polpo", at: "2026-11-28T09:00:00Z" }, { id: "e2", action: "publish", from: "1.0.0", to: "1.1.0", actor: "polpo", at: "2026-11-28T10:00:00Z" }],
  builds: [{ image: "python-data", version: "1.1.0", target: "daytona-v2", providerName: "polpo-img-python-data-1-1-0-abcdef", status: "ready", queuedAt: "2026-11-28T10:00:00Z", finishedAt: "2026-11-28T10:09:00Z", by: "polpo", log: ["Building", "Ready"], attempts: 1 }],
};

const DIFF: ComputerImageDiff = {
  from: "1.1.0", to: "draft", fields: [], identical: false, summary: { added: 1, removed: 0, changed: 1, fields: 0 }, text: "",
  layers: {
    apt: { added: [{ name: "jq", why: "JSON" }], removed: [], changed: [] },
    pip: { added: [], removed: [], changed: [{ key: "pandas", from: { name: "pandas==2.2.3", why: "Dataframes" }, to: { name: "pandas", why: "Dataframes" }, what: ["version"] }] },
    npm: { added: [], removed: [], changed: [] }, rootSteps: { added: [], removed: [], changed: [] }, userSteps: { added: [], removed: [], changed: [] },
  },
};

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  state.list = {
    images: [{ id: "python-data", name: "Python data", description: "Data analysis", production: "1.1.0", latest: "1.1.0", versions: 2, hasChanges: true, updatedAt: "x", builds: { "daytona-v2": "ready" } }],
    targets: TARGETS, isLoading: false, error: null, refetch: vi.fn(), createImage: vi.fn(async () => IMAGE), deleteImage: vi.fn(),
  };
  state.image = {
    image: IMAGE, isLoading: false, error: null, refetch: vi.fn(),
    saveDraft: vi.fn(async () => IMAGE), publish: vi.fn(async () => version("1.2.0", 3)), rollback: vi.fn(async () => version("1.0.0", 1)),
    restore: vi.fn(async () => IMAGE), discardDraft: vi.fn(async () => true), diff: vi.fn(async () => DIFF), version: vi.fn(), build: vi.fn(async () => ({})),
  };
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const render = async (path: string) => {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/computers/images" element={<ComputerImagesPage />} />
          <Route path="/computers/images/:id" element={<ComputerImageDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  await flush();
};
const button = (label: string | RegExp) => [...document.querySelectorAll("button")].find((b) => (typeof label === "string" ? b.textContent?.trim() === label || b.getAttribute("aria-label") === label : label.test(b.textContent ?? "") || label.test(b.getAttribute("aria-label") ?? "")));
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

test("the list: each image with production, draft changes and production's builds per available provider", async () => {
  await render("/computers/images");
  const row = container.querySelector('[data-image="python-data"]')!;
  expect(row.textContent).toContain("Python data");
  expect(row.textContent).toContain("1.1.0");
  expect(row.textContent).toContain("Draft has changes");
  expect(row.querySelector('[data-build="daytona-v2"]')!.textContent).toBe("Daytona v2 · Ready");
  expect(row.querySelector('[data-build="e2b"]')!.textContent).toBe("E2B · Not built");
  expect(row.querySelector('[data-build="daytona-v0"]')).toBeNull();
  expect(container.querySelector('[data-testid="image-targets"]')!.textContent).toContain("Daytona v0 not available (This instance's Daytona uses v2)");
});

test("the recipe: add a package, why is required, save sends the trimmed recipe", async () => {
  await render("/computers/images/python-data");
  expect(container.querySelector('[data-testid="image-header-production"]')!.textContent).toBe("Production 1.1.0");
  await act(async () => { button("Add to npm packages (global)")!.click(); });
  const pkg = container.querySelector('input[aria-label="npm package 1"]') as HTMLInputElement;
  await type(pkg, " typescript ");
  await act(async () => { (container.querySelector('[data-testid="save-draft"]') as HTMLButtonElement).click(); });
  expect(container.textContent).toContain("Why is it in the image?");
  expect((state.image.saveDraft as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  await type(container.querySelectorAll('[data-row="npm.0"] input')[1] as HTMLInputElement, "Type-checks scripts");
  await act(async () => { (container.querySelector('[data-testid="save-draft"]') as HTMLButtonElement).click(); });
  await flush();
  expect(state.image.saveDraft).toHaveBeenCalledWith(expect.objectContaining({ npm: [{ name: "typescript", why: "Type-checks scripts" }], apt: IMAGE.draft.apt }));
});

test("versions: the draft's diff in words, compare two versions, rollback and restore ask first", async () => {
  const actions = state.image as never;
  await act(async () => {
    root.render(<MemoryRouter><ComputerImageVersionsPanel image={IMAGE} actions={actions} onPublish={vi.fn()} /></MemoryRouter>);
  });
  await flush();
  const diff = container.querySelector('[data-testid="image-diff"]')!;
  expect(diff.querySelector('[data-layer="apt"] [data-change="added"]')!.textContent).toContain("jq");
  expect(diff.querySelector('[data-layer="pip"] [data-change="changed"]')!.textContent).toContain("pandas==2.2.3 → pandas");
  expect(state.image.diff).toHaveBeenCalledWith("production", "draft");
  // compare two: older first
  await act(async () => { (container.querySelector('[aria-label="Select version 1.1.0 to compare"]') as HTMLButtonElement).click(); });
  await act(async () => { (container.querySelector('[aria-label="Select version 1.0.0 to compare"]') as HTMLButtonElement).click(); });
  await flush();
  expect(state.image.diff).toHaveBeenCalledWith("1.0.0", "1.1.0");
  await act(async () => { (container.querySelector('[data-testid="image-rollback"]') as HTMLButtonElement).click(); });
  expect(document.body.textContent).toContain("Roll production back to 1.0.0?");
  await act(async () => { button("Roll back")!.click(); });
  await flush();
  expect(state.image.rollback).toHaveBeenCalledWith({ to: "1.0.0" });
  await act(async () => { button("Restore version 1.0.0 into the draft")!.click(); });
  await act(async () => { button("Restore")!.click(); });
  await flush();
  expect(state.image.restore).toHaveBeenCalledWith("1.0.0");
  expect(container.querySelector('[data-testid="image-history"]')!.textContent).toContain("1.0.0 → 1.1.0");
});

test("builds: production per provider, Build where this instance can, its log", async () => {
  const onBuild = vi.fn(async () => ({}));
  await act(async () => {
    root.render(<ComputerImageBuildsPanel image={IMAGE} targets={[...TARGETS]} onBuild={onBuild} />);
  });
  const v2 = container.querySelector('[data-target="daytona-v2"]')!;
  expect(v2.getAttribute("data-status")).toBe("ready");
  expect(v2.textContent).toContain("polpo-img-python-data-1-1-0-abcdef");
  const v0 = container.querySelector('[data-target="daytona-v0"]')!;
  expect(v0.textContent).toContain("This instance's Daytona uses v2");
  expect(v0.querySelector("button")).toBeNull();
  await act(async () => { button("Build 1.1.0 on E2B")!.click(); });
  await flush();
  expect(onBuild).toHaveBeenCalledWith("e2b", { version: "1.1.0" });
  await act(async () => { button(/Log \(2 lines\)/)!.click(); });
  expect(container.querySelector('[data-testid="build-log"]')!.textContent).toBe("Building\nReady");
});

test("recipe validation helpers: package names and notes", () => {
  const r = { ...IMAGE.draft, apt: [{ name: "bad; rm", why: "x" }], pip: [{ name: "pandas", why: "" }] };
  expect(validateRecipe(r)).toMatchObject({ "apt.0.name": expect.stringContaining("Not a apt package name"), "pip.0.why": "Why is it in the image?" });
  expect(recipeInput({ ...IMAGE.draft, name: " N " }).name).toBe("N");
});
