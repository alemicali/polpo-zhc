import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ReactNode } from "react";
import type { DecideResult, DecisionFacets, DecisionLogEntry, DecisionLogSummary, DecisionNodeState, DecisionStatus } from "@polpo-ai/react";

// ── SDK mock: the decision hooks and the client behind them ──
const state = vi.hoisted(() => ({
  status: undefined as unknown as DecisionStatus,
  decisions: [] as DecisionLogSummary[],
  total: undefined as number | undefined,
  facets: undefined as DecisionFacets | undefined,
  entry: null as DecisionLogEntry | null,
  nodes: [] as DecisionNodeState[],
  calls: [] as Array<{ fn: string; args: unknown[] }>,
  result: null as DecideResult | null,
  config: { settings: {} as Record<string, unknown> },
}));

vi.mock("@polpo-ai/react", async () => {
  const React = await import("react");
  const client = {
    getConfig: async () => state.config,
    getDecisionStatus: async () => state.status,
    updateSettings: async (patch: unknown) => { state.calls.push({ fn: "updateSettings", args: [patch] }); return state.config; },
    getDecision: async (id: string) => state.entry ?? ({ ...state.decisions.find((d) => d.id === id)!, questions: [{ name: "refund", type: "predicate", instructions: "Refund?" }], state: "I was charged twice" }),
  };
  return {
    usePolpo: () => ({ client }),
    useAgents: () => ({ agents: [{ name: "writer", identity: { avatar: "writer.png" } }] }),
    useEvents: () => ({ events: [] }),
    useDecide: () => {
      const [result, setResult] = React.useState<DecideResult | null>(null);
      return {
        decide: async (req: unknown) => { state.calls.push({ fn: "decide", args: [req] }); setResult(state.result); return state.result; },
        result, isDeciding: false, error: null, reset: () => setResult(null),
      };
    },
    useDecisions: (o: unknown) => {
      state.calls.push({ fn: "useDecisions", args: [o] });
      return {
        page: { decisions: state.decisions, total: state.total ?? state.decisions.length, ...(state.facets ? { facets: state.facets } : {}) },
        status: state.status, nodes: state.nodes, isLoading: false, isFetching: false, error: null,
        refetch: async () => {}, resolveNode: async (...args: unknown[]) => { state.calls.push({ fn: "resolveNode", args }); return state.nodes[0]; },
      };
    },
  };
});

vi.mock("@/components/ai-elements/message", () => ({
  MessageResponse: ({ children }: { children: ReactNode }) => <div data-testid="markdown">{children}</div>,
}));

vi.mock("@/hooks/use-vault-catalog", () => ({
  useVaultCatalog: () => ({ entries: [{ owner: "polpo-infra", service: "vercel-ai-gateway", type: "api_key", keys: ["token"], allowedAgents: [] }], error: null, loading: false, reload: () => {} }),
}));

import { MemoryRouter, useLocation } from "react-router-dom";
import { DecisionsPage } from "../src/pages/decisions";
import { DecisionsSection } from "../src/components/config/decisions-section";
import {
  answerBars, decisionFormFrom, decisionPatchFrom, decisionQuery, decisionSentence, draftToQuestion, outcomesOf, parseDecisionState, readDecisionFilters, writeDecisionFilters,
} from "../src/lib/decisions";
import { parseMissionData } from "../src/lib/mission-data";

const STATUS: DecisionStatus = {
  configured: true, model: "vercel-ai-gateway:typesafe-ai/jev", gateway: { id: "vercel-ai-gateway", label: "Vercel AI Gateway" },
  key: { ok: true, source: "vault", detail: "vault polpo-infra / vercel-ai-gateway (token)" }, unconfigured: "error", retention: 1000, retentionDays: 30, storeInputs: "capped",
  gateways: [{ id: "vercel-ai-gateway", label: "Vercel AI Gateway", envVar: "AI_GATEWAY_API_KEY" }],
};
const RESULT: DecideResult = {
  id: "dec_aaaaaa111111", model: "vercel-ai-gateway:typesafe-ai/jev", usage: {}, costUsd: 0.00021, calibrated: true, latencyMs: 180, uncertain: true,
  answers: [
    { name: "refund", type: "predicate", value: true, probability: 0.92, confidence: 0.92, uncertain: false },
    { name: "team", type: "choice", choice: "billing", probabilities: { billing: 0.55, support: 0.45 }, confidence: 0.55, threshold: 0.7, uncertain: true },
  ],
};

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  state.status = STATUS;
  state.result = RESULT;
  state.decisions = [{
    id: "dec_bbbbbb222222", at: "2026-11-26T10:00:00Z", caller: { kind: "agent", id: "writer" }, status: "ok", model: RESULT.model, calibrated: false, latencyMs: 100,
    costUsd: 0.001, usage: {}, answers: RESULT.answers, uncertain: true, stateHash: "ab".repeat(32), stateChars: 20, questions: [{ name: "refund", type: "predicate" }, { name: "team", type: "choice" }],
  }];
  state.nodes = [{ group: "Tickets", missionId: "m1", node: "route", status: "awaiting", suggested: "billing", reason: "The answer is uncertain (confidence 0.55 below 0.7)", startedAt: "2026-11-26T10:00:00Z" }];
  state.calls = [];
  state.total = undefined;
  state.facets = undefined;
  state.entry = null;
  state.config = { settings: {} };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const buttons = (text: string | RegExp) => [...document.querySelectorAll("button")].filter((b) => (typeof text === "string" ? b.textContent?.trim() === text : text.test(b.textContent ?? "")));
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const pick = async (el: HTMLSelectElement, value: string) => {
  await act(async () => { el.value = value; el.dispatchEvent(new Event("change", { bubbles: true })); });
};

const base = (patch: Partial<DecisionLogSummary>): DecisionLogSummary => ({
  id: "dec_x", at: "2026-11-26T10:00:00Z", caller: { kind: "api" }, status: "ok", model: "vercel-ai-gateway:typesafe-ai/jev", calibrated: true, latencyMs: 100,
  costUsd: 0.001, usage: {}, answers: [], uncertain: false, stateHash: "ab".repeat(32), stateChars: 20, questions: [], ...patch,
});

/** One decision of each kind, a failed one, and mission nodes waiting for / resolved by a person. */
const LOG: DecisionLogSummary[] = [
  base({
    id: "dec_pred00000001", caller: { kind: "agent", id: "writer", label: "task t1", taskId: "task-1234567890" },
    questions: [{ name: "refund", type: "predicate", instructions: "Is the customer asking for money back?" }],
    answers: [{ name: "refund", type: "predicate", value: true, probability: 0.92, confidence: 0.92, threshold: 0.8, uncertain: false }],
  }),
  base({
    id: "dec_choice000001", caller: { kind: "mission", id: "m1", label: "run → route" }, uncertain: true, calibrated: false,
    questions: [{ name: "decision", type: "choice", instructions: "Which team handles it?" }],
    answers: [{ name: "decision", type: "choice", choice: "billing", probabilities: { billing: 0.55, support: 0.45 }, confidence: 0.55, threshold: 0.7, uncertain: true }],
    node: { group: "run", missionId: "m1", node: "route", status: "decided", branch: "support", suggested: "billing", decidedBy: "ada@example.com", at: "2026-11-26T11:00:00Z" },
  }),
  base({
    id: "dec_score0000001", caller: { kind: "mission", id: "m2" }, uncertain: true,
    questions: [{ name: "decision", type: "score", instructions: "How severe is it?" }],
    answers: [{ name: "decision", type: "score", score: 1.6, level: "High", confidence: 0.5, threshold: 0.9, uncertain: true }],
    node: { group: "run2", missionId: "m2", node: "severity", status: "awaiting", suggested: "high", at: "2026-11-26T11:00:00Z" },
  }),
  base({
    id: "dec_rank00000001", caller: { kind: "chat" },
    questions: [{ name: "plan", type: "rank", instructions: "Which plan fits best?" }, { name: "ok", type: "predicate" }],
    answers: [
      { name: "plan", type: "rank", ranking: [{ id: "b", label: "Pro", score: 3 }, { id: "a", label: "Basic", score: 1 }], confidence: 0.8, uncertain: false },
      { name: "ok", type: "predicate", value: true, probability: 0.9, confidence: 0.9, uncertain: false },
    ],
  }),
  base({ id: "dec_error0000001", status: "error", error: "HTTP 401 from the gateway", questions: [{ name: "q", type: "predicate", instructions: "Spam?" }] }),
];
const FACETS: DecisionFacets = {
  type: { predicate: 3, choice: 1, score: 1, rank: 1 }, outcome: { certain: 2, uncertain: 2, error: 1, awaiting: 1, resolved: 1 },
  caller: { agent: 1, mission: 2, chat: 1, api: 1 }, agent: { writer: 1 }, model: { "vercel-ai-gateway:typesafe-ai/jev": 5 },
};

let location = "";
function LocationProbe() {
  const l = useLocation();
  useEffect(() => { location = `${l.pathname}${l.search}`; }, [l.pathname, l.search]);
  return null;
}
const lastQuery = () => state.calls.filter((c) => c.fn === "useDecisions").at(-1)!.args[0] as Record<string, unknown>;
const search = () => new URLSearchParams(location.split("?")[1] ?? "");

describe("the Decisions page", () => {
  const render = async (path = "/decisions") => {
    await act(async () => root.render(<MemoryRouter initialEntries={[path]}><DecisionsPage /><LocationProbe /></MemoryRouter>));
    await flush();
  };

  test("filters default to All: the query has only the page, and each filter reads All", async () => {
    state.decisions = LOG;
    state.facets = FACETS;
    await render();
    expect(lastQuery()).toEqual({ limit: 25, offset: 0, facets: true });
    const filters = $('[data-testid="decision-filters"]')!;
    for (const name of ["Kind", "Outcome", "Source", "Agent", "Model"]) expect(buttons(new RegExp(`^${name}: All$`)).length).toBe(1);
    expect(filters.textContent).toContain("All time");
    expect($('[data-testid="filter-chips"]')).toBeNull();
  });

  test("a row per kind: the question → the answer, kind chip, outcome, confidence with the threshold, source with links, model, time", async () => {
    state.decisions = LOG;
    await render();
    const row = (id: string) => $(`[data-decision="${id}"]`)!;
    const sentence = (id: string) => row(id).querySelector('[data-testid="decision-sentence"]')!.textContent;
    expect(sentence("dec_pred00000001")).toBe("Is the customer asking for money back? → Yes");
    expect(sentence("dec_choice000001")).toBe("Which team handles it? → billing");
    expect(sentence("dec_score0000001")).toBe("How severe is it? → High (1.60)");
    expect(sentence("dec_rank00000001")).toBe("Which plan fits best? → Pro > Basic");
    expect(sentence("dec_error0000001")).toBe("Spam? → HTTP 401 from the gateway");
    expect(row("dec_pred00000001").querySelector('[data-kind="predicate"]')!.textContent).toBe("Yes / no");
    expect(row("dec_choice000001").querySelector('[data-kind="choice"]')!.textContent).toBe("Choice");
    expect(row("dec_score0000001").querySelector('[data-kind="score"]')!.textContent).toBe("Score");
    expect(row("dec_rank00000001").textContent).toContain("+1 more question");
    // outcomes
    expect(row("dec_pred00000001").querySelector('[data-testid="outcome"]')!.textContent).toBe("Certain");
    expect(row("dec_choice000001").querySelector('[data-testid="outcome"]')!.textContent).toContain("Resolved by ada@example.com");
    expect(row("dec_choice000001").querySelector('[data-testid="outcome"]')!.textContent).toContain("Uncalibrated");
    expect(row("dec_choice000001").querySelector('[data-testid="branch"]')!.textContent).toContain("support");
    expect(row("dec_score0000001").querySelector('[data-testid="outcome"]')!.textContent).toContain("Waiting for a person");
    expect(row("dec_error0000001").querySelector('[data-testid="outcome"]')!.textContent).toBe("Failed");
    // confidence: bar and threshold mark
    const meter = row("dec_choice000001").querySelector('[role="meter"]')!;
    expect(meter.getAttribute("aria-valuenow")).toBe("0.55");
    expect(meter.getAttribute("aria-label")).toBe("Confidence 55%, threshold 70%");
    expect((row("dec_choice000001").querySelector('[data-testid="threshold-mark"]') as HTMLElement).style.left).toBe("70%");
    expect(row("dec_error0000001").querySelector('[role="meter"]')).toBeNull();
    // source: the agent with its page and the task; the mission
    expect(row("dec_pred00000001").querySelector('a[href="/agents/writer"]')!.textContent).toBe("writer");
    expect(row("dec_pred00000001").querySelector('a[href="/tasks/task-1234567890"]')).toBeTruthy();
    expect(row("dec_choice000001").querySelector('a[href="/missions/m1"]')!.textContent).toBe("Node route");
    expect(row("dec_pred00000001").textContent).toContain("vercel-ai-gateway:typesafe-ai/jev");
    expect(row("dec_pred00000001").querySelector("time")!.getAttribute("dateTime")).toBe("2026-11-26T10:00:00Z");
  });

  test("filters come from the URL into the query, show as chips, and a chip removes its filter (page back to 1)", async () => {
    state.decisions = LOG;
    state.total = 120;
    await render("/decisions?type=choice,score&outcome=uncertain,resolved&source=agent&agent=writer&model=m%3Ax&range=7d&q=refund&page=2&size=50&bogus=1");
    const q = lastQuery();
    expect(q).toMatchObject({ limit: 50, offset: 50, facets: true, type: ["choice", "score"], outcome: ["uncertain", "resolved"], caller: ["agent"], agent: ["writer"], model: ["m:x"], q: "refund" });
    expect(typeof q.since).toBe("string");
    expect(buttons(/^Kind/)[0].textContent).toContain("2");
    expect($<HTMLInputElement>('input[aria-label="Search decisions"]')!.value).toBe("refund");
    const chips = $('[data-testid="filter-chips"]')!;
    expect(chips.textContent).toContain("Resolved by a person");
    expect(chips.textContent).toContain("Last 7 days");
    await click($('button[aria-label="Remove the filter Choice"]')!);
    expect(search().get("type")).toBe("score");
    expect(search().get("page")).toBeNull();
    expect(search().get("size")).toBe("50");
    expect(lastQuery()).toMatchObject({ type: ["score"], offset: 0 });
  });

  test("a filter's options with counts; choosing one writes the URL; All clears it", async () => {
    state.decisions = LOG;
    state.facets = FACETS;
    await render("/decisions?page=3");
    await click(buttons(/^Outcome/)[0]);
    const group = $('[role="group"][aria-label="Outcome"]')!;
    const option = [...group.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Waiting for a person"))!;
    expect(option.textContent).toBe("Waiting for a person1");
    const all = [...group.querySelectorAll("button")].find((b) => b.textContent === "All")!;
    expect(all.getAttribute("aria-pressed")).toBe("true");
    await click(option);
    expect(search().get("outcome")).toBe("awaiting");
    expect(search().get("page")).toBeNull();
    expect(lastQuery()).toMatchObject({ outcome: ["awaiting"], offset: 0 });
    await click([...document.querySelectorAll('[role="group"][aria-label="Outcome"] button')].find((b) => b.textContent === "All")!);
    expect(search().get("outcome")).toBeNull();
    // the agent filter lists the agents the log has
    await click(buttons(/^Agent/)[0]);
    expect($('[role="group"][aria-label="Agent"]')!.textContent).toContain("writer1");
  });

  test("the search writes q to the URL after a pause", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await render();
      await type($<HTMLInputElement>('input[aria-label="Search decisions"]')!, "invoice");
      expect(search().get("q")).toBeNull();
      await act(async () => { vi.advanceTimersByTime(350); });
      expect(search().get("q")).toBe("invoice");
      expect(lastQuery()).toMatchObject({ q: "invoice" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("pagination: the server's total, page n of m, next / previous move the offset; the page size resets to page 1", async () => {
    state.decisions = LOG;
    state.total = 60;
    await render();
    const nav = $('nav[aria-label="Pagination"]')!;
    expect(nav.textContent).toContain("1–5 of 60 decisions");
    expect(nav.textContent).toContain("Page 1 of 3");
    expect($<HTMLButtonElement>('button[aria-label="Previous page"]')!.disabled).toBe(true);
    await click($('button[aria-label="Next page"]')!);
    expect(search().get("page")).toBe("2");
    expect(lastQuery()).toMatchObject({ limit: 25, offset: 25 });
    expect($('nav[aria-label="Pagination"]')!.textContent).toContain("Page 2 of 3");
    await click($('button[aria-label="Previous page"]')!);
    expect(search().get("page")).toBeNull();
    expect($('button[aria-label="Rows per page"]')).toBeTruthy();
  });

  test("a row opens the decision's sheet (click or Enter): questions with options, answers, the mission node, the input, cost; raw JSON only under Technical details", async () => {
    state.decisions = LOG;
    state.entry = {
      ...LOG[1], state: "Customer: **I was charged twice**",
      questions: [{ name: "decision", type: "choice", instructions: "Which team handles it?", choices: [{ value: "billing", description: "Charges and invoices" }, { value: "support" }], threshold: 0.7 }],
      node: { ...LOG[1].node!, reason: "The answer is uncertain (confidence 0.55 below 0.7)" }, usage: { inputTokens: 120, outputTokens: 3 },
    };
    await render();
    const row = $('[data-decision="dec_choice000001"]')!;
    await act(async () => { row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
    expect(search().get("decision")).toBe("dec_choice000001");
    const sheet = $('[data-testid="decision-sheet"]')!;
    expect(sheet.textContent).toContain("Which team handles it? → billing");
    const q = sheet.querySelector('[data-question="decision"]')!;
    expect(q.textContent).toContain("Charges and invoices");
    expect(q.textContent).toContain("threshold 70%");
    expect(q.querySelector('[data-bar="billing"] [role="meter"]')!.getAttribute("aria-valuenow")).toBe("0.55");
    const node = sheet.querySelector('[data-testid="decision-node"]')!;
    expect(node.textContent).toContain("Branch taken: support, chosen by ada@example.com");
    expect(node.textContent).toContain("the model suggested billing");
    expect(node.querySelector('[data-testid="markdown"]')!.textContent).toContain("confidence 0.55 below 0.7");
    expect(sheet.querySelector('[data-testid="decision-state"] [data-testid="markdown"]')!.textContent).toBe("Customer: **I was charged twice**");
    const facts = sheet.querySelector('[data-testid="decision-facts"]')!.textContent;
    expect(facts).toContain("$0.00100");
    expect(facts).toContain("100 ms");
    expect(facts).toContain("120 in · 3 out");
    expect(facts).toContain("No (Polpo's own model answered)");
    expect(sheet.querySelector('[data-testid="technical-details"]')?.textContent ?? "").not.toContain('"stateHash"');
    await click(sheet.querySelector('[data-testid="technical-toggle"]')!);
    expect(sheet.querySelector('[data-testid="technical-details"]')!.textContent).toContain('"stateHash"');
  });

  test("JSON input is shown highlighted; a deep link opens the sheet; a click on a row opens it too", async () => {
    state.decisions = LOG;
    state.entry = { ...LOG[0], state: '{"ticket":"charged twice"}', questions: [{ name: "refund", type: "predicate", instructions: "Is the customer asking for money back?" }] };
    await render("/decisions?decision=dec_pred00000001");
    const sheet = $('[data-testid="decision-sheet"]')!;
    expect(sheet.querySelector('[data-testid="decision-state"] pre')!.textContent).toContain('"ticket": "charged twice"');
    expect(sheet.textContent).toContain("Asked by");
    expect(sheet.querySelector('a[href="/tasks/task-1234567890"]')).toBeTruthy();
  });

  test("empty: with filters, a way to clear them; without, a way to try one", async () => {
    state.decisions = [];
    await render("/decisions?outcome=error");
    expect($('[data-testid="decisions-empty"]')!.textContent).toContain("No decisions match these filters");
    await click(buttons("Clear the filters")[0]!);
    expect(search().get("outcome")).toBeNull();
    expect($('[data-testid="decisions-empty"]')!.textContent).toContain("No decisions yet");
  });

  test("Try a decision: the playground (JSON state, a choice question) and the answers with probability bars", async () => {
    await render();
    expect($('[data-testid="decision-status"]')!.textContent).toContain("vercel-ai-gateway:typesafe-ai/jev");
    expect($('[data-testid="decision-status"]')!.textContent).toContain("vault polpo-infra / vercel-ai-gateway (token)");
    await click($('[data-testid="try-decision"]')!);
    await type($<HTMLTextAreaElement>('textarea[aria-label="State"]')!, '{"ticket":"charged twice"}');
    await type($<HTMLInputElement>('input[aria-label="Question name"]')!, "team");
    await pick($<HTMLSelectElement>('select[aria-label="Question type"]')!, "choice");
    await type($<HTMLInputElement>('input[aria-label="Instructions"]')!, "Which team?");
    await type($<HTMLTextAreaElement>('textarea[aria-label^="Options"]')!, "billing: Charges\nsupport");
    await type($<HTMLInputElement>('input[aria-label="Threshold"]')!, "0.7");
    await click(buttons("Decide")[0]!);
    expect(state.calls.find((c) => c.fn === "decide")!.args[0]).toEqual({
      state: { ticket: "charged twice" },
      questions: [{ name: "team", type: "choice", instructions: "Which team?", choices: [{ value: "billing", description: "Charges" }, { value: "support" }], threshold: 0.7 }],
    });
    const result = $('[data-testid="decide-result"]')!;
    expect(result.textContent).toContain("$0.00021");
    const team = result.querySelector('[data-answer="team"]')!;
    expect(team.textContent).toContain("billing");
    expect(team.textContent).toContain("Uncertain");
    expect(team.querySelector('[data-bar="billing"] [role="meter"]')!.getAttribute("aria-valuenow")).toBe("0.55");
    expect(team.querySelector('[data-bar="billing"]')!.textContent).toContain("55%");
  });

  test("a node waiting for a person: take the suggestion", async () => {
    await render();
    const nodes = $('[data-testid="decision-nodes"]')!;
    expect(nodes.textContent).toContain("route");
    expect(nodes.textContent).toContain("confidence 0.55 below 0.7");
    await click(buttons(/Take “billing”/)[0]!);
    expect(state.calls.find((c) => c.fn === "resolveNode")!.args).toEqual(["Tickets", "route", "billing"]);
  });

  test("not configured: the status points to Settings", async () => {
    state.status = { ...STATUS, configured: false, model: undefined, key: undefined };
    await render();
    expect($('[data-testid="decision-status"]')!.textContent).toContain("decide() refuses until one is set");
    expect($('[data-testid="decision-status"] a[href="/config?section=decisions"]')).toBeTruthy();
    await click($('[data-testid="try-decision"]')!);
    expect($('[data-testid="decisions-playground"] a[href="/config?section=decisions"]')).toBeTruthy();
  });
});

describe("the decision log's helpers", () => {
  test("filters ↔ URL: defaults left out, unknown values dropped, other parameters kept; the query", () => {
    const f = readDecisionFilters(new URLSearchParams("type=choice,nope&outcome=awaiting&source=mission&range=30d&page=3&size=100&decision=dec_1"));
    expect(f).toMatchObject({ type: ["choice"], outcome: ["awaiting"], source: ["mission"], agent: [], model: [], range: "30d", page: 3, size: 100, q: "" });
    expect(readDecisionFilters(new URLSearchParams("page=-2&size=7&range=1y"))).toMatchObject({ page: 1, size: 25, range: null });
    const written = writeDecisionFilters(new URLSearchParams("decision=dec_1"), { ...f, page: 1, size: 25, range: null, type: [] });
    expect(written.toString()).toBe("decision=dec_1&outcome=awaiting&source=mission");
    const now = Date.parse("2026-11-28T12:00:30Z");
    expect(decisionQuery(f, now)).toEqual({ limit: 100, offset: 200, facets: true, type: ["choice"], outcome: ["awaiting"], caller: ["mission"], since: "2026-10-29T12:00:00.000Z" });
  });

  test("a row's sentence and outcomes", () => {
    expect(decisionSentence(LOG[3])).toEqual({ question: "Which plan fits best?", answer: "Pro > Basic", more: 1 });
    expect(decisionSentence(LOG[4])).toEqual({ question: "Spam?", more: 0 });
    expect(decisionSentence(base({ questions: [{ name: "q", type: "predicate" }], answers: [{ name: "q", type: "predicate", value: false, uncertain: false }] }))).toEqual({ question: "q", answer: "No", more: 0 });
    expect(outcomesOf(LOG[1])).toEqual(["uncertain", "resolved"]);
    expect(outcomesOf(LOG[2])).toEqual(["uncertain", "awaiting"]);
    expect(outcomesOf({ ...LOG[1], node: { ...LOG[1].node!, decidedBy: "onUncertain" } })).toEqual(["uncertain"]);
  });
});

describe("Settings → Decisions", () => {
  test("loads the saved model with its vault entry and saves the form as settings", async () => {
    state.config = { settings: { decisionModel: { gateway: "vercel-ai-gateway", model: "typesafe-ai/jev", credentialRef: { owner: "polpo-infra", service: "vercel-ai-gateway" }, credentialField: "token" } } };
    await act(async () => root.render(<MemoryRouter><DecisionsSection /></MemoryRouter>));
    await flush();
    expect($<HTMLInputElement>('input[aria-label="Decision model"]')!.value).toBe("typesafe-ai/jev");
    expect($('[data-testid="decision-key-status"]')!.textContent).toContain("key from vault polpo-infra / vercel-ai-gateway (token)");
    await type($<HTMLInputElement>('input[aria-label="Fallback model"]')!, "openai/gpt-6-luna");
    await type($<HTMLInputElement>('input[aria-label="Fallback confidence"]')!, "0.6");
    await pick($<HTMLSelectElement>('select[aria-label="Without a decision model"]')!, "orchestrator");
    await click(buttons("Save")[0]!);
    expect(state.calls.find((c) => c.fn === "updateSettings")!.args[0]).toEqual({
      decisionModel: {
        gateway: "vercel-ai-gateway", model: "typesafe-ai/jev", credentialRef: { owner: "polpo-infra", service: "vercel-ai-gateway" }, credentialField: "token",
        fallback: { model: "openai/gpt-6-luna", confidenceBelow: 0.6 },
      },
      decisions: { unconfigured: "orchestrator" },
    });
  });

  test("the form helpers: a string model, an empty model removes it", () => {
    expect(decisionFormFrom("vercel-ai-gateway:typesafe-ai/jev", undefined)).toMatchObject({ gateway: "vercel-ai-gateway", model: "typesafe-ai/jev", credentialRef: null });
    expect(decisionPatchFrom(decisionFormFrom(undefined, { retention: 50 }))).toEqual({ decisionModel: null, decisions: { retention: 50 } });
  });
});

describe("mission and playbook documents", () => {
  test("decision nodes are read for the graph; malformed ones are left out", () => {
    const parsed = parseMissionData(JSON.stringify({
      tasks: [{ title: "Triage" }, { title: "Refund", dependsOn: ["Triage"] }],
      decisions: [
        { name: "route", afterTasks: ["Triage"], question: { type: "choice", instructions: "Team?", choices: [{ value: "billing" }] }, branches: { billing: ["Refund"] } },
        { name: "broken" },
      ],
    }));
    expect(parsed?.decisions?.map((d) => d.name)).toEqual(["route"]);
    expect(parseMissionData(JSON.stringify({ tasks: [] }))?.decisions).toBeUndefined();
  });
});

describe("decision helpers", () => {
  test("bars per type; drafts; state parsing", () => {
    expect(answerBars({ name: "a", type: "predicate", value: false, probability: 0.2, uncertain: false }).bars).toEqual([{ label: "yes", value: 0.2, chosen: false }, { label: "no", value: 0.8, chosen: true }]);
    expect(answerBars({ name: "r", type: "rank", uncertain: false, ranking: [{ id: "1", label: "Pro", score: 4 }, { id: "2", label: "Basic", score: 2 }] })).toMatchObject({ headline: "Pro > Basic", relative: true, bars: [{ value: 1 }, { value: 0.5 }] });
    expect(draftToQuestion({ name: "s", type: "score", instructions: "How bad?", list: "Low\nHigh\n", threshold: "" })).toEqual({ name: "s", type: "score", instructions: "How bad?", levels: ["Low", "High"] });
    expect(parseDecisionState("plain text")).toBe("plain text");
    expect(parseDecisionState("[1,2]")).toEqual([1, 2]);
  });
});
