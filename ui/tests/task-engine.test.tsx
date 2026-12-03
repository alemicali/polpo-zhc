import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("../src/hooks/use-configured-providers", () => ({
  useConfiguredProviders: () => ({ configuredProviders: ["openai"], providerSources: { openai: "env" } }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { TaskEngineControl, TaskEngineOverrideBadge } from "../src/components/tasks/task-engine";
import { MissionEngineButton } from "../src/components/missions/mission-engine";
import {
  AS_AGENT, agentEffortModel, describeTaskEngine, disabledPicks, isTemplatedEngineOverride, modelProvider, normalizeEngineOverride,
  taskEngineKind, withEngineField, withPlaybookTaskEngineOverride,
} from "../src/lib/task-engine";

const writer = { name: "writer", model: "openai:gpt-5", reasoning: "high" };
const nina = { name: "nina", engine: { harness: "claude-code", model: "claude-sonnet-4-6", effort: "low" } };

describe("helpers", () => {
  test("the agent's own effort and model, per engine", () => {
    expect(taskEngineKind(writer)).toBe("polpo");
    expect(taskEngineKind(nina)).toBe("harness");
    expect(taskEngineKind({ engine: { type: "cli", cli: "codex" } })).toBe("cli");
    expect(agentEffortModel(writer)).toEqual({ effort: "high", model: "openai:gpt-5" });
    expect(agentEffortModel(nina)).toEqual({ effort: "low", model: "claude-sonnet-4-6" });
    expect(modelProvider("openai:gpt-5")).toBe("openai");
    expect(modelProvider("openrouter/x")).toBe("openrouter");
    expect(modelProvider("gpt-5")).toBeUndefined();
  });

  test("inherit vs override, field by field", () => {
    expect(describeTaskEngine(undefined, writer)).toEqual({ effort: "Reasoning: as the agent (High)", model: "Model: as the agent (openai:gpt-5)", overridden: false });
    expect(describeTaskEngine({ effort: "medium" }, writer)).toEqual({ effort: "Reasoning: Medium (override)", model: "Model: as the agent (openai:gpt-5)", overridden: true });
    expect(describeTaskEngine({ model: "openai:gpt-5-mini" }, nina).model).toBe("Model: openai:gpt-5-mini (override)");
  });

  test("changing one field keeps the other; nothing left is null (inherit)", () => {
    expect(withEngineField({ effort: "high" }, "model", "openai:gpt-5-mini")).toEqual({ effort: "high", model: "openai:gpt-5-mini" });
    expect(withEngineField({ effort: "high", model: "m" }, "effort", AS_AGENT)).toEqual({ model: "m" });
    expect(withEngineField({ effort: "high" }, "effort", AS_AGENT)).toBeNull();
    expect(normalizeEngineOverride({ effort: "bogus" as never, model: " " })).toBeUndefined();
  });

  test("playbooks: a {{param}} entry is templated; one task entry's override is set or removed", () => {
    expect(isTemplatedEngineOverride({ effort: "{{effort}}" })).toBe(true);
    expect(isTemplatedEngineOverride({ effort: "high" })).toBe(false);
    const mission = { tasks: [{ title: "A", engineOverride: { effort: "low" } }, { title: "B" }] };
    expect(withPlaybookTaskEngineOverride(mission, "B", { model: "openai:gpt-5" }).tasks).toEqual([{ title: "A", engineOverride: { effort: "low" } }, { title: "B", engineOverride: { model: "openai:gpt-5" } }]);
    expect(withPlaybookTaskEngineOverride(mission, "A", null).tasks).toEqual([{ title: "A" }, { title: "B" }]);
  });
});

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("disabled profiles in the pickers", () => {
  const PROFILES = [
    { id: "on-p", harness: "polpo", model: "openai:gpt-5" },
    { id: "off-p", label: "Off", harness: "codex", gateway: "gw", model: "gpt-x", enabled: false },
  ];

  test("disabledPicks: the picked ids whose switch is off", () => {
    expect(disabledPicks(PROFILES, "on-p", undefined, "off-p", "off-p", "unknown")).toEqual(["off-p"]);
    expect(disabledPicks(undefined, "off-p")).toEqual([]);
  });

  test("a task on a disabled profile: the picker shows it greyed with a disabled chip, and a warning that its runs are paused", async () => {
    await act(async () => { root.render(<TaskEngineControl override={{ profile: "off-p" }} agent={writer} onSave={vi.fn()} profiles={PROFILES} />); });
    const trigger = host.querySelector('[data-testid="task-engine-profile"]')!;
    expect(trigger.querySelector('[data-testid="profile-option-disabled-off-p"]')!.textContent).toBe("disabled");
    expect(host.querySelector('[data-testid="task-engine-disabled-warning"]')!.textContent).toContain("Profile off-p is disabled: this task's runs are paused");
    await act(async () => { root.render(<TaskEngineControl override={{ profile: "on-p" }} agent={writer} onSave={vi.fn()} profiles={PROFILES} />); });
    expect(host.querySelector('[data-testid="task-engine-disabled-warning"]')).toBeNull();
  });

  test("the mission engine lists a disabled profile as (disabled) and warns when one is picked", async () => {
    const data = JSON.stringify({ engineProfile: "off-p" });
    await act(async () => { root.render(<MissionEngineButton data={data} agents={["writer"]} profiles={PROFILES} onSave={vi.fn(async () => undefined)} />); });
    await act(async () => { (host.querySelector('[data-testid="mission-engine"]') as HTMLButtonElement).click(); });
    const panel = document.querySelector('[data-testid="mission-engine-panel"]')!;
    const options = [...panel.querySelectorAll<HTMLOptionElement>('select[aria-label="Mission profile"] option')];
    expect(options.find((o) => o.value === "off-p")!.textContent).toContain("(disabled)");
    expect(options.find((o) => o.value === "on-p")!.textContent).not.toContain("(disabled)");
    expect(panel.querySelector('[data-testid="mission-engine-disabled-warning"]')!.textContent).toContain("Profile off-p is disabled");
  });
});

describe("the Engine control", () => {
  test("inherit by default: as the agent, no Inherit button", async () => {
    await act(async () => { root.render(<TaskEngineControl override={undefined} agent={writer} onSave={vi.fn()} />); });
    expect(host.querySelector('[data-testid="task-engine-summary"]')!.textContent).toBe("inherit");
    expect(host.querySelector('[data-testid="task-engine-effort"]')!.textContent).toBe("Reasoning: as the agent (High)");
    expect(host.querySelector('[data-testid="task-engine-model"]')!.textContent).toMatch(/Model: as the agent \(openai:gpt-5\)/);
    expect(host.querySelector('[data-testid="task-engine-inherit"]')).toBeNull();
  });

  test("an override shows (override) and Inherit saves null", async () => {
    const onSave = vi.fn(async () => undefined);
    await act(async () => { root.render(<TaskEngineControl override={{ effort: "medium" }} agent={writer} onSave={onSave} />); });
    expect(host.querySelector('[data-testid="task-engine-summary"]')!.textContent).toBe("override");
    expect(host.querySelector('[data-testid="task-engine-effort"]')!.textContent).toBe("Reasoning: Medium (override)");
    await act(async () => { (host.querySelector('[data-testid="task-engine-inherit"]') as HTMLButtonElement).click(); });
    expect(onSave).toHaveBeenCalledWith(null);
  });

  test("a harness agent: the model is the runtime's id, typed in; blur saves it over the agent's", async () => {
    const onSave = vi.fn(async () => undefined);
    await act(async () => { root.render(<TaskEngineControl override={{ effort: "xhigh" }} agent={nina} onSave={onSave} />); });
    const input = host.querySelector('[data-testid="task-engine-model"]') as HTMLInputElement;
    expect(input.placeholder).toBe("Model: as the agent (claude-sonnet-4-6)");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "claude-opus-4-6");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input.focus(); input.blur(); });
    expect(onSave).toHaveBeenCalledWith({ effort: "xhigh", model: "claude-opus-4-6" });
  });

  test("the badge on mission and playbook cards: only with an override, raw {{param}} values shown", async () => {
    await act(async () => { root.render(<><TaskEngineOverrideBadge override={undefined} /><TaskEngineOverrideBadge override={{ effort: "{{effort}}" }} /></>); });
    const badges = host.querySelectorAll('[data-testid="task-engine-badge"]');
    expect(badges.length).toBe(1);
    expect(badges[0]!.textContent).toBe("{{effort}}");
  });
});
