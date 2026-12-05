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
  historyQueries: [] as Array<{ kind?: string; id?: string }>,
  tasks: [] as unknown[],
  usageAccounts: [] as unknown[] as Array<Record<string, unknown>>,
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
    useSubscriptionUsage: () => ({
      accounts: state.usageAccounts ?? [], isLoading: false, error: null, refetch: async () => {},
      refresh: async (...args: unknown[]) => { state.calls.push({ fn: "refreshUsage", args }); return state.usageAccounts?.[0]; },
      setRules: async (...args: unknown[]) => { state.calls.push({ fn: "setUsageRules", args }); return state.usageAccounts?.[0]; },
      spendResetCredit: async (...args: unknown[]) => { state.calls.push({ fn: "spendResetCredit", args }); return { outcome: "reset", retried: false, account: state.usageAccounts?.[0] }; },
      byKey: () => undefined,
    }),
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
      setProfileEnabled: async (id: string, enabled: boolean) => {
        state.calls.push({ fn: "setProfileEnabled", args: [id, enabled] });
        return { profile: { id, harness: "codex" }, enabled, resumed: enabled ? ["t1"] : [], usage: { agents: [], missions: [], tasks: [], default: false }, warnings: [] };
      },
    }),
    useEngineHistory: (q: { kind?: string; id?: string } = {}) => {
      state.historyQueries.push(q);
      return {
        changes: [{ kind: "profile", id: "nina-sol", version: 3, at: "2026-11-29T10:00:00.000Z", by: "hello@polpo.sh", action: "update", fields: ["model", "params"] }],
        isLoading: false, error: null, refetch: async () => {},
      };
    },
    // pending tasks only: slim rows from a bounded page, plus the live store's
    useTasksInfinite: (opts: { status?: string }) => ({ tasks: opts.status === "pending" ? state.tasks : [] }),
    useTasks: () => ({ tasks: [] }),
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/lib/computers-api", () => ({ computersApi: { list: async () => [{ id: "mac-mini" }, { id: "nina-box" }] } }));

import { EnginesSection } from "../src/components/config/engines-section";
import {
  compositionProblem, derivedGatewayLabel, gatewayBilling, gatewayFormFrom, gatewayFromForm, gatewayModelCatalog, missionEngineSelections, rateLimitWaitsByProfile, suggestProfileId, profileFormFrom, profileFromForm, taskProfileOf, traceRows, usageText, vaultEntryLink,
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
    { id: "chatgpt-nina", label: "ChatGPT (Nina)", kind: "chatgpt-subscription", source: "settings", origin: "settings", editable: true, profiles: ["nina-sol"], models: { available: ["gpt-6.2-sol", "gpt-6.2"] },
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
  state.historyQueries = [];
  state.usageAccounts = [];
  state.tasks = [{ id: "t1", title: "Logo", status: "pending", lastRun: { profile: "nina-sol" }, rateLimit: { retries: 2, retryAt: new Date(Date.now() + 240_000).toISOString(), provider: "OpenAI", at: new Date().toISOString() } }, { id: "t9", title: "Other", status: "pending" }];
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
/** Radix tabs switch on mousedown (as on the Connectors page tests). */
const openTab = async (tab: string) => {
  await act(async () => { q(`[data-testid="engine-tab-${tab}"]`)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  await flush();
};
/** Open an item's detail sheet from its row (the name is the button). */
const openDetail = (kind: "profile" | "gateway", id: string) => click(q(`[data-testid="engine-${kind}-open-${id}"]`));
const closeSheet = () => click([...document.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Close"));
const dialogButton = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent?.trim() === text);
async function render() {
  await act(async () => root.render(<MemoryRouter><EnginesSection /></MemoryRouter>));
  await flush();
}

describe("Settings → Engines", () => {
  test("profiles: the composition harness → gateway → model → params, who uses it, computers, default first, problem; derived ones read-only", async () => {
    await render();
    const ids = ["engine-profile-nina-sol", "engine-profile-polpo", "engine-profile-cf-ink"];
    const cards = [...document.querySelectorAll("[data-testid]")].map((e) => e.getAttribute("data-testid")).filter((id) => ids.includes(id!));
    // the default profile leads the list
    expect(cards).toEqual(["engine-profile-polpo", "engine-profile-nina-sol", "engine-profile-cf-ink"]);
    const row = q('[data-testid="engine-profile-nina-sol"]')!;
    expect(row.textContent).toContain("GPT-6.2 Sol (ChatGPT plan)");
    expect(row.querySelector('[data-testid="engine-profile-usage"]')!.textContent).toBe("1 agent · 1 mission · 2 open tasks");
    expect(row.querySelector('button[aria-label="Edit nina-sol"]')).not.toBeNull();
    // the composition, users, computers and budget are in the detail sheet
    expect(row.querySelector('[data-testid="engine-profile-composition"]')).toBeNull();
    await openDetail("profile", "nina-sol");
    const sol = q('[data-testid="engine-profile-detail"]')!;
    const chain = sol.querySelector('[data-testid="engine-profile-composition"]')!.textContent;
    expect(chain).toBe("harnessCodexgatewayChatGPT (Nina)modelgpt-6.2-solparamsHigh");
    expect(sol.querySelector('[data-testid="engine-profile-computers-line"]')!.textContent).toContain("mac-mini");
    expect(sol.querySelector('[data-testid="engine-profile-usage"]')!.textContent).toBe("1 agent · 1 mission · 2 open tasks");
    expect(sol.querySelector<HTMLAnchorElement>('[data-testid="engine-profile-agent"]')!.getAttribute("href")).toBe("/agents/nina");
    expect(sol.querySelector('[data-testid="engine-profile-users"]')!.textContent).toContain("Lead 1");
    // the same profile badge as task rows and agent lists
    const badge = sol.querySelector('[data-testid="profile-badge"]')!;
    expect(badge.getAttribute("data-profile")).toBe("nina-sol");
    expect(badge.getAttribute("title")).toBe("Engine profile GPT-6.2 Sol (ChatGPT plan) (nina-sol): Codex · ChatGPT (Nina) · gpt-6.2-sol");
    expect(sol.textContent).toContain("v3");
    expect(sol.querySelector('button[aria-label="Delete nina-sol"]')).not.toBeNull();
    await closeSheet();

    const derived = q('[data-testid="engine-profile-polpo"]')!;
    expect(derived.textContent).toContain("derived");
    expect(derived.querySelector('[data-testid="engine-profile-default"]')).not.toBeNull();
    expect(derived.querySelector('button[aria-label="Make polpo default"]')).toBeNull();
    expect(derived.querySelector('button[aria-label="Edit polpo"]')).toBeNull();
    expect(derived.querySelector('button[aria-label="Delete polpo"]')).toBeNull();
    expect(derived.querySelector('button[aria-label="Adopt polpo"]')).not.toBeNull();
    await openDetail("profile", "polpo");
    expect(q('[data-testid="engine-profile-detail"] [data-testid="engine-profile-composition"]')!.textContent).toContain("by provider");
    expect(q('[data-testid="engine-profile-detail"] button[aria-label="Delete polpo"]')).toBeNull();
    await closeSheet();

    expect(q('[data-testid="engine-profile-cf-ink"] [data-testid="engine-profile-problem"]')!.textContent).toContain("does not exist");
    // a profile that cannot run is not offered as the default
    expect(q('button[aria-label="Make cf-ink default"]')).toBeNull();
    expect(q<HTMLSelectElement>('select[aria-label="Default profile"]')!.value).toBe("polpo");
  });

  test("the default profile changes inline from a card", async () => {
    await render();
    await click(q('button[aria-label="Make nina-sol default"]'));
    expect(state.calls).toContainEqual({ fn: "setDefaultProfile", args: ["nina-sol"] });
  });

  test("a profile shows its tasks waiting out a rate limit (429) and its gateway's budget", async () => {
    await render();
    expect(q('[data-testid="engine-profile-nina-sol"] [data-testid="engine-profile-waits"]')!.textContent).toContain("1 waiting on a rate limit");
    expect(q('[data-testid="engine-profile-polpo"] [data-testid="engine-profile-waits"]')).toBeNull();
    await openDetail("profile", "nina-sol");
    const rl = q('[data-testid="engine-profile-detail"] [data-testid="engine-rate-limits"]')!;
    expect(rl.textContent).toContain("1 task waiting on a rate limit (429) from OpenAI");
    expect(rl.textContent).toContain("next retry in 4 minutes");
    await closeSheet();
    await openDetail("profile", "polpo");
    expect(q('[data-testid="engine-profile-detail"] [data-testid="engine-rate-limits"]')).toBeNull();
  });

  test("tabs like the connectors': Profiles (default), Gateways and Harnesses, with their counts", async () => {
    await render();
    expect(q('[data-testid="engine-tab-profiles"]')!.textContent).toBe("Profiles (3)");
    expect(q('[data-testid="engine-tab-profiles"]')!.getAttribute("aria-selected")).toBe("true");
    expect(q('[data-testid="engine-tab-gateways"]')!.textContent).toBe(" Gateways (3)");
    expect(q('[data-testid="engine-tab-harnesses"]')!.textContent).toBe("Harnesses (5)");
    expect(q('[data-testid="engine-gateways"]')!.getAttribute("data-state")).toBe("inactive");
    await openTab("harnesses");
    expect(q('[data-testid="engine-harnesses"]')!.getAttribute("data-state")).toBe("active");
    const codex = q('[data-testid="engine-harness-codex"]')!;
    expect(codex.querySelector('[data-testid="engine-logo-tile"]')!.getAttribute("data-logo")).toBe("openai");
    expect(codex.textContent).toContain("1 profile");
    expect(q('[data-testid="engine-harness-claude-code"]')!.textContent).toContain("No profile");
    await click(q('[data-testid="engine-harness-new-opencode"]'));
    expect(q('button[aria-label="Harness OpenCode"]')!.getAttribute("aria-pressed")).toBe("true");
  });

  test("profile cards read at a glance: the marks of harness, gateway and model maker, the sentence, a status pill", async () => {
    await render();
    const sol = q('[data-testid="engine-profile-nina-sol"]')!;
    const marks = sol.querySelector('[data-testid="profile-logos"]')!;
    expect(marks.getAttribute("aria-label")).toBe("Codex on the ChatGPT plan with GPT-6.2 Sol");
    expect(sol.querySelector('[data-testid="engine-profile-sentence"]')!.textContent).toBe("Codex on the ChatGPT plan with GPT-6.2 Sol");
    expect([...marks.querySelectorAll('[data-testid="engine-logo-tile"]')].map((t) => t.getAttribute("data-logo"))).toEqual(["openai", "openai"]);
    expect(sol.querySelector('[data-slot="status-pill"]')!.textContent).toBe("Healthy");
    expect(q('[data-testid="engine-profile-cf-ink"] [data-slot="status-pill"]')!.textContent).toBe("Unhealthy");
    expect(q('[data-testid="engine-profile-polpo"] [data-slot="status-pill"]')!.textContent).toBe("Default");
    expect(q('[data-testid="engine-profile-polpo"] [data-testid="engine-profile-sentence"]')!.textContent).toBe("Polpo with its default model");
    // the gateways' cards carry their marks too
    expect(q('[data-testid="engine-gateway-anthropic-api"] [data-testid="engine-logo-tile"]')!.getAttribute("data-logo")).toBe("anthropic");
    expect(q('[data-testid="engine-gateway-anthropic-api"] [data-slot="status-pill"]')!.textContent).toBe("Key missing");
    expect(q('[data-testid="engine-gateway-chatgpt-nina"] [data-slot="status-pill"]')!.textContent).toBe("Connected");
  });

  test("gateways: a tab with a summary: kind, billing, models, key status with a link to the owner's vault entry when missing, budget levels, held runs, derived labelled", async () => {
    await render();
    expect(q('[data-testid="engine-gateways-summary"]')!.textContent).toBe("31 key missing1 holding new runs");
    await openTab("gateways");
    expect(q('[data-testid="engine-gateways"]')!.getAttribute("data-state")).toBe("active");
    expect(q('[data-testid="engine-gateway-chatgpt-nina"] [data-testid="engine-gateway-billing"]')!.textContent).toBe("subscription");
    expect(q('[data-testid="engine-gateway-anthropic-api"] [data-testid="engine-gateway-billing"]')!.textContent).toBe("metered");
    expect(q('[data-testid="engine-gateway-anthropic-api"]')!.textContent).toContain("Provider API");
    expect(q('[data-testid="engine-gateway-env-openai"] [data-testid="engine-gateway-derived"]')!.textContent).toBe("derived · env");
    await openDetail("gateway", "chatgpt-nina");
    const present = q('[data-testid="engine-gateway-detail"]')!;
    expect(present.querySelector('[data-testid="engine-gateway-models"]')!.textContent).toContain("gpt-6.2");
    expect(present.querySelector('[data-testid="engine-gateway-credential"]')!.textContent).toContain("present");
    expect(present.querySelector('[data-testid="engine-gateway-add-key"]')).toBeNull();
    await closeSheet();

    await openDetail("gateway", "anthropic-api");
    const api = q('[data-testid="engine-gateway-detail"]')!;
    expect(api.textContent).toContain("anthropic");
    expect(api.querySelector('[data-testid="engine-gateway-levels"]')!.textContent).toBe("Levels: alert at 80% · hold new runs at 100%");
    expect(api.querySelector('[data-testid="engine-gateway-credential"]')!.textContent).toContain("missing");
    expect(api.querySelector<HTMLAnchorElement>('[data-testid="engine-gateway-add-key"]')!.getAttribute("href")).toBe("/agents/claudio?tab=credentials&service=anthropic");
    const budget = api.querySelector('[data-testid="engine-gateway-budget-status"]')!;
    expect(budget.textContent).toContain("$210.00 of $200.00 · 105%");
    expect(budget.querySelector('[data-testid="engine-gateway-holds"]')!.textContent).toContain("New runs held");

    await closeSheet();
    const env = q('[data-testid="engine-gateway-env-openai"]')!;
    expect(env.textContent).toContain("derived");
    expect(env.querySelector('button[aria-label="Edit env-openai"]')).toBeNull();
    // env gateways cannot be adopted
    expect(env.querySelector('button[aria-label="Adopt env-openai"]')).toBeNull();
  });

  test("compact rows like the agent page's connectors: small marks, one line, status; the detail opens on click", async () => {
    await render();
    const rows = [...document.querySelectorAll('[data-testid="engine-profiles"] [data-slot="engine-row"]')];
    expect(rows).toHaveLength(3);
    const sol = q('[data-testid="engine-profile-nina-sol"]')!;
    expect(sol.getAttribute("data-slot")).toBe("engine-row");
    // small tiles (h-7), one status line, the pill; no details on the row
    expect([...sol.querySelectorAll('[data-testid="engine-logo-tile"]')].every((t) => t.className.includes("h-7"))).toBe(true);
    expect(sol.querySelector('[data-testid="engine-profile-sentence"]')!.textContent).toBe("Codex on the ChatGPT plan with GPT-6.2 Sol");
    expect(sol.querySelector('[data-slot="status-pill"]')!.textContent).toBe("Healthy");
    expect(sol.querySelector('[data-testid="engine-profile-details"]')).toBeNull();
    expect(q('[data-testid="engine-profile-detail"]')).toBeNull();
    // gateways and harnesses are rows too
    await openTab("gateways");
    expect(q('[data-testid="engine-gateway-chatgpt-nina"]')!.getAttribute("data-slot")).toBe("engine-row");
    await openDetail("gateway", "chatgpt-nina");
    expect(q('[data-testid="engine-gateway-detail"] [data-testid="engine-gateway-credential"]')).not.toBeNull();
    await closeSheet();
    await openTab("harnesses");
    expect(q('[data-testid="engine-harness-codex"]')!.getAttribute("data-slot")).toBe("engine-row");
    await openTab("profiles");
    // click → the detail sheet with the composition, the users and the actions
    await openDetail("profile", "nina-sol");
    const detail = q('[data-testid="engine-profile-detail"]')!;
    expect(detail.getAttribute("role")).toBe("dialog");
    expect(detail.textContent).toContain("GPT-6.2 Sol (ChatGPT plan)");
    expect(detail.querySelector('[data-testid="engine-profile-details"]')).not.toBeNull();
    // Edit from the sheet closes it and opens the composer
    await click(detail.querySelector('button[aria-label="Edit nina-sol"]'));
    expect(q('[data-testid="engine-profile-detail"]')).toBeNull();
    expect(q('[data-testid="composer-version"]')!.textContent).toBe("v3");
  });

  test("a delete refused as IN_USE asks to force it; forcing deletes", async () => {
    await render();
    await openDetail("profile", "nina-sol");
    await click(q('[data-testid="engine-profile-detail"] button[aria-label="Delete nina-sol"]'));
    // the sheet closes: one dialog at a time
    expect(q('[data-testid="engine-profile-detail"]')).toBeNull();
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

  test("gateway filter: 'used by N profiles' opens the Profiles tab narrowed to it; Show all clears it", async () => {
    await render();
    await openTab("gateways");
    expect(q('[data-testid="engine-gateway-chatgpt-nina"]')!.textContent).toContain("used by 1 profile");
    await openDetail("gateway", "anthropic-api");
    expect(q<HTMLButtonElement>('[data-testid="engine-gateway-filter-anthropic-api"]')!.disabled).toBe(true);
    await closeSheet();
    await openDetail("gateway", "chatgpt-nina");
    expect(q('[data-testid="engine-gateway-filter-chatgpt-nina"]')!.textContent).toBe("Used by 1 profile");
    await click(q('[data-testid="engine-gateway-filter-chatgpt-nina"]'));
    expect(q('[data-testid="engine-gateway-detail"]')).toBeNull();
    expect(q('[data-testid="engine-tab-profiles"]')!.getAttribute("aria-selected")).toBe("true");
    expect(q('[data-testid="engine-profile-filter"]')!.textContent).toContain("Profiles on gateway ChatGPT (Nina)(1 of 3)");
    expect(q('[data-testid="engine-profile-nina-sol"]')).not.toBeNull();
    expect(q('[data-testid="engine-profile-polpo"]')).toBeNull();
    expect(q('[data-testid="engine-profile-cf-ink"]')).toBeNull();
    await click(q('[data-testid="engine-profile-filter-clear"]'));
    expect(q('[data-testid="engine-profile-polpo"]')).not.toBeNull();
    expect(q('[data-testid="engine-profile-filter"]')).toBeNull();
  });
});

describe("subscription usage", () => {
  const NINA_PLAN = {
    account: "gateway:chatgpt-nina", kind: "gateway", id: "chatgpt-nina", label: "ChatGPT (Nina)", cli: "codex",
    usage: { account: "gateway:chatgpt-nina", cli: "codex", plan: "pro", status: "allowed", source: "read", readAt: new Date().toISOString(), resetCredits: 2,
      windows: [{ id: "week", label: "Week", usedPercent: 97, resetsAt: "2026-12-10T09:00:29.000Z" }] },
    highest: { id: "week", label: "Week", usedPercent: 97, resetsAt: "2026-12-10T09:00:29.000Z" },
    rules: [{ threshold: 85, window: "any", action: "notify" }, { threshold: 100, window: "any", action: "notify" }], defaultRules: true,
    agents: ["nina"], profiles: ["nina-sol"],
  };

  test("a profile on a plan shows its account's highest window; the Usage tab has the bars, Read again and the rules", async () => {
    state.usageAccounts = [NINA_PLAN];
    await render();
    const chip = q('[data-testid="engine-profile-nina-sol"] [data-testid="usage-chip-gateway:chatgpt-nina"]')!;
    expect(chip.textContent).toContain("97%");
    expect(chip.className).toContain("text-warning");
    expect(q('[data-testid="engine-tab-usage"]')!.textContent).toBe("Usage (1)");
    await openTab("usage");
    const card = q('[data-testid="usage-account-gateway:chatgpt-nina"]')!;
    expect(card.textContent).toContain("ChatGPT (Nina)");
    expect(card.textContent).toContain("pro");
    expect(card.textContent).toContain("2 free resets");
    expect(card.textContent).toContain("default: notify at 85% and 100%");
    expect(card.querySelector('[data-testid="usage-window-week"]')!.textContent).toContain("97%");
    await click(q('[data-testid="usage-refresh-gateway:chatgpt-nina"]'));
    expect(state.calls).toContainEqual({ fn: "refreshUsage", args: ["gateway:chatgpt-nina"] });
    // a rule: pause new tasks at 95%, resume at the reset
    await click(q('[data-testid="usage-rules-edit-gateway:chatgpt-nina"]'));
    await click(q('[data-testid="usage-rule-add"]'));
    await click(q('[data-testid="usage-rules-save"]'));
    expect(state.calls).toContainEqual({ fn: "setUsageRules", args: ["gateway:chatgpt-nina", [{ threshold: 95, window: "any", action: "pause-new" }]] });
  });

  test("a Codex plan shows its reset credits with their expiry; using one asks first; the notice days are saved", async () => {
    state.usageAccounts = [{
      ...NINA_PLAN,
      resetCredits: {
        available: 2, expiryNoticeDays: 3,
        credits: [
          { id: "c-soon", status: "available", expiresAt: "2099-12-12T22:26:23.000Z", title: "Full reset" },
          { id: "c-late", status: "available", expiresAt: "2099-12-26T05:58:21.000Z", title: "Full reset" },
        ],
        lastAttempt: { at: new Date().toISOString(), outcome: "nothingToReset", by: "rule" },
      },
    }];
    await render();
    await openTab("usage");
    const section = q('[data-testid="usage-credits-gateway:chatgpt-nina"]')!;
    expect(q('[data-testid="usage-credits-count"]')!.textContent).toBe("2 free reset credits");
    expect(section.querySelectorAll('[data-testid="usage-credits-list"] li')).toHaveLength(2);
    expect(q('[data-testid="usage-credit-last"]')!.textContent).toContain("Nothing to reset");
    await click(q('[data-testid="usage-credit-use-gateway:chatgpt-nina"]'));
    expect(state.calls.some((c) => c.fn === "spendResetCredit")).toBe(false);
    await click(dialogButton("Use it"));
    expect(state.calls).toContainEqual({ fn: "spendResetCredit", args: ["gateway:chatgpt-nina", { creditId: "c-soon" }] });
    await click(q('[data-testid="usage-credit-days-save"]'));
    expect(state.calls).toContainEqual({ fn: "setUsageRules", args: ["gateway:chatgpt-nina", undefined, { creditExpiryNoticeDays: 3 }] });
    // the rule editor offers the reset action on a Codex plan
    await click(q('[data-testid="usage-rules-edit-gateway:chatgpt-nina"]'));
    await click(q('[data-testid="usage-rule-add"]'));
    expect([...document.querySelectorAll('[aria-label="Action"] option')].map((o) => o.getAttribute("value"))).toContain("use-reset-credit");
  });
});

describe("the safety switch", () => {
  test("each row has a switch; derived profiles' is locked on; turning off one nobody uses disables it at once", async () => {
    state.engines = { ...ENGINES, profiles: [...ENGINES.profiles, { id: "spare", harness: "polpo", origin: "settings", editable: true, enabled: true, pausedTasks: 0, usage: usage() }] };
    await render();
    const sw = (id: string) => q(`[data-testid="engine-profile-switch-${id}"] [data-slot="switch"]`) as HTMLButtonElement;
    expect(sw("nina-sol").getAttribute("aria-checked")).toBe("true");
    expect(sw("polpo").disabled).toBe(true);
    await click(sw("spare"));
    // nobody uses it: no confirmation
    expect(q('[data-testid="engine-profile-disable-confirm"]')).toBeNull();
    expect(state.calls.filter((c) => c.fn === "setProfileEnabled")).toEqual([{ fn: "setProfileEnabled", args: ["spare", false] }]);
  });

  test("disabling a profile in use asks first, lists its agents, missions and open tasks and says new runs will be paused", async () => {
    await render();
    await click(q('[data-testid="engine-profile-switch-nina-sol"] [data-slot="switch"]'));
    const confirm = q('[data-testid="engine-profile-disable-confirm"]')!;
    expect(confirm.textContent).toContain("New runs will be paused");
    expect(confirm.textContent).toContain("Runs already going are not stopped");
    expect([...document.querySelectorAll('[data-testid="engine-profile-disable-user"]')].map((e) => e.textContent)).toEqual(["Agent nina", "Mission Lead 1", "Task Logo", "Task Site"]);
    expect(state.calls.some((c) => c.fn === "setProfileEnabled")).toBe(false);
    await click(dialogButton("Disable"));
    expect(state.calls.filter((c) => c.fn === "setProfileEnabled")).toEqual([{ fn: "setProfileEnabled", args: ["nina-sol", false] }]);
  });

  test("a disabled profile: Disabled pill and chip, greyed, its paused tasks; the sheet's switch enables it without asking", async () => {
    state.engines = { ...ENGINES, profiles: ENGINES.profiles.map((p) => (p.id === "nina-sol" ? { ...p, enabled: false, pausedTasks: 2 } : p)) };
    await render();
    const row = q('[data-testid="engine-profile-nina-sol"]')!;
    expect(row.getAttribute("data-disabled")).toBe("true");
    expect(row.querySelector('[data-slot="status-pill"]')!.textContent).toBe("Disabled");
    expect(row.querySelector('[data-testid="engine-profile-disabled-chip"]')!.textContent).toBe("disabled");
    expect(row.querySelector('[data-testid="engine-profile-paused-line"]')!.textContent).toContain("2 tasks paused");
    await openDetail("profile", "nina-sol");
    expect(q('[data-testid="engine-profile-paused-count"]')!.textContent).toBe("2 tasks paused");
    await click(q('[data-testid="engine-profile-detail"] [data-testid="engine-profile-switch-nina-sol"] [data-slot="switch"]'));
    expect(q('[data-testid="engine-profile-disable-confirm"]')).toBeNull();
    expect(state.calls.filter((c) => c.fn === "setProfileEnabled")).toEqual([{ fn: "setProfileEnabled", args: ["nina-sol", true] }]);
    // the default picker marks it
    expect([...document.querySelectorAll<HTMLOptionElement>('select[aria-label="Default profile"] option')].map((o) => o.textContent)).toContain("GPT-6.2 Sol (ChatGPT plan) (disabled)");
  });
});

describe("the profile composer", () => {
  const set = async (label: string, value: string) => {
    const el = q<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
    await act(async () => {
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    });
  };
  const next = () => click(q('[data-testid="composer-next"]'));
  const nextDisabled = () => q<HTMLButtonElement>('[data-testid="composer-next"]')!.disabled;
  const problem = () => q('[data-testid="composer-problem"]')?.textContent ?? "";
  const open = async () => { await render(); await click(q('[data-testid="engine-profile-new"]')); };

  test("steps: harness → gateway → model → params; the id is suggested; saved with the preferred computers", async () => {
    await open();
    expect(q('[aria-current="step"]')!.textContent).toContain("Harness");
    await click(q('button[aria-label="Harness OpenCode"]'));
    await next();
    expect(q('[aria-current="step"]')!.textContent).toContain("Gateway");
    // OpenCode needs a gateway: no "none" option, Next blocked until one is picked
    expect(q('button[aria-label="Gateway none"]')).toBeNull();
    expect(problem()).toContain("needs a gateway");
    expect(nextDisabled()).toBe(true);
    await click(q('button[aria-label="Gateway anthropic-api"]'));
    expect(problem()).toBe("");
    await next();
    await set("Model", "glm-5.3");
    expect(q('[data-testid="composer-summary"]')!.textContent).toContain("OpenCode");
    expect(q('[data-testid="composer-summary"]')!.textContent).toContain("Anthropic API");
    expect(q('[data-testid="composer-summary"]')!.textContent).toContain("glm-5.3");
    await next();
    expect(q<HTMLInputElement>('[aria-label="Profile id"]')!.value).toBe("anthropic-api-glm-5.3");
    await set("Profile id", "nina-glm");
    await set("Effort", "medium");
    await click(q('button[aria-label="Prefer nina-box"]'));
    await click(q('[data-testid="engine-profile-save"]'));
    expect(state.calls.find((c) => c.fn === "saveProfile")!.args).toEqual([
      { id: "nina-glm", harness: "opencode", gateway: "anthropic-api", model: "glm-5.3", params: { effort: "medium" }, computers: ["nina-box"] },
      { create: true },
    ]);
  });

  test("validation: an incompatible gateway says why (harness × gateway matrix) and blocks Next; a model outside the gateway's catalog too", async () => {
    await open();
    await click(q('button[aria-label="Harness Codex"]'));
    await next();
    const anthropic = q('[data-testid="composer-gateway-anthropic-api"]')!;
    expect(anthropic.querySelector('[data-testid="composer-gateway-incompatible"]')!.textContent).toContain("Codex speaks OpenAI's API");
    // env / OAuth gateways never run a harness
    expect(q('[data-testid="composer-gateway-env-openai"] [data-testid="composer-gateway-incompatible"]')!.textContent).toContain("never uses this server's environment");
    expect(q('[data-testid="composer-gateway-chatgpt-nina"]')!.textContent).toContain("Works with Codex");
    await click(anthropic);
    expect(problem()).toContain("Codex speaks OpenAI's API");
    expect(nextDisabled()).toBe(true);

    await click(q('button[aria-label="Gateway chatgpt-nina"]'));
    await next();
    // the gateway's catalog as choices
    expect([...document.querySelectorAll('[data-testid="composer-catalog"] button')].map((b) => b.textContent)).toEqual(["gpt-6.2-sol", "gpt-6.2"]);
    await set("Model", "gpt-9");
    expect(problem()).toContain("does not offer model \"gpt-9\"");
    expect(nextDisabled()).toBe(true);
    await click(q('button[aria-label="Model gpt-6.2"]'));
    expect(q<HTMLInputElement>('[aria-label="Model"]')!.value).toBe("gpt-6.2");
    expect(nextDisabled()).toBe(false);
  });

  test("Polpo's engine may go without a gateway", async () => {
    await open();
    await next();
    await click(q('button[aria-label="Gateway none"]'));
    expect(nextDisabled()).toBe(false);
    await next();
    await set("Model", "anthropic:claude-sonnet-4-6");
    await next();
    await set("Profile id", "polpo-sonnet");
    await click(q('[data-testid="engine-profile-save"]'));
    expect(state.calls.find((c) => c.fn === "saveProfile")!.args[0]).toEqual({ id: "polpo-sonnet", harness: "polpo", model: "anthropic:claude-sonnet-4-6" });
  });

  test("a new gateway created inline (a vault reference, no key field): checked against the harness, created before the profile", async () => {
    await open();
    await click(q('button[aria-label="Harness Claude Code"]'));
    await next();
    await click(q('[data-testid="composer-gateway-new"]'));
    const inline = q('[data-testid="composer-new-gateway"]')!;
    // essentials only: no budget editor, and no field for a key
    expect(inline.querySelector('[data-testid="engine-gateway-budget"]')).toBeNull();
    expect(inline.querySelector('input[type="password"]')).toBeNull();
    expect(problem()).toContain("id is letters");
    await set("Gateway id", "anth2");
    await set("Provider", "openai");
    expect(problem()).toContain("Claude Code speaks Anthropic's API");
    await set("Provider", "anthropic");
    await set("Credential owner", "$gateways");
    await set("Credential service", "anthropic");
    expect(problem()).toBe("");
    await next();
    await next();
    expect(q<HTMLInputElement>('[aria-label="Profile id"]')!.value).toBe("anth2");
    await click(q('[data-testid="engine-profile-save"]'));
    const fns = state.calls.map((c) => c.fn);
    expect(fns.indexOf("saveGateway")).toBeLessThan(fns.indexOf("saveProfile"));
    expect(state.calls.find((c) => c.fn === "saveGateway")!.args).toEqual([
      { id: "anth2", kind: "provider-api", provider: "anthropic", credentialRef: { owner: "$gateways", service: "anthropic" } }, { create: true },
    ]);
    expect(state.calls.find((c) => c.fn === "saveProfile")!.args[0]).toEqual({ id: "anth2", harness: "claude-code", gateway: "anth2" });
  });

  test("params: provider options must be JSON; params the harness does not take are marked", async () => {
    await open();
    await click(q('button[aria-label="Harness Claude Code"]'));
    await next();
    await click(q('button[aria-label="Gateway anthropic-api"]'));
    await next();
    await next();
    expect(q('[data-testid="engine-profile-dialog"]')!.textContent).toContain("not used by Claude Code");
    expect(q<HTMLTextAreaElement>('[aria-label="Provider options"]')!.disabled).toBe(true);
    await click(q('[data-testid="composer-step-1"]'));
    await click(q('button[aria-label="Harness OpenCode"]'));
    await click(q('[data-testid="composer-step-4"]'));
    await set("Provider options", "{ temperature: 1 }");
    expect(problem()).toContain("JSON object");
    await set("Provider options", '{ "temperature": 0.4 }');
    await click(q('[data-testid="engine-profile-save"]'));
    expect(state.calls.find((c) => c.fn === "saveProfile")!.args[0]).toMatchObject({ harness: "opencode", params: { providerOptions: { temperature: 0.4 } } });
  });

  test("editing uses the same composer, with the version and the change history", async () => {
    await render();
    await click(q('button[aria-label="Edit nina-sol"]'));
    // every step is reachable, Save from any step
    expect(q<HTMLButtonElement>('[data-testid="composer-step-4"]')!.disabled).toBe(false);
    expect(q('[data-testid="engine-profile-save"]')).not.toBeNull();
    expect(q('[data-testid="composer-version"]')!.textContent).toBe("v3");
    expect(state.historyQueries).toContainEqual({ kind: "profile", id: "nina-sol", limit: 20 });
    expect(q('[data-testid="composer-history-row"]')!.textContent).toContain("model, params");
    expect(q('[data-testid="composer-history-row"]')!.textContent).toContain("hello@polpo.sh");
    await click(q('[data-testid="composer-step-4"]'));
    expect(q<HTMLInputElement>('[aria-label="Profile id"]')!.disabled).toBe(true);
    await set("Effort", "low");
    await click(q('[data-testid="engine-profile-save"]'));
    expect(state.calls.find((c) => c.fn === "saveProfile")!.args).toEqual([
      { id: "nina-sol", label: "GPT-6.2 Sol (ChatGPT plan)", harness: "codex", gateway: "chatgpt-nina", model: "gpt-6.2-sol", params: { effort: "low" }, computers: ["mac-mini"] },
      { create: false },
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

  test("composition helpers: compatibility, billing, catalog, derived labels, suggested id, rate limit waits", () => {
    expect(compositionProblem("polpo", undefined)).toBeNull();
    expect(compositionProblem("codex", undefined)).toMatch(/needs a gateway/);
    expect(compositionProblem("claude-code", { id: "c", kind: "cli-plan", cli: { cli: "claude", accounts: [] } })).toMatch(/subscription cannot run Claude Code/);
    expect(compositionProblem("codex", { id: "g", kind: "provider-api", provider: "openai", models: { available: ["a"] } }, "b")).toMatch(/does not offer model "b"/);
    expect(gatewayBilling({ kind: "cli-plan" })).toBe("subscription");
    expect(gatewayBilling({ kind: "custom", pricing: { billing: "subscription" } })).toBe("subscription");
    expect(gatewayBilling({ kind: "bedrock" })).toBe("metered");
    expect(gatewayModelCatalog({ models: { main: "m", sonnet: "s", available: ["m", "x"] } })).toEqual(["m", "s", "x"]);
    expect(derivedGatewayLabel({ source: "oauth", origin: "derived" })).toBe("derived · OAuth sign-in");
    expect(derivedGatewayLabel({ source: "custom-provider", origin: "derived" })).toBe("legacy · custom provider");
    expect(derivedGatewayLabel({ source: "settings", origin: "settings" })).toBeUndefined();
    expect(suggestProfileId("opencode", "cf-workers", "@cf/zai/GLM 5.3")).toBe("cf-workers-glm-5.3");
    expect(suggestProfileId("polpo", undefined, "anthropic:claude-sonnet-4-6")).toBe("polpo-claude-sonnet-4-6");
    const at = "2026-11-30T10:00:00.000Z";
    const waits = rateLimitWaitsByProfile([
      { id: "a", title: "A", rateLimit: { provider: "CF", retryAt: at, retries: 1 }, engineOverride: { profile: "p1" } },
      { id: "b", title: "B", rateLimit: { provider: "CF", retryAt: at, retries: 3 } },
      { id: "c", title: "C", engineOverride: { profile: "p1" } },
    ], "dflt");
    expect(waits.get("p1")!.map((w) => w.taskId)).toEqual(["a"]);
    expect(waits.get("dflt")!.map((w) => w.taskId)).toEqual(["b"]);
    expect(profileFromForm({ ...profileFormFrom(), id: "x", providerOptions: "[1]" }).error).toMatch(/JSON object/);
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
