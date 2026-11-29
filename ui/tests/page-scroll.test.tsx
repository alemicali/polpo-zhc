/**
 * Every routed page renders inside PersistentPageOutlet, a fixed, overflow-hidden box, and the
 * document never scrolls (html, body and #root are overflow: hidden): a page that does not scroll
 * itself has everything below the fold cut off (Costs, then Computers with ~45 machines). So every
 * page's root is PageScroll (the page scrolls as one, children never shrink) or PageFill (it fills
 * the box and its panes scroll themselves). This guard reads the route table: a new page that uses
 * neither fails here.
 */
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { PageFill, PageScroll } from "../src/components/layout/page-scroll";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "../src");
const read = (path: string) => readFileSync(join(SRC, path), "utf8");

/** Modules the router and the persistent outlet load as pages ("@/pages/x" → "pages/x.tsx"). */
function routedPageModules(): string[] {
  const modules = new Set<string>();
  for (const file of ["app.tsx", "components/layout/persistent-page-outlet.tsx"]) {
    for (const m of read(file).matchAll(/lazy\(\(\)\s*=>\s*import\("@\/([^"]+)"\)/g)) modules.add(m[1]);
  }
  return [...modules].map((m) => (existsSync(join(SRC, `${m}.tsx`)) ? `${m}.tsx` : `${m}/index.tsx`)).sort();
}

/** Pages that are lists, settings or dashboards: they scroll as one (never a nested scroller). */
const SCROLL_PAGES = [
  "pages/approvals.tsx", "pages/benchmarks.tsx", "pages/changelog.tsx", "pages/computer-detail.tsx",
  "pages/computer-image-detail.tsx", "pages/computer-images.tsx", "pages/computers.tsx", "pages/config.tsx",
  "pages/connectors.tsx", "pages/costs.tsx", "pages/dashboard.tsx", "pages/decisions.tsx", "pages/login.tsx",
  "pages/media.tsx", "pages/missions.tsx", "pages/notifications.tsx", "pages/playbooks.tsx", "pages/playground.tsx",
  "pages/schedules.tsx", "pages/setup.tsx", "pages/skills.tsx", "pages/triggers.tsx",
];

describe("every routed page scrolls itself or fills the outlet", () => {
  const pages = routedPageModules();

  test("the route table is read", () => {
    expect(pages.length).toBeGreaterThan(40);
    expect(pages).toContain("pages/computers.tsx");
    expect(pages).toContain("pages/terminal.tsx");
  });

  test.each(pages)("%s renders PageScroll or PageFill", (page) => {
    const src = read(page);
    expect(/<Page(Scroll|Fill)\b/.test(src), `${page}: its root must be <PageScroll> or <PageFill> (components/layout/page-scroll)`).toBe(true);
    // the document never scrolls: a min-h-screen root grows past the viewport and is cut off
    expect(src, `${page}: min-h-screen cannot scroll (body is overflow: hidden)`).not.toMatch(/<PageScroll[^>]*min-h-screen|return \(\s*<div className="min-h-screen/);
  });

  test.each(SCROLL_PAGES)("%s scrolls as one", (page) => {
    expect(pages).toContain(page);
    expect(read(page)).toMatch(/<PageScroll\b/);
  });
});

describe("PageScroll and PageFill", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  test("PageScroll is the scroll container and its children never shrink to its height", () => {
    act(() => root.render(<PageScroll className="gap-4 p-4" data-testid="page"><div>child</div></PageScroll>));
    const page = host.querySelector<HTMLElement>('[data-testid="page"]')!;
    expect(page.dataset.pageRoot).toBe("scroll");
    for (const cls of ["flex", "h-full", "min-h-0", "flex-col", "overflow-y-auto", "*:shrink-0", "gap-4", "p-4"]) {
      expect(page.classList.contains(cls), cls).toBe(true);
    }
  });

  test("a standalone page (setup, login) sets its own height", () => {
    act(() => root.render(<PageScroll className="h-dvh" data-testid="page" />));
    const page = host.querySelector<HTMLElement>('[data-testid="page"]')!;
    expect(page.classList.contains("h-dvh")).toBe(true);
    expect(page.classList.contains("h-full")).toBe(false);
  });

  test("PageFill fills the outlet and clips: its panes scroll themselves", () => {
    act(() => root.render(<PageFill className="relative flex-row" data-testid="page" />));
    const page = host.querySelector<HTMLElement>('[data-testid="page"]')!;
    expect(page.dataset.pageRoot).toBe("fill");
    for (const cls of ["h-full", "min-h-0", "overflow-hidden", "flex-row", "relative"]) expect(page.classList.contains(cls), cls).toBe(true);
    expect(page.classList.contains("flex-col")).toBe(false);
  });
});
