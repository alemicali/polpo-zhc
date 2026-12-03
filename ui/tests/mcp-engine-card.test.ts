/**
 * The MCP engines card (widgets/engine-card/view.ts) rendered in a DOM from the server's card
 * (src/server/mcp-engine-card.ts): a disabled profile carries a "Disabled" chip and its paused
 * tasks; an unhealthy one says "Unhealthy · reason"; the Italian strings.
 */
import { describe, expect, it } from "vitest";
import { renderView } from "../../widgets/engine-card/view";
import { buildEngineCard, engineCardText } from "../../src/server/mcp-engine-card";

const key = { createdAt: 1, seq: 1 };
const usage = (agents: string[] = []) => ({ agents, missions: [], tasks: [], default: false });
const card = buildEngineCard({
  key,
  warnings: [],
  gateways: [],
  profiles: [
    { id: "glm", label: "GLM", harness: "opencode", gateway: "cf", origin: "settings", enabled: false, pausedTasks: 2, usage: usage(["nina"]) },
    { id: "broken", harness: "codex", gateway: "cf", origin: "settings", problem: "unknown gateway", usage: usage(["kimi"]) },
    { id: "ok", harness: "polpo", origin: "settings", enabled: true, usage: usage(["writer"]) },
  ],
});
const env = (extra: Record<string, unknown> = {}) => ({ card, locale: "en", full: false, canFullscreen: true, busy: false, superseded: false, ...extra });

describe("the engines card (MCP App)", () => {
  it("a disabled profile: a Disabled chip and its paused tasks; an unhealthy one: Unhealthy · reason", () => {
    const root = document.createElement("div");
    renderView(root, env());
    const glm = root.querySelector('[data-profile="glm"]')!;
    expect(glm.getAttribute("data-disabled")).toBe("yes");
    expect(glm.querySelector('[data-chip="disabled"]')!.textContent).toBe("Disabled");
    expect(glm.textContent).toContain("2 paused tasks");
    expect(root.querySelector('[data-profile="broken"]')!.textContent).toContain("Unhealthy · unknown gateway");
    expect(root.querySelector('[data-profile="ok"]')!.hasAttribute("data-disabled")).toBe(false);
    expect(engineCardText(card)).toMatch(/GLM \[glm\]: OpenCode via cf — disabled \(new runs paused, 2 paused tasks\)/);
    expect(engineCardText(card)).toMatch(/broken: Codex via cf — unhealthy: unknown gateway/);
  });

  it("Italian strings", () => {
    const root = document.createElement("div");
    renderView(root, env({ locale: "it-IT" }));
    expect(root.querySelector('[data-profile="glm"] [data-chip="disabled"]')!.textContent).toBe("Disattivato");
    expect(root.querySelector('[data-profile="broken"]')!.textContent).toContain("Non sano · unknown gateway");
  });
});
