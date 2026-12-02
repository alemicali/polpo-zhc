/**
 * Card payments: the approval rule applied by the server (always / threshold / currency mismatch),
 * Approvals requests without a taskId (resolving them never moves a task), waiting for a person,
 * continuing with an approval id, one fill per approval, the spending log, and the task-run wire.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalRequest, VaultEntry } from "@polpo-ai/core";
import { CardPaymentService, FileCardSpendingStore } from "../vault/card-payments.js";
import { handleCardPaymentWire } from "../core/card-payment-bridge.js";

const VISA = "4242424242424242";

function harness(entries: Record<string, Record<string, VaultEntry & { sharedFrom?: string }>>) {
  const dir = mkdtempSync(join(tmpdir(), "polpo-cards-"));
  const approvals = new Map<string, ApprovalRequest>();
  const asked: Array<{ gateId: string; gateName: string; payload: any }> = [];
  const listeners: Array<(e: { requestId: string; status: string; resolvedBy?: string }) => void> = [];
  const events: unknown[] = [];
  const service = new CardPaymentService({
    polpoDir: dir,
    vaultStore: () => ({
      getAllForAgent: async (agent) => entries[agent] ?? {},
      list: async (agent) => Object.entries(entries[agent] ?? {}).map(([service, e]) => ({ service, ...(e.sharedFrom ? { sharedFrom: e.sharedFrom } : {}) })),
    }),
    requestApproval: async (opts) => {
      asked.push(opts as any);
      const r: ApprovalRequest = { id: `ap${asked.length}`, gateId: opts.gateId, gateName: opts.gateName, status: "pending", payload: opts.payload, requestedAt: new Date().toISOString() };
      approvals.set(r.id, r);
      return r;
    },
    getApproval: async (id) => approvals.get(id),
    onApprovalResolved: (l) => { listeners.push(l); },
    emit: (_e, data) => { events.push(data); },
    pollMs: 10,
  });
  const resolve = (id: string, status: "approved" | "rejected", note?: string) => {
    const r = approvals.get(id)!;
    approvals.set(id, { ...r, status, resolvedBy: "owner@acme.it", ...(note ? { note } : {}) });
    for (const l of listeners) l({ requestId: id, status, resolvedBy: "owner@acme.it" });
  };
  return { dir, service, asked, approvals, resolve, events };
}

const card = (over: Record<string, string> = {}): VaultEntry => ({
  type: "card", label: "Agent card", credentials: { cardholder: "Mario Rossi", number: VISA, expiry: "12/30", cvv: "737", brand: "visa", approval: "always", ...over },
});

let h: ReturnType<typeof harness>;
afterEach(() => { if (h) rmSync(h.dir, { recursive: true, force: true }); });

describe("CardPaymentService", () => {
  beforeEach(() => {
    h = harness({
      ada: {
        card: card(),
        small: card({ approval: "threshold", autoApproveBelow: "50", autoApproveCurrency: "EUR" }),
        shared: { ...card(), sharedFrom: "boss" },
        login: { type: "login", credentials: { username: "a", password: "b" } },
      },
    });
  });

  it("approval always: asks in Approvals without a taskId, and returns pending when nobody answers in time", async () => {
    const access = h.service.accessFor("ada", { taskId: "t1", runId: "r1" });
    const r = await access.authorize({ service: "card", origin: "https://shop.example", title: "Checkout", amount: 12, currency: "EUR", reason: "Domain renewal", waitMs: 0 });
    expect(r).toMatchObject({ ok: true, status: "pending", approvalId: "ap1" });
    expect(h.asked).toHaveLength(1);
    const req = h.asked[0]!;
    expect(req.gateId).toBe("vault-card-payment");
    expect(req.gateName).toContain("shop.example");
    expect(req.gateName).toContain("•••• 4242");
    expect(req).not.toHaveProperty("taskId");
    expect(req.payload).toMatchObject({ kind: "card_payment", agent: "ada", owner: "ada", service: "card", taskId: "t1", amount: 12, currency: "EUR", origin: "https://shop.example" });
    expect(JSON.stringify(req)).not.toContain(VISA);
    expect(JSON.stringify(req)).not.toContain("737");
    const [row] = await h.service.store.list();
    expect(row).toMatchObject({ agent: "ada", service: "card", outcome: "pending", approvalId: "ap1", taskId: "t1", amount: 12 });
  });

  it("waits for the person: approved goes ahead, the fill is logged, the approval cannot be used twice", async () => {
    const access = h.service.accessFor("ada", { taskId: "t1" });
    const pending = access.authorize({ service: "card", origin: "https://shop.example", amount: 80, currency: "EUR", waitMs: 2_000 });
    await new Promise((r) => setTimeout(r, 20));
    h.resolve("ap1", "approved");
    const r = await pending;
    expect(r).toMatchObject({ ok: true, status: "approved", approvedBy: "person", approvalId: "ap1" });
    if (!r.ok || r.status !== "approved") throw new Error("not approved");
    await access.complete(r.spendId, { outcome: "filled", filled: ["cc-number", "cc-exp", "cc-csc"] });
    const [row] = await h.service.store.list({ service: "card" });
    expect(row).toMatchObject({ outcome: "filled", approvedBy: "person", resolvedBy: "owner@acme.it", filled: ["cc-number", "cc-exp", "cc-csc"] });
    const again = await access.authorize({ service: "card", approvalId: "ap1", origin: "https://shop.example", waitMs: 0 });
    expect(again).toMatchObject({ ok: false, status: "error" });
    expect(h.events.length).toBeGreaterThan(0);
  });

  it("continues with an approval id once it is approved (same agent, card and site only)", async () => {
    const access = h.service.accessFor("ada");
    const first = await access.authorize({ service: "card", origin: "https://shop.example", waitMs: 0 });
    expect(first.status).toBe("pending");
    h.resolve("ap1", "approved");
    expect(await h.service.accessFor("bob").authorize({ service: "card", approvalId: "ap1", waitMs: 0 })).toMatchObject({ ok: false });
    expect(await access.authorize({ service: "card", approvalId: "ap1", origin: "https://evil.example", waitMs: 0 })).toMatchObject({ ok: false, error: expect.stringMatching(/evil\.example/) });
    expect(await access.authorize({ service: "card", approvalId: "ap1", origin: "https://shop.example", waitMs: 0 })).toMatchObject({ ok: true, status: "approved" });
  });

  it("a rejection comes back with the person's note and is logged", async () => {
    const access = h.service.accessFor("ada");
    const pending = access.authorize({ service: "card", origin: "https://shop.example", waitMs: 2_000 });
    await new Promise((r) => setTimeout(r, 20));
    h.resolve("ap1", "rejected", "too expensive");
    expect(await pending).toMatchObject({ ok: false, status: "rejected", error: expect.stringMatching(/too expensive/) });
    expect((await h.service.store.list())[0]!.outcome).toBe("rejected");
  });

  it("threshold: below the limit in its currency is approved automatically, otherwise it asks", async () => {
    const access = h.service.accessFor("ada");
    const auto = await access.authorize({ service: "small", origin: "https://shop.example", amount: 49.5, currency: "eur", waitMs: 0 });
    expect(auto).toMatchObject({ ok: true, status: "approved", approvedBy: "auto" });
    expect(h.asked).toHaveLength(0);
    expect((await access.authorize({ service: "small", amount: 50, currency: "EUR", waitMs: 0 })).status).toBe("pending");
    expect((await access.authorize({ service: "small", amount: 5, currency: "USD", waitMs: 0 })).status).toBe("pending");
    expect((await access.authorize({ service: "small", waitMs: 0 })).status).toBe("pending");
    expect(h.asked).toHaveLength(3);
    const rows = await h.service.store.list({ agent: "ada" });
    expect(rows.map((r) => r.outcome)).toEqual(["pending", "pending", "pending", "approved"]);
    expect(rows[3]!.approvedBy).toBe("auto");
  });

  it("refuses what is not a usable card, records the owner of a shared one", async () => {
    const access = h.service.accessFor("ada");
    expect(await access.authorize({ service: "nope" })).toMatchObject({ ok: false });
    expect(await access.authorize({ service: "login" })).toMatchObject({ ok: false, error: expect.stringMatching(/not a payment card/) });
    await access.authorize({ service: "shared", waitMs: 0 });
    expect(h.asked[0]!.payload.owner).toBe("boss");
    const expired = harness({ ada: { old: card({ expiry: "01/20" }) } });
    expect(await expired.service.accessFor("ada").authorize({ service: "old" })).toMatchObject({ ok: false, error: expect.stringMatching(/expired/) });
    rmSync(expired.dir, { recursive: true, force: true });
  });

  it("the spending log file never holds a card number or CVV", async () => {
    await h.service.accessFor("ada").authorize({ service: "small", origin: "https://shop.example", amount: 1, currency: "EUR" });
    const raw = readFileSync(join(h.dir, "card-spending.json"), "utf-8");
    expect(raw).toContain("4242");
    expect(raw).not.toContain(VISA);
    expect(raw).not.toContain("737");
    expect(await new FileCardSpendingStore(h.dir).list({ outcome: "approved" })).toHaveLength(1);
  });
});

describe("task-run wire", () => {
  beforeEach(() => { h = harness({ ada: { small: card({ approval: "threshold", autoApproveBelow: "50", autoApproveCurrency: "EUR" }) } }); });

  it("takes the agent and task from the run record, never from the request", async () => {
    const run = async (id: string) => (id === "r1" ? { agentName: "ada", taskId: "t9", status: "running" as const, missionId: "m1" } : undefined);
    const r = await handleCardPaymentWire({ type: "card_payment", op: "authorize", runId: "r1", service: "small", amount: 3, currency: "EUR", agent: "mallory" } as any, { service: h.service, run });
    expect(r).toMatchObject({ ok: true, status: "approved" });
    const [row] = await h.service.store.list();
    expect(row).toMatchObject({ agent: "ada", taskId: "t9", missionId: "m1", runId: "r1" });
    const done = await handleCardPaymentWire({ type: "card_payment", op: "complete", runId: "r1", spendId: row!.id, outcome: "filled", filled: ["cc-number"] }, { service: h.service, run });
    expect(done).toEqual({ ok: true, status: "recorded" });
    expect((await h.service.store.list())[0]!.outcome).toBe("filled");
    expect(await handleCardPaymentWire({ type: "card_payment", op: "authorize", runId: "gone", service: "small" }, { service: h.service, run })).toMatchObject({ ok: false });
    expect(await handleCardPaymentWire({ type: "card_payment", op: "authorize", runId: "r1", service: "small" }, { service: undefined, run })).toMatchObject({ ok: false });
  });
});
