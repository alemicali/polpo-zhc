/**
 * Asking for changes and replacing requests (docs/autonomy.md §4): the person says what to change,
 * the agent asks again, the new version takes the place of the old one — and what nobody has to
 * answer any more leaves their approvals.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "@polpo-ai/core";
import { ApprovalManager } from "@polpo-ai/core/approval-manager";
import { REVISION_FIELD, personNote, previewChanges, sameActionTarget } from "@polpo-ai/core/approval-revisions";
import { AutonomyService, registerAutonomy } from "../autonomy/service.js";
import { gateChatCall } from "../autonomy/chat-gate.js";
import { approvalMessage } from "../autonomy/chat-resume.js";
import { approvalCardItem } from "../server/mcp-approval-card.js";
import { FileApprovalStore } from "../stores/file-approval-store.js";

const cleanup: Array<() => unknown> = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-23T10:00:00Z") }); });
afterEach(async () => { vi.useRealTimers(); for (const c of cleanup.splice(0)) await c(); });
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const settle = () => new Promise((r) => setTimeout(r, 15));

/** The real approval manager and file store under the autonomy service, as the orchestrator wires them. */
async function setup(policy: Record<string, unknown> = { level: "L1" }) {
  const dir = await mkdtemp(join(tmpdir(), "polpo-revisions-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const events: Array<{ event: string; data: any }> = [];
  const listeners = new Map<string, Array<(e: any) => void>>();
  const emitter = { emit: (event: string, data: any) => { events.push({ event, data }); for (const l of listeners.get(event) ?? []) l(data); return true; } };
  const store = new FileApprovalStore(dir);
  const manager = new ApprovalManager({ config: { settings: {} }, emitter, registry: {}, hooks: {} } as never, store);
  const over = new Set<string>();
  const service = new AutonomyService({
    polpoDir: dir, settings: () => undefined, teams: async () => [],
    agent: async (name) => ({ name, autonomy: policy }) as never,
    requestApproval: (o) => manager.requestHumanApproval(o),
    withdrawApproval: (id, o) => manager.withdraw(id, o),
    taskOver: async (id) => over.has(id),
    getApproval: (id) => manager.getRequest(id),
    listApprovals: () => manager.getAll(),
    onApprovalResolved: (l) => {
      for (const [event, status] of [["approval:resolved", ""], ["approval:withdrawn", "withdrawn"]] as const) {
        listeners.set(event, [...(listeners.get(event) ?? []), (e) => l({ requestId: e.requestId, status: status || e.status, resolvedBy: e.resolvedBy })]);
      }
    },
    pollMs: 10,
  });
  cleanup.push(registerAutonomy(dir, service));
  const pending = async () => (await manager.getPending()).map((r) => r.id);
  const last = async () => (await manager.getAll()).at(-1)!;
  return { dir, service, manager, events, pending, last, over };
}

const chat = { agent: "atlas", context: "chat" as const, thread: { kind: "session" as const, id: "s1" }, origin: { sessionId: "s1", context: "chat" } };
const offer = (price: string, extra: Record<string, unknown> = {}) => ({
  goal: `Offer ${price} € to marco for the suit`, outcome: "one private offer",
  scope: { tools: ["browser_*"], effects: ["communicate"], domains: ["vinted.it"], maxIrreversible: 1, preview: { price, message: `Would ${price} € work?` } }, ...extra,
});
const idIn = (text: string) => /int_[\w-]+/.exec(text)![0];

describe("asking for changes on a plan", () => {
  it("nothing is approved; the next plan is version 2 with what was asked and what changed", async () => {
    const { service, manager, pending, last } = await setup();
    const v1 = idIn(await service.intentTool("intent_propose", offer("109"), chat));
    const first = await last();
    expect(first.answers).toContain("revise");
    await manager.reject(first.id, "Make it 89", "ale", { answer: "revise" });
    await settle();
    expect(service.intents.get(v1)).toMatchObject({ status: "rejected", revise: true, note: "Make it 89" });
    expect(await pending()).toEqual([]);

    later(30_000);
    const text = await service.intentTool("intent_propose", offer("89"), chat);
    expect(text).toMatch(/proposed as version 2/);
    const second = await last();
    expect(await pending()).toEqual([second.id]);
    expect(second.preview?.revision).toMatchObject({ number: 2, previousId: first.id, asked: "Make it 89" });
    expect(second.preview?.revision?.changes).toContainEqual({ label: "price", before: "109", after: "89" });
    // clients that only know the fields (the phone app) show what was asked too
    expect(second.preview?.fields?.[0]).toEqual({ label: REVISION_FIELD, value: "Make it 89" });

    // and again: version 3
    await manager.reject(second.id, "Ask for a call too", "ale", { answer: "revise" });
    await settle();
    later(30_000);
    await service.intentTool("intent_propose", offer("89", { outcome: "one offer and a call", replaces: [idIn(text)] }), chat);
    expect((await last()).preview?.revision).toMatchObject({ number: 3, previousId: second.id, asked: "Ask for a call too" });
    // approving the last one gives the grant
    await manager.approve((await last()).id, "ale");
    await settle();
    expect(service.intents.list({ status: "active" })).toHaveLength(1);
  });

  it("a plain no does not make the next plan a new version", async () => {
    const { service, manager, last } = await setup();
    await service.intentTool("intent_propose", offer("109"), chat);
    await manager.reject((await last()).id, "No", "ale");
    await settle();
    await service.intentTool("intent_propose", { ...offer("20"), goal: "Something else" }, chat);
    expect((await last()).preview?.revision).toBeUndefined();
  });
});

describe("a new plan while others wait", () => {
  it("the agent must say whether it replaces one; replacing withdraws the old, a separate job keeps both", async () => {
    const { service, manager, pending, last, events } = await setup();
    const v1 = idIn(await service.intentTool("intent_propose", offer("109"), chat));
    const first = await last();
    const blocked = await service.intentTool("intent_propose", offer("89"), chat);
    expect(blocked).toMatch(/^Error: .*not proposed yet/);
    expect(blocked).toContain(v1);
    expect(await pending()).toEqual([first.id]);

    // a separate job: both wait
    await service.intentTool("intent_propose", { ...offer("5"), goal: "Leave a review", replaces: [] }, chat);
    const review = await last();
    expect(await pending()).toEqual([first.id, review.id]);

    // a new version: only the old one goes
    await service.intentTool("intent_propose", offer("89", { replaces: [v1] }), chat);
    const second = await last();
    expect(await pending()).toEqual([review.id, second.id]);
    expect(await manager.getRequest(first.id)).toMatchObject({ status: "withdrawn", resolution: { replacedBy: second.id } });
    expect(service.intents.get(v1)).toMatchObject({ status: "revoked", replacedBy: expect.stringMatching(/^int_/) });
    expect(events.filter((e) => e.event === "approval:withdrawn").map((e) => e.data.requestId)).toEqual([first.id]);
    // the old one can no longer be approved, and nobody "answered" it
    expect(await manager.approve(first.id, "ale")).toBeNull();
    expect(events.some((e) => e.event === "approval:resolved")).toBe(false);
  });

  it("another conversation's plan is not touched, and cannot be named", async () => {
    const { service, pending, last } = await setup();
    const other = idIn(await service.intentTool("intent_propose", offer("109"), { ...chat, thread: { kind: "session", id: "s2" }, origin: { sessionId: "s2" } }));
    const id = (await last()).id;
    expect(await service.intentTool("intent_propose", offer("89", { replaces: [other] }), chat)).toMatch(/there is no plan of yours/);
    await service.intentTool("intent_propose", offer("89"), chat);
    expect(await pending()).toHaveLength(2);
    expect(await pending()).toContain(id);
  });

  it("an approved plan that is replaced stops being a grant at once", async () => {
    const { service, manager, last } = await setup();
    const v1 = idIn(await service.intentTool("intent_propose", offer("109"), chat));
    await manager.approve((await last()).id, "ale");
    await settle();
    expect(service.intents.live("atlas", chat.thread)).toHaveLength(1);
    await service.intentTool("intent_propose", offer("89", { replaces: [v1] }), chat);
    expect(service.intents.live("atlas", chat.thread)).toHaveLength(0);
  });
});

describe("what nobody has to answer any more", () => {
  it("a plan the agent gives up, one whose time has passed, a deleted chat and a task that is over", async () => {
    const { service, manager, pending, last, over } = await setup();
    const a = idIn(await service.intentTool("intent_propose", offer("1"), chat));
    await service.intentTool("intent_update", { id: a, status: "revoked" }, chat);
    await settle();
    expect(await pending()).toEqual([]);

    await service.intentTool("intent_propose", { ...offer("2"), scope: { ...offer("2").scope, expiresAt: new Date(Date.now() + 60_000).toISOString() } }, chat);
    later(120_000);
    await service.sweep();
    await settle();
    expect(await pending()).toEqual([]);
    expect((await last()).status).toBe("withdrawn");

    await service.intentTool("intent_propose", offer("3"), chat);
    await service.closeThread(chat.thread, "the chat was deleted");
    expect(await pending()).toEqual([]);

    const task = { agent: "atlas", context: "task" as const, thread: { kind: "task" as const, id: "t1" }, origin: { taskId: "t1", context: "task" } };
    await service.intentTool("intent_propose", offer("4"), task);
    await service.sweep();
    expect(await pending()).toHaveLength(1);
    over.add("t1");
    await service.sweep();
    expect(await pending()).toEqual([]);
    expect(await manager.withdraw("nope")).toBeNull();
  });
});

describe("single actions in a chat", () => {
  const send = (dir: string, args: Record<string, unknown>) => gateChatCall(dir, { agent: "atlas", sessionId: "s1", tool: "mcp__gmail__send_message", args, meta: { ask: true } as never });

  it("the same recipient again replaces the request; another recipient or the same batch does not", async () => {
    const { dir, pending, manager } = await setup({});
    await send(dir, { to: "a@x.it", body: "Hello" });
    const [first] = await pending();
    // the same call again: the same request
    await send(dir, { to: "a@x.it", body: "Hello" });
    expect(await pending()).toEqual([first]);
    // two calls together: two requests
    await send(dir, { to: "a@x.it", body: "And the second mail" });
    expect(await pending()).toHaveLength(2);
    later(60_000);
    await send(dir, { to: "b@x.it", body: "Hello" });
    expect(await pending()).toHaveLength(3);
    await send(dir, { to: "a@x.it", body: "Hello, reworded" });
    const now = await pending();
    expect(now).toHaveLength(2);
    expect(now).not.toContain(first);
    expect((await manager.getRequest(now[1]))?.preview?.revision?.number).toBe(2);
  });

  it("changes asked: the call is refused with what to change, and the next one is the new version", async () => {
    const { dir, pending, manager } = await setup({});
    await send(dir, { to: "a@x.it", body: "Hello" });
    const [first] = await pending();
    await manager.reject(first, "Be more formal", "ale", { answer: "revise" });
    const again = await send(dir, { to: "a@x.it", body: "Hello" });
    expect(again).toMatchObject({ run: false });
    expect(again.run === false && again.text).toMatch(/asks for changes: "Be more formal"/);
    await send(dir, { to: "a@x.it", body: "Good morning" });
    const [second] = await pending();
    expect((await manager.getRequest(second))?.preview?.revision).toMatchObject({ number: 2, previousId: first, asked: "Be more formal", changes: [{ label: "body", before: "Hello", after: "Good morning" }] });
    // approved: it runs the new text
    await manager.approve(second, "ale");
    expect(await send(dir, { to: "a@x.it", body: "Good morning" })).toMatchObject({ run: true });
  });

  it("the agent can take back an action by its request id, only its own", async () => {
    const { dir, service, pending } = await setup({});
    await send(dir, { to: "a@x.it", body: "Hello" });
    const [id] = await pending();
    expect(await service.intentTool("intent_list", {}, chat)).toContain(id);
    expect(await service.intentTool("intent_update", { id, status: "revoked" }, { ...chat, agent: "other" })).toMatch(/^Error/);
    expect(await pending()).toEqual([id]);
    expect(await service.intentTool("intent_update", { id, status: "revoked" }, chat)).toMatch(/Taken back/);
    expect(await pending()).toEqual([]);
  });
});

describe("words and cards", () => {
  it("tells the agent to come back with a new version, naming the plan it replaces", () => {
    const m = approvalMessage({ requestId: "r1", status: "rejected", kind: "intent", answer: "revise", goal: "Offer 109", note: "make it 89", intentId: "int_1" });
    expect(m).toMatch(/^\[approval:r1\] Changes requested on: "Offer 109"\. The person said: "make it 89"\. Nothing was approved/);
    expect(m).toContain('replaces: ["int_1"]');
    // a no with a correction (the phone app has no "ask for changes" yet) invites a new version too
    expect(approvalMessage({ requestId: "r1", status: "rejected", kind: "intent", answer: "no", goal: "Offer 109", note: "make it 89", intentId: "int_1" })).toMatch(/propose the changed plan with replaces/);
    expect(approvalMessage({ requestId: "r1", status: "rejected", kind: "intent", answer: "no", goal: "Offer 109", note: "Rejected from mobile" })).toMatch(/Do not do it\. Ask them what they prefer/);
    expect(approvalMessage({ requestId: "r1", status: "rejected", kind: "action", answer: "revise", tool: "gmail_send", note: "shorter" })).toMatch(/Changes requested on: gmail_send\. .*Nothing ran\. Call gmail_send again now/);
  });

  it("notes, changes and targets", () => {
    expect(personNote("No")).toBeUndefined();
    expect(personNote("  no, make it 89 ")).toBe("no, make it 89");
    expect(previewChanges({ title: "A proposes: x", fields: [{ label: "Until", value: "1" }, { label: "Old", value: "o" }] }, { title: "A proposes: x", fields: [{ label: "Until", value: "2" }, { label: "New", value: "n" }] }))
      .toEqual([{ label: "New", after: "n" }, { label: "Old", before: "o" }]);
    expect(sameActionTarget({ listing_id: 1, image: "a.jpg", rank: 1 }, { listing_id: 1, image: "b.jpg", rank: 2 })).toBe(false);
    expect(sameActionTarget({ listing_id: 1, price: 10 }, { listing_id: 1, price: 9 })).toBe(true);
    expect(sameActionTarget({ title: "a" }, { title: "a" })).toBe(false);
  });

  it("the MCP card offers changes, shows the version and says what replaced it", () => {
    const base = { id: "r2", gateId: "autonomy-intent", gateName: "x", kind: "intent", payload: null, requestedAt: "2026-12-23T10:00:00Z", answers: ["once", "edit", "no"] };
    const item = approvalCardItem({ ...base, status: "pending", preview: { title: "t", fields: [{ label: REVISION_FIELD, value: "89" }, { label: "price", value: "89" }], revision: { number: 2, previousId: "r1", asked: "89" } } } as ApprovalRequest);
    expect(item.answers).toEqual(["once", "edit", "revise", "no"]);
    expect(item.fields).toEqual([{ label: "price", value: "89" }]);
    expect(item.revision?.number).toBe(2);
    expect(approvalCardItem({ ...base, status: "withdrawn", resolution: { replacedBy: "r3" } } as ApprovalRequest).replacedBy).toBe("r3");
  });
});
