/**
 * Settings → Engines: profiles and gateways from the engines view (settings vs derived: derived are
 * read-only, adoptable), a missing key links to its owner's Credentials tab, gateway budgets, a delete
 * refused as IN_USE asks to force it, migrations run a dry run first and apply only after a confirm.
 * Plus the pure helpers (lib/engines.ts).
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CloneMigrationResult, EnginesView, SecretMigrationResult } from "@polpo-ai/react";

const state = vi.hoisted(() => ({
  engines: undefined as unknown as EnginesView,
  calls: [] as Array<{ fn: string; args: unknown[] }>,
  deleteFails: true,
  secretsPlan: undefined as unknown as SecretMigrationResult,
  clonesPlan: undefined as unknown as CloneMigrationResult,
}));

vi.mock("@polpo-ai/react", () => {
  const client = {
    migrateProviderSecrets: async (o: { dryRun?: boolean }) => {
      state.calls.push({ fn: "migrateProviderSecrets", args: [o] });
      return o.dryRun ? state.secretsPlan : { dryRun: false, moved: 1, items: state.secretsPlan.items.map((i) => ({ ...i, status: "moved" })) };
    },
    migrateCloneAgents: async (o: { dryRun?: boolean }) => {
      state.calls.push({ fn: "migrateCloneAgents", args: [o] });
      return o.dryRun ? state.clonesPlan : { dryRun: false, steps: state.clonesPlan.steps.map((s) => ({ ...s, status: "migrated" })) };
    },
  };
  return {
    usePolpo: () => ({ client }),
    useEngines: () => ({
      engines: state.engines, isLoading: false, error: null, refetch: async () => {},
      saveProfile: async (...args: unknown[]) => { state.calls.push({ fn: "saveProfile", args }); return { warnings: [] }; },
      saveGateway: async (...args: unknown[]) => { state.calls.push({ fn: "saveGateway", args }); return { warnings: [] }; },
      deleteProfile: async (id: string, opts: { force?: boolean }) => {
        state.calls.push({ fn: "deleteProfile", args: [id, opts] });
        if (!opts.force && state.deleteFails) throw Object.assign(new Error("Profile \"nina-sol\" is used by agents nina."), { status: 409, code: "IN_USE" });
      },
      deleteGateway: async (...args: unknown[]) => { state.calls.push({ fn: "deleteGateway", args }); },
      setDefaultProfile: async (...args: unknown[]) => { state.calls.push({ fn: "setDefaultProfile", args }); },
    }),
    useEngineHistory: () => ({
      changes: [{ kind: "profile", id: "nina-sol", version: 3, at: "2026-11-29T10:00:00.000Z", by: "hello@polpo.sh", action: "update", fields: ["model", "params"] }],
      isLoading: false, error: null, refetch: async () => {},
    }),
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/lib/computers-api", () => ({ computersApi: { list: async () => [{ id: "mac-mini" }, { id: "nina-box" }] } }));

import { EnginesSection } from "../src/components/config/engines-section";
import {
  gatewayFormFrom, gatewayFromForm, missionEngineSelections, profileFormFrom, profileFromForm, taskProfileOf, traceRows, usageText, vaultEntryLink,
} from "../src/lib/engines";

const usage = (o: Partial<EnginesView["profiles"][number]["usage"]> = {}) => ({ agents: [], missions: [], tasks: [], default: false, ...o });
const ENGINES: EnginesView = {
  defaultProfile: "polpo",
  warnings: [],
  profiles: [
    { id: "nina-sol", label: "GPT-6.2 Sol (ChatGPT plan)", harness: "codex", gateway: "chatgpt-nina", model: "gpt-6.2-sol", params: { effort: "high" }, computers: ["mac-mini"],
      origin: "settings", editable: true, version: 3, usage: usage({ agents: ["nina"], missions: [{ id: "m1", name: "Lead 1" }], tasks: [{ id: "t1", title: "Logo" }, { id: "t2", title: "Site" }] }) },
    { id: "polpo", harness: "polpo", origin: "derived", editable: false, usage: usage({ default: true }) },
    { id: "cf-ink", harness: "opencode", gateway: "cf", model: "inkling", origin: "settings", editable: true, problem: "Gateway \"cf\" does not exist", usage: usage() },
  ],
  gateways: [
    { id: "chatgpt-nina", label: "ChatGPT (Nina)", kind: "chatgpt-subscription", source: "settings", origin: "settings", editable: true, profiles: ["nina-sol"],
      credential: { status: "present", owner: "nina", service: "codex-chatgpt" } },
    { id: "anthropic-api", label: "Anthropic API", kind: "provider-api", provider: "anthropic", source: "settings", origin: "settings", editable: true, profiles: [],
      credential: { status: "missing", owner: "claudio", service: "anthropic" },
      budget: { monthlyUsd: 200, levels: [{ atPercent: 80, action: "alert" }, { atPercent: 100, action: "hold-new" }] },
      budgetStatus: { gateway: "anthropic-api", monthlyUsd: 200, spentUsd: 210, percent: 105, reached: [{ atPercent: 80, action: "alert" }, { atPercent: 100, action: "hold-new" }], holdsNew: true } },
    { id: "env-openai", kind: "provider-api", provider: "openai", source: "env", origin: "derived", editable: false, profiles: [], readOnly: true },
  ],
};

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  state.engines = ENGINES;
  state.calls = [];
  state.deleteFails = true;
  state.secretsPlan = { dryRun: true, moved: 0, items: [{ kind: "env", id: "env-anthropic", provider: "anthropic", envVar: "ANTHROPIC_API_KEY", target: { owner: "$gateways", service: "env-anthropic" }, status: "would-move" }] };
  state.clonesPlan = { dryRun: true, steps: [{
    clone: "nina-ds", base: "nina", profile: "nina-ds", status: "planned", definition: { id: "nina-ds", harness: "opencode", gateway: "cf", model: "deepseek-flash" },
    gateways: ["cf"], tasks: [{ id: "t9", title: "Copy", status: "pending" }], missions: [], disabled: false, warnings: ["effort dropped"],
  }] };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); });
const q = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const click = async (el: Element | null | undefined) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };
const dialogButton = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent?.trim() === text);
async function render() {
  await act(async () => root.render(<MemoryRouter><EnginesSection /></MemoryRouter>));
  await flush();
}

describe("Settings → Engines", () => {
  test("profiles: engine, gateway, model, effort, preferred computers, usage, default, problem; derived ones read-only", async () => {
    await render();
    const sol = q('[data-testid="engine-profile-nina-sol"]')!;
    expect(sol.textContent).toContain("GPT-6.2 Sol (ChatGPT plan)");
    expect(sol.textContent).toContain("Codex · ChatGPT (Nina) · gpt-6.2-sol · High · prefers mac-mini");
    expect(sol.querySelector('[data-testid="engine-profile-usage"]')!.textContent).toBe("1 agent · 1 mission · 2 open tasks");
    expect(sol.textContent).toContain("settings");
    expect(sol.querySelector('button[aria-label="Edit nina-sol"]')).not.toBeNull();

    const derived = q('[data-testid="engine-profile-polpo"]')!;
    expect(derived.textContent).toContain("derived");
    expect(derived.querySelector('[data-testid="engine-profile-default"]')).not.toBeNull();
    expect(derived.querySelector('button[aria-label="Edit polpo"]')).toBeNull();
    expect(derived.querySelector('button[aria-label="Delete polpo"]')).toBeNull();
    expect(derived.querySelector('button[aria-label="Adopt polpo"]')).not.toBeNull();

    expect(q('[data-testid="engine-profile-cf-ink"] [data-testid="engine-profile-problem"]')!.textContent).toContain("does not exist");
    expect(q<HTMLSelectElement>('select[aria-label="Default profile"]')!.value).toBe("polpo");
  });

  test("gateways: kind, target, key status with a link to the owner's vault entry when missing, budget bar and held runs", async () => {
    await render();
    const present = q('[data-testid="engine-gateway-chatgpt-nina"]')!;
    expect(present.querySelector('[data-testid="engine-gateway-credential"]')!.textContent).toContain("present");
    expect(present.querySelector('[data-testid="engine-gateway-add-key"]')).toBeNull();

    const api = q('[data-testid="engine-gateway-anthropic-api"]')!;
    expect(api.textContent).toContain("Provider API");
    expect(api.textContent).toContain("anthropic");
    expect(api.querySelector('[data-testid="engine-gateway-credential"]')!.textContent).toContain("missing");
    expect(api.querySelector<HTMLAnchorElement>('[data-testid="engine-gateway-add-key"]')!.getAttribute("href")).toBe("/agents/claudio?tab=credentials&service=anthropic");
    const budget = api.querySelector('[data-testid="engine-gateway-budget-status"]')!;
    expect(budget.textContent).toContain("$210.00 of $200.00 · 105%");
    expect(budget.querySelector('[data-testid="engine-gateway-holds"]')!.textContent).toContain("New runs held");

    const env = q('[data-testid="engine-gateway-env-openai"]')!;
    expect(env.textContent).toContain("derived");
    expect(env.querySelector('button[aria-label="Edit env-openai"]')).toBeNull();
    // env gateways cannot be adopted
    expect(env.querySelector('button[aria-label="Adopt env-openai"]')).toBeNull();
  });

  test("a delete refused as IN_USE asks to force it; forcing deletes", async () => {
    await render();
    await click(q('button[aria-label="Delete nina-sol"]'));
    await click(dialogButton("Delete"));
    expect(state.calls.filter((c) => c.fn === "deleteProfile")).toEqual([{ fn: "deleteProfile", args: ["nina-sol", { force: false }] }]);
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain("is in use");
    await click(dialogButton("Delete anyway"));
    expect(state.calls.filter((c) => c.fn === "deleteProfile").at(-1)).toEqual({ fn: "deleteProfile", args: ["nina-sol", { force: true }] });
  });

  test("history lists the latest changes", async () => {
    await render();
    await click([...document.querySelectorAll("button")].find((b) => b.textContent?.includes("History")));
    expect(q('[data-testid="engine-history-row"]')!.textContent).toContain("nina-sol");
    expect(q('[data-testid="engine-history-row"]')!.textContent).toContain("model, params");
  });

  test("migrations: the dry run shows the plan, Apply runs only after the confirmation", async () => {
    await render();
    expect(q<HTMLButtonElement>('[data-testid="engine-migrate-secrets-apply"]')!.disabled).toBe(true);
    await click(q('[data-testid="engine-migrate-secrets-plan"]'));
    expect(state.calls).toEqual([{ fn: "migrateProviderSecrets", args: [{ dryRun: true }] }]);
    const plan = q('[data-testid="engine-migration-secrets-plan"]')!;
    expect(plan.textContent).toContain("ANTHROPIC_API_KEY");
    expect(plan.textContent).toContain("$gateways / env-anthropic");
    expect(plan.textContent).toContain("would-move");

    await click(q('[data-testid="engine-migrate-secrets-apply"]'));
    // nothing applied yet: a confirmation first
    expect(state.calls.length).toBe(1);
    await click(dialogButton("Apply"));
    expect(state.calls.at(-1)).toEqual({ fn: "migrateProviderSecrets", args: [{ dryRun: false }] });
    expect(q('[data-testid="engine-migration-secrets-plan"]')!.textContent).toContain("moved");

    await click(q('[data-testid="engine-migrate-clones-plan"]'));
    const clones = q('[data-testid="engine-migration-clones-plan"]')!;
    expect(clones.textContent).toContain("nina-ds");
    expect(clones.textContent).toContain("planned");
    expect(clones.querySelector('[data-testid="engine-migration-definition"]')!.textContent).toBe("OpenCode · cf · deepseek-flash");
    expect(clones.textContent).toContain("1 open task(s) · 0 mission(s) · adopts cf");
    expect(clones.textContent).toContain("effort dropped");
    expect(state.calls.some((c) => c.fn === "migrateCloneAgents" && (c.args[0] as { dryRun: boolean }).dryRun === false)).toBe(false);
  });

  test("a new profile is saved from the form (gateway from the gateways, preferred computers)", async () => {
    await render();
    await click(q('[data-testid="engine-profile-new"]'));
    const set = async (label: string, value: string) => {
      const el = q<HTMLInputElement | HTMLSelectElement>(`[aria-label="${label}"]`)!;
      await act(async () => {
        const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
        el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
      });
    };
    await set("Profile id", "nina-glm");
    await set("Harness", "opencode");
    await set("Gateway", "anthropic-api");
    await set("Model", "glm-5.3");
    await set("Effort", "medium");
    await click(q('button[aria-label="Prefer nina-box"]'));
    await click(q('[data-testid="engine-profile-save"]'));
    expect(state.calls.find((c) => c.fn === "saveProfile")!.args).toEqual([
      { id: "nina-glm", harness: "opencode", gateway: "anthropic-api", model: "glm-5.3", params: { effort: "medium" }, computers: ["nina-box"] },
      { create: true },
    ]);
  });
});

describe("helpers", () => {
  test("profile form ↔ profile: harnesses need a gateway, numbers checked, other params kept", () => {
    const form = { ...profileFormFrom(), id: "x", harness: "codex" as const };
    expect(profileFromForm(form).error).toMatch(/needs a gateway/);
    expect(profileFromForm({ ...form, gateway: "g", maxBudgetUsd: "-1" }).error).toMatch(/positive/);
    const existing = { id: "x", harness: "codex" as const, params: { providerOptions: { a: 1 }, effort: "low" as const } };
    expect(profileFromForm({ ...profileFormFrom(existing), gateway: "g", effort: "high", loopGuardSteps: "40" }, existing).profile)
      .toEqual({ id: "x", harness: "codex", gateway: "g", params: { providerOptions: { a: 1 }, effort: "high", loopGuardSteps: 40 } });
  });

  test("gateway form ↔ gateway: a vault reference (never a key), budget levels, read-only fields dropped", () => {
    expect(gatewayFromForm({ ...gatewayFormFrom(), id: "a", kind: "provider-api" }).error).toMatch(/provider/);
    expect(gatewayFromForm({ ...gatewayFormFrom(), id: "a", provider: "anthropic", credentialOwner: "nina" }).error).toMatch(/owner and its service/);
    const view = ENGINES.gateways[1]!;
    const { gateway } = gatewayFromForm({ ...gatewayFormFrom(view), monthlyUsd: "300", rpm: "60" }, view);
    expect(gateway).toEqual({
      id: "anthropic-api", kind: "provider-api", label: "Anthropic API", provider: "anthropic", credentialRef: { owner: "claudio", service: "anthropic" },
      budget: { monthlyUsd: 300, levels: [{ atPercent: 80, action: "alert" }, { atPercent: 100, action: "hold-new" }] }, rateLimits: { rpm: 60 },
    });
    expect(vaultEntryLink("$gateways", "env-anthropic")).toBeUndefined();
  });

  test("where a task, a mission and a run pick a profile", () => {
    expect(taskProfileOf({ runs: [{ profile: "a" }], engineOverride: { profile: "b" } })).toEqual({ profile: "a", source: "run" });
    expect(taskProfileOf({ lastRun: { profile: "c" } })).toEqual({ profile: "c", source: "run" });
    expect(taskProfileOf({ engineOverride: { profile: "b", run: { profile: "n" } } })).toEqual({ profile: "n", source: "next-run" });
    expect(taskProfileOf({ engineOverride: { effort: "high" } as never })).toBeUndefined();
    expect(missionEngineSelections(JSON.stringify({ engineProfile: "nina-sol", agentEngineProfiles: { kimi: { profile: "kimi-k3" }, x: { model: "m" } } })))
      .toEqual({ engineProfile: "nina-sol", agentEngineProfiles: { kimi: "kimi-k3" } });
    expect(missionEngineSelections("not json")).toEqual({ agentEngineProfiles: {} });
    expect(traceRows([{ level: "task", profile: "b", fields: ["profile"] }, { level: "agent", profile: "a", fields: ["profile", "effort"] }]))
      .toEqual([{ level: "agent", label: "agent", choice: "profile a + effort" }, { level: "task", label: "task", choice: "profile b" }]);
    expect(usageText({ agents: [], missions: [], tasks: [], default: false })).toBe("not used");
  });
});
