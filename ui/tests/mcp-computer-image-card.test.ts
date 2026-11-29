/**
 * The MCP computer image card (widgets/computer-image-card/view.ts) rendered in a DOM from the
 * server's card (src/server/mcp-computer-image-card.ts): the list, one image with its layers (why
 * each item is there), production's build per provider with Build, the versions; the text form.
 */
import { describe, expect, it, vi } from "vitest";
import { renderView } from "../../widgets/computer-image-card/view";
import { buildComputerImageDetailCard, buildComputerImageListCard, computerImageCardText } from "../../src/server/mcp-computer-image-card";

const key = { createdAt: 1, seq: 1 };
const targets = [
  { target: "daytona-v2", label: "Daytona v2", available: true },
  { target: "daytona-v0", label: "Daytona v0", available: false, reason: "This instance's Daytona uses v2" },
  { target: "e2b", label: "E2B", available: true },
];
const env = (card: unknown, extra: Record<string, unknown> = {}) => ({ card: card as never, locale: "en", full: true, canFullscreen: true, busy: false, superseded: false, ...extra });

const image = {
  id: "python-data",
  draft: { name: "Python data", description: "Data analysis", apt: [{ name: "ffmpeg", why: "Videos" }], pip: [{ name: "pandas==2.2.3", why: "Dataframes" }], npm: [], rootSteps: [{ run: "echo hi", why: "Greets" }], userSteps: [] },
  state: { production: { semver: "1.1.0" }, latest: "1.1.0", hasChanges: true, summary: "+1 apt", nextVersion: "1.2.0" },
  versions: [{ semver: "1.1.0", createdAt: "2026-11-28T10:00:00Z", author: "polpo", note: "jq" }, { semver: "1.0.0", createdAt: "2026-11-27T10:00:00Z", author: "polpo" }],
  builds: [
    { target: "daytona-v2", version: "1.1.0", status: "ready", providerName: "polpo-img-python-data-1-1-0-abcdef", queuedAt: "2026-11-28T10:00:00Z", finishedAt: "2026-11-28T10:09:00Z" },
    { target: "e2b", version: "1.0.0", status: "ready", providerName: "polpo-img-python-data-1-0-0-123456", queuedAt: "2026-11-27T10:00:00Z" },
  ],
};

describe("the computer image card (MCP App)", () => {
  it("one image: layers with why, production's builds per provider (another version's build does not count), Build where available", () => {
    const card = buildComputerImageDetailCard({ image, targets, key, link: "https://polpo.test/computers/images/python-data" });
    expect(card.builds.map((b) => [b.target, b.status])).toEqual([["daytona-v2", "ready"], ["daytona-v0", "none"], ["e2b", "none"]]);
    const root = document.createElement("div");
    const onBuild = vi.fn();
    const onLink = vi.fn();
    renderView(root, env(card, { onBuild, onLink }));
    expect(root.querySelector('[data-production="1.1.0"]')!.textContent).toBe("Production 1.1.0");
    expect(root.querySelector('[data-layer="apt"]')!.textContent).toContain("ffmpeg — Videos");
    expect(root.querySelector('[data-layer="rootSteps"]')!.textContent).toContain("echo hi");
    expect(root.querySelector('[data-draft="changes"]')!.textContent).toContain("+1 apt (would publish 1.2.0)");
    expect(root.querySelector('[data-target="daytona-v0"]')!.textContent).toContain("Not available on this instance");
    expect(root.querySelector('[data-target="daytona-v0"] [data-action="build"]')).toBeNull();
    (root.querySelector('[data-target="e2b"] [data-action="build"]') as HTMLButtonElement).click();
    expect(onBuild).toHaveBeenCalledWith("e2b");
    expect((root.querySelector('[data-target="daytona-v2"] [data-action="build"]') as HTMLButtonElement).textContent).toBe("Rebuild");
    expect(root.querySelector('[data-version="1.1.0"]')!.textContent).toContain("jq");
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Open in the dashboard")!.click();
    expect(onLink).toHaveBeenCalledWith("https://polpo.test/computers/images/python-data");
    expect(computerImageCardText(card)).toMatch(/Builds of 1\.1\.0: Daytona v2 ready, Daytona v0 none \(not available here\), E2B none/);
  });

  it("the list opens an image; Italian strings", () => {
    const card = buildComputerImageListCard({
      images: [{ id: "python-data", name: "Python data", description: "Data analysis", production: "1.1.0", hasChanges: false, builds: { "daytona-v2": "ready" } }], targets, key,
    });
    const root = document.createElement("div");
    const onShow = vi.fn();
    renderView(root, env(card, { onShow, locale: "it-IT" }));
    expect(root.querySelector('[data-build="daytona-v2"]')!.textContent).toBe("daytona-v2 · Pronta");
    (root.querySelector('[data-image="python-data"] .link-btn') as HTMLButtonElement).click();
    expect(onShow).toHaveBeenCalledWith("python-data");
    expect(computerImageCardText(card)).toContain("- Python data [python-data]: production 1.1.0 · daytona-v2 ready — Data analysis");
  });
});
