import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("@polpo-ai/react", () => ({
  useEvents: () => ({ events: [] }),
  useAgents: () => ({ agents: [], isLoading: false }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

import { MemoryRouter } from "react-router-dom";
import { FilesPage } from "../src/pages/files";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { resetVaultCatalogCache } from "../src/hooks/use-vault-catalog";
import { FILES_SIDEBAR_KEY, readFilesSidebarOpen, writeFilesSidebarOpen } from "../src/lib/files-sidebar";

const ROOTS = [
  { id: "workspace", name: "Workspace", path: ".", absolutePath: "/srv/project", description: "Project files", icon: "folder" },
  {
    id: "storage:research", name: "research", path: ".polpo/mounts/research", absolutePath: "/srv/project/.polpo/mounts/research",
    description: "Bucket · not mounted on this server", icon: "cloud", kind: "volume", volumeKind: "bucket", volumeId: "e1", browsable: false, readOnly: false,
  },
];

const ENTRY = {
  id: "e1", name: "research", slug: "research", provider: "s3", endpoint: "https://acct.r2.cloudflarestorage.com", region: "auto",
  bucket: "research", driver: "rclone", readOnly: false, enabled: true, grants: [],
  keys: { credentials: "set", sandboxCredentials: "not set", temporaryToken: "not set" },
  mount: { entryId: "e1", slug: "research", state: "error", path: "/srv/project/.polpo/mounts/research", error: "rclone: 403 Forbidden (check the access key)", since: "2026-11-28T00:00:00Z", restarts: 2 },
  createdAt: "2026-11-28T00:00:00Z", updatedAt: "2026-11-28T00:00:00Z",
};

function json(data: unknown) {
  return new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { "content-type": "application/json" } });
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  resetVaultCatalogCache();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.includes("/api/v1/files/roots")) return json({ roots: ROOTS });
    if (url.includes("/api/v1/files/list")) return json({ entries: [] });
    if (url.includes("/api/v1/vault-catalog")) return json([]);
    if (url.includes("/api/v1/storage")) return json([ENTRY]);
    return json({});
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function renderFiles(path: string) {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[`/files?path=${encodeURIComponent(path)}`]}>
        <TooltipProvider><FilesPage /></TooltipProvider>
      </MemoryRouter>,
    );
  });
  // roots, storage status and the listing resolve
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

const toggle = () => container.querySelector<HTMLButtonElement>('button[aria-label="Show volumes"], button[aria-label="Hide volumes"]')!;

describe("Files: Volumes sidebar", () => {
  test("is open on a first visit, and the person's choice is kept", async () => {
    await renderFiles(".");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(toggle().getAttribute("aria-label")).toBe("Hide volumes");
    expect(container.textContent).toContain("research");

    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(localStorage.getItem(FILES_SIDEBAR_KEY)).toBe("closed");

    // a new visit keeps it closed
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderFiles(".");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");

    await act(async () => toggle().click());
    expect(localStorage.getItem(FILES_SIDEBAR_KEY)).toBe("open");
  });

  test("default and saved choice, narrow screens, blocked storage", () => {
    expect(readFilesSidebarOpen(false)).toBe(true);
    expect(readFilesSidebarOpen(true)).toBe(false);
    writeFilesSidebarOpen(false);
    expect(readFilesSidebarOpen(false)).toBe(false);
    writeFilesSidebarOpen(true);
    expect(readFilesSidebarOpen(true)).toBe(true);
    localStorage.setItem(FILES_SIDEBAR_KEY, "garbage");
    expect(readFilesSidebarOpen(false)).toBe(true);

    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    expect(readFilesSidebarOpen(false)).toBe(true);
    expect(() => writeFilesSidebarOpen(false)).not.toThrow();
    getItem.mockRestore();
    setItem.mockRestore();
  });
});

describe("Files: a bucket browsed directly (not mounted on this server)", () => {
  const DIRECT_ROOTS = [ROOTS[0], {
    ...ROOTS[1], description: "Bucket · browsed directly", browsable: true, browsing: "direct",
    browsingReason: "This server cannot mount buckets: it runs with NoNewPrivileges",
  }];
  const DIRECT_ENTRY = { ...ENTRY, browsing: "direct", mount: { ...ENTRY.mount, state: "direct", error: undefined, reason: DIRECT_ROOTS[1].browsingReason } };

  test("lists it like a mounted one, with a small direct mark and thumbnails", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/api/v1/files/roots")) return json({ roots: DIRECT_ROOTS });
      if (url.includes("/api/v1/files/list")) return json({ path: ".polpo/mounts/research", entries: [
        { name: "reports", type: "directory" },
        { name: "photo.png", type: "file", size: 2048, mimeType: "image/png", modifiedAt: "2026-11-28T10:00:00Z" },
      ] });
      if (url.includes("/api/v1/storage")) return json([DIRECT_ENTRY]);
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    localStorage.setItem("polpo-files-view", "rows");
    await renderFiles(".polpo/mounts/research");
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.textContent).toContain("photo.png");
    expect(container.textContent).toContain("reports");
    const mark = [...container.querySelectorAll("span")].find((s) => s.textContent === "direct");
    expect(mark?.getAttribute("title")).toContain("NoNewPrivileges");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/v1/files/list?path=.polpo%2Fmounts%2Fresearch"))).toBe(true);
    // image tiles ask for the small cached thumbnail
    expect(container.querySelector<HTMLImageElement>('img[alt="photo.png"]')?.getAttribute("src")).toContain("thumb=1");
  });

  test("when browsing it directly fails too, says so with the error", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/api/v1/files/roots")) return json({ roots: DIRECT_ROOTS });
      if (url.includes("/api/v1/files/list")) {
        return new Response(JSON.stringify({ ok: false, error: "Listing research: the bucket refused access (check its keys): AccessDenied" }), { status: 502 });
      }
      if (url.includes("/api/v1/storage")) return json([DIRECT_ENTRY]);
      return json({});
    }));
    await renderFiles(".polpo/mounts/research");
    const notice = container.querySelector('[role="status"]');
    expect(notice?.textContent).toContain("research could not be browsed");
    expect(notice?.textContent).toContain("it runs with NoNewPrivileges");
    expect(notice?.textContent).toContain("the bucket refused access (check its keys): AccessDenied");
    expect([...container.querySelectorAll("button")].some((b) => b.textContent?.includes("Retry"))).toBe(true);
  });
});

describe("Files: a volume not browsed on this server", () => {
  test("says so, shows the mount error and links its storage settings", async () => {
    await renderFiles(".polpo/mounts/research");
    const notice = container.querySelector('[role="status"]');
    expect(notice?.textContent).toContain("research is not browsed on this server");
    expect(notice?.textContent).toContain("Mount error: rclone: 403 Forbidden (check the access key)");
    expect(container.textContent).not.toContain("Empty directory");

    const settings = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Open storage settings"));
    expect(settings).toBeTruthy();
    await act(async () => settings!.click());
    for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    // the volume's settings dialog opens on this entry
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain("research");
  });

  test("without a mount error it says how to mount it", async () => {
    const unmounted = { ...ENTRY, enabled: false, mount: { ...ENTRY.mount, state: "unmounted", error: undefined } };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/api/v1/files/roots")) return json({ roots: ROOTS });
      if (url.includes("/api/v1/files/list")) return json({ entries: [] });
      if (url.includes("/api/v1/storage")) return json([unmounted]);
      return json({});
    }));
    await renderFiles(".polpo/mounts/research");
    const notice = container.querySelector('[role="status"]');
    expect(notice?.textContent).toContain("research is not browsed on this server");
    expect(notice?.textContent).toContain("Browse in Files");
    expect(notice?.textContent).not.toContain("Mount error");
  });
});
