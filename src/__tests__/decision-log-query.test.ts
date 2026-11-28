/**
 * The decision log's query: pagination (limit + offset, the cursor as an offset, total), the
 * filters (question type, outcome, caller kind, agent, model, time, text; lists match any value),
 * counts per filter value (each leaving its own filter out), a mission node's outcome kept on the
 * decision (waiting for a person, resolved by one), and the REST parameters.
 */
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileDecisionLogStore, decisionOutcomes, type DecisionLogEntry } from "../decisions/store.js";
import { decisionRoutes } from "../server/routes/decisions.js";
import type { DecisionService } from "../decisions/service.js";

let dir: string | undefined;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

const KEEP = { count: 1000, days: 0 };

function entry(i: number, patch: Partial<DecisionLogEntry> = {}): DecisionLogEntry {
  return {
    id: `dec_${String(i).padStart(8, "0")}`, at: new Date(Date.UTC(2026, 10, 1 + i)).toISOString(),
    caller: { kind: "api" }, status: "ok", model: "vercel-ai-gateway:typesafe-ai/jev", calibrated: true, latencyMs: 100, costUsd: 0.0001, usage: {},
    questions: [{ name: "refund", type: "predicate", instructions: "Is the customer asking for money back?" }],
    answers: [{ name: "refund", type: "predicate", value: true, probability: 0.9, confidence: 0.9, uncertain: false }],
    uncertain: false, stateHash: "0".repeat(64), stateChars: 10, state: "Charged twice",
    ...patch,
  };
}

/** 0–9: api predicates; 10–14 an agent's choices (uncertain); 15–16 failed; 17–19 mission scores. */
function seeded(): FileDecisionLogStore {
  dir = mkdtempSync(join(tmpdir(), "polpo-decision-log-"));
  const d = dir;
  const store = new FileDecisionLogStore(() => d);
  for (let i = 0; i < 20; i++) {
    let patch: Partial<DecisionLogEntry> = {};
    if (i >= 10 && i < 15) {
      patch = {
        caller: { kind: "agent", id: i % 2 ? "ada" : "bob", label: `task t${i}`, taskId: `t${i}` }, uncertain: true, model: "vercel-ai-gateway:other/model",
        questions: [{ name: "team", type: "choice", instructions: "Which team handles the invoice?", choices: [{ value: "billing" }, { value: "support" }], threshold: 0.8 }],
        answers: [{ name: "team", type: "choice", choice: "billing", probabilities: { billing: 0.6, support: 0.4 }, confidence: 0.6, threshold: 0.8, uncertain: true }],
      };
    } else if (i >= 15 && i < 17) {
      patch = { status: "error", error: "HTTP 401", answers: [] };
    } else if (i >= 17) {
      patch = {
        caller: { kind: "mission", id: "m1", label: `run → triage` },
        questions: [{ name: "decision", type: "score", instructions: "How severe?", levels: [{ label: "Low" }, { label: "High" }] }],
        answers: [{ name: "decision", type: "score", score: 1, level: "High", confidence: 0.7, threshold: 0.9, uncertain: true }], uncertain: true,
      };
    }
    store.add(entry(i, patch), KEEP);
  }
  return store;
}

describe("the decision log's query", () => {
  test("pagination: limit + offset, the cursor as an offset, total of every match, the limit capped", () => {
    const s = seeded();
    const first = s.list({ limit: 5 });
    expect(first).toMatchObject({ total: 20, offset: 0, limit: 5, nextCursor: "5" });
    expect(first.decisions.map((d) => d.id)[0]).toBe("dec_00000019"); // newest first
    const second = s.list({ limit: 5, offset: 5 });
    expect(second.decisions[0].id).toBe("dec_00000014");
    expect(s.list({ limit: 5, cursor: "5" }).decisions.map((d) => d.id)).toEqual(second.decisions.map((d) => d.id));
    const last = s.list({ limit: 5, offset: 15 });
    expect(last.decisions).toHaveLength(5);
    expect(last.nextCursor).toBeUndefined();
    expect(s.list({ limit: 5000 }).limit).toBe(200);
    expect(s.list({ offset: 100 }).decisions).toEqual([]);
  });

  test("filters: type, outcome, caller, agent, model, time, text; lists match any value; the summary keeps the instructions", () => {
    const s = seeded();
    expect(s.list({ type: ["choice"] }).total).toBe(5);
    expect(s.list({ type: ["choice", "score"] }).total).toBe(8);
    expect(s.list({ outcome: ["error"] }).total).toBe(2);
    expect(s.list({ outcome: ["uncertain"] }).total).toBe(8);
    expect(s.list({ outcome: ["certain"] }).total).toBe(10);
    expect(s.list({ caller: "agent,mission" }).total).toBe(8);
    expect(s.list({ agent: ["ada"] }).decisions.every((d) => d.caller.id === "ada")).toBe(true);
    expect(s.list({ agent: ["ada"] }).total).toBe(2);
    expect(s.list({ model: ["vercel-ai-gateway:other/model"] }).total).toBe(5);
    expect(s.list({ since: "2026-11-11T00:00:00.000Z", until: "2026-11-13T00:00:00.000Z" }).decisions.map((d) => d.id)).toEqual(["dec_00000011", "dec_00000010"]);
    expect(s.list({ q: "invoice billing" }).total).toBe(5);
    expect(s.list({ q: "HTTP 401" }).total).toBe(2);
    expect(s.list({ q: "nothing-like-this" }).total).toBe(0);
    expect(s.list({ type: [], outcome: [] }).total).toBe(20); // empty lists: all
    expect(s.list({ limit: 1 }).decisions[0].questions[0]).toEqual({ name: "decision", type: "score", instructions: "How severe?" });
  });

  test("facets: counts per value, each over the other filters only", () => {
    const s = seeded();
    const all = s.list({ facets: true, limit: 1 }).facets!;
    expect(all.type).toEqual({ predicate: 12, choice: 5, score: 3 });
    expect(all.caller).toEqual({ api: 12, agent: 5, mission: 3 });
    expect(all.agent).toEqual({ ada: 2, bob: 3 });
    expect(all.outcome).toEqual({ certain: 10, uncertain: 8, error: 2 });
    const filtered = s.list({ facets: true, type: ["choice"] }).facets!;
    expect(filtered.type).toEqual({ predicate: 12, choice: 5, score: 3 }); // its own filter left out
    expect(filtered.caller).toEqual({ agent: 5 });
    expect(s.list({}).facets).toBeUndefined();
  });

  test("a mission node's outcome: awaiting a person, then resolved by one; a late awaiting never undoes it", () => {
    const s = seeded();
    const id = "dec_00000019";
    expect(s.setNode(id, { group: "run", missionId: "m1", node: "triage", status: "awaiting", suggested: "high", reason: "uncertain", at: "2026-11-21T00:00:00.000Z" })).toBe(true);
    expect(s.list({ outcome: ["awaiting"] }).decisions.map((d) => d.id)).toEqual([id]);
    s.setNode(id, { group: "run", missionId: "m1", node: "triage", status: "decided", branch: "low", decidedBy: "ada@example.com", at: "2026-11-21T01:00:00.000Z" });
    s.setNode(id, { group: "run", node: "triage", status: "awaiting", at: "2026-11-21T02:00:00.000Z" });
    const e = s.get(id)!;
    expect(e.node).toMatchObject({ status: "decided", branch: "low", suggested: "high", decidedBy: "ada@example.com", reason: "uncertain" });
    expect(s.list({ outcome: ["resolved"] }).decisions.map((d) => d.id)).toEqual([id]);
    expect(s.list({ outcome: ["awaiting"] }).total).toBe(0);
    expect(s.list({ q: "ada@example.com" }).total).toBe(1);
    expect(decisionOutcomes({ status: "ok", uncertain: true, node: { group: "g", node: "n", status: "decided", decidedBy: "onUncertain", at: "" } })).toEqual(["uncertain"]);
    expect(s.setNode("dec_99999999", { group: "g", node: "n", status: "awaiting", at: "" })).toBe(false);
  });
});

describe("GET /decisions parameters", () => {
  test("lists comma separated, offset, facets, and the old single-value parameters still work", async () => {
    const store = seeded();
    const app = decisionRoutes({ service: () => ({ store } as unknown as DecisionService), nodes: () => undefined });
    const get = async (qs: string) => ((await (await app.request(`/?${qs}`)).json()) as { data: { decisions: Array<{ id: string }>; total: number; offset: number; limit: number; nextCursor?: string; facets?: Record<string, Record<string, number>> } }).data;
    const p = await get("limit=3&offset=3&type=choice,score&facets=true");
    expect(p).toMatchObject({ total: 8, offset: 3, limit: 3, nextCursor: "6" });
    expect(p.decisions.map((d) => d.id)).toEqual(["dec_00000014", "dec_00000013", "dec_00000012"]);
    expect(p.facets!.type).toMatchObject({ choice: 5, score: 3 });
    expect((await get("outcome=uncertain,error&caller=agent")).total).toBe(5);
    expect((await get("agent=bob&q=invoice")).total).toBe(3);
    expect((await get("model=vercel-ai-gateway%3Aother%2Fmodel")).total).toBe(5);
    expect((await get("since=2026-11-19")).total).toBe(2);
    expect((await get("uncertain=true&caller=mission")).total).toBe(3);
    expect((await get("status=error")).total).toBe(2);
    expect((await get("cursor=18")).decisions).toHaveLength(2);
    expect((await get("")).limit).toBe(50);
  });
});
