/**
 * Phase 4 (docs/autonomy.md §5, §6.4): intents — proposed (approval kind "intent", or active at
 * once), the calls inside run (counted), outside the scope they ask (deviated), irreversible ones
 * only when named; composite intents with steps left out; standing intents; the browser's
 * irreversible-click net and the pre-submit check.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ApprovalRequest } from "@polpo-ai/core";
import { classifyClick, comparePreview, intentCovers, intentLive, type Intent } from "@polpo-ai/core/intents";
import { AutonomyService, registerAutonomy } from "../autonomy/service.js";
import { directAutonomy, handleAutonomyWire } from "../autonomy/bridge.js";
import { wrapToolsWithGate } from "../autonomy/gate.js";
import { gateChatCall } from "../autonomy/chat-gate.js";
import { autonomySession } from "../autonomy/check-runs.js";
import { currentApprovedCall } from "../mcp/elicitation.js";
import { approvalMessage, chatToContinue } from "../autonomy/chat-resume.js";
import { intentRoutes } from "../server/routes/intents.js";

const dirs: string[] = [];
const unregister: Array<() => void> = [];
afterEach(async () => {
  for (const u of unregister.splice(0)) u();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(agentPolicy: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "polpo-intents-"));
  dirs.push(dir);
  const approvals = new Map<string, ApprovalRequest>();
  const listeners: Array<(e: { requestId: string; status: string; resolvedBy?: string }) => void> = [];
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  let n = 0;
  const service = new AutonomyService({
    polpoDir: dir,
    settings: () => undefined,
    agent: async (name) => (name === "atlas" ? { name, autonomy: agentPolicy } as never : undefined),
    teams: async () => [],
    requestApproval: async (opts) => {
      const r = { id: `apr_${++n}`, gateId: opts.gateId, gateName: opts.gateName, status: "pending", kind: opts.kind, origin: opts.origin, preview: opts.preview,
        decision: opts.decision, answers: opts.answers, payload: opts.payload, requestedAt: new Date(Date.now() + n).toISOString() } as unknown as ApprovalRequest;
      approvals.set(r.id, r);
      return r;
    },
    getApproval: async (id) => approvals.get(id),
    listApprovals: async () => [...approvals.values()],
    onApprovalResolved: (l) => { listeners.push(l); },
    emit: (event, data) => { events.push({ event, data }); },
    pollMs: 20,
  });
  unregister.push(registerAutonomy(dir, service));
  const resolve = async (id: string, status: "approved" | "rejected", resolution?: ApprovalRequest["resolution"], note?: string) => {
    const r = approvals.get(id)!;
    Object.assign(r, { status, resolvedBy: "alessio", resolvedAt: new Date().toISOString(), ...(resolution ? { resolution } : {}), ...(note ? { note } : {}) });
    for (const l of listeners) l({ requestId: id, status, resolvedBy: "alessio" });
    await new Promise((r) => setTimeout(r, 20));
  };
  return { dir, service, approvals, resolve, events };
}

const intent = (scope: Intent["scope"], extra: Partial<Intent> = {}): Intent => ({
  id: "int_1", agent: "atlas", goal: "sell the lamp", outcome: "listed on vinted", scope, status: "active",
  usage: { actions: 0, irreversible: 0 }, createdAt: "", updatedAt: "", ...extra,
});

describe("intent coverage (pure)", () => {
  it("inside, deviated in the same family, or unrelated", () => {
    const i = intent({ tools: ["browser_*"], domains: ["vinted.it"], effects: ["publish"] });
    expect(intentCovers(i, { tool: "browser_click", domain: "www.vinted.it", effect: { effect: "publish", reversible: "window", audience: "public" } })).toEqual({ kind: "inside", irreversible: true });
    expect(intentCovers(i, { tool: "browser_click", domain: "subito.it", effect: { effect: "publish" } })).toMatchObject({ kind: "deviated", reason: expect.stringContaining("subito.it") });
    expect(intentCovers(i, { tool: "gmail_send", effect: { effect: "communicate", reversible: "no" } })).toEqual({ kind: "outside" });
    // irreversible only when named, or up to maxIrreversible
    const capped = intent({ tools: ["browser_click"], maxIrreversible: 1 }, { usage: { actions: 1, irreversible: 1 } });
    expect(intentCovers(capped, { tool: "browser_click", effect: { effect: "spend", reversible: "no" } })).toMatchObject({ kind: "deviated", reason: expect.stringContaining("used up") });
    // a glob or another effect does not name a payment; the exact tool does
    expect(intentCovers(intent({ tools: ["browser_*"], effects: ["publish"] }), { tool: "browser_click", effect: { effect: "spend", reversible: "no" } })).toMatchObject({ kind: "deviated", reason: expect.stringContaining("does not include spend") });
    expect(intentCovers(intent({ tools: ["browser_click"] }), { tool: "browser_click", effect: { effect: "spend", reversible: "no" } }).kind).toBe("inside");
    // recipients and expiry
    const msg = intent({ tools: ["whatsapp_send"], recipients: ["+39 333 1234567"] });
    expect(intentCovers(msg, { tool: "whatsapp_send", args: { to: "393331234567" } }).kind).toBe("inside");
    expect(intentCovers(msg, { tool: "whatsapp_send", args: { to: "+39 320 0000000" } })).toMatchObject({ kind: "deviated" });
    expect(intentCovers(intent({ tools: ["x"], expiresAt: "2000-01-01T00:00:00Z" }), { tool: "x" }).kind).toBe("outside");
  });

  it("an active intent does not turn harmless steps into questions: only consequential calls deviate", () => {
    const i = intent({ tools: ["browser_click", "browser_navigate"], domains: ["vinted.it"], effects: ["publish"] });
    // another browser tool, a read, a command, the agent's own bookkeeping: the agent's rules decide
    expect(intentCovers(i, { tool: "browser_tabs" })).toEqual({ kind: "outside" });
    expect(intentCovers(i, { tool: "browser_click", domain: "google.com", effect: { effect: "write_local", reversible: "window" } })).toEqual({ kind: "outside" });
    expect(intentCovers(intent({ tools: ["intent_update", "bash"] }), { tool: "intent_list" })).toEqual({ kind: "outside" });
    expect(intentCovers(intent({ effects: ["write_local"], tools: ["write"] }), { tool: "bash" })).toEqual({ kind: "outside" });
    // a publish, a payment or a message outside the scope still stops it
    expect(intentCovers(i, { tool: "browser_click", domain: "subito.it", effect: { effect: "publish" } }).kind).toBe("deviated");
    expect(intentCovers(i, { tool: "browser_click", domain: "vinted.it", effect: { effect: "spend", reversible: "no" } }).kind).toBe("deviated");
  });

  it("clicks: buy, offer, publish, delete, send (Italian and English); a confirm on a checkout page is a payment", () => {
    expect(classifyClick("Acquista ora")?.effect).toBe("spend");
    expect(classifyClick("Buy now")?.effect).toBe("spend");
    expect(classifyClick("Fai un'offerta")?.effect).toBe("communicate");
    expect(classifyClick("Pubblica annuncio")?.effect).toBe("publish");
    expect(classifyClick("Carica")).toBeUndefined();
    expect(classifyClick("Elimina")?.effect).toBe("delete");
    expect(classifyClick("Conferma", "https://www.subito.it/checkout/123")?.effect).toBe("spend");
    expect(classifyClick("Avanti")).toBeUndefined();
  });

  it("pre-submit: the page must show the preview values (prices in any usual form)", () => {
    const page = "Lampada vintage anni 70\nPrezzo 25,00 €\nCondizioni: ottime";
    expect(comparePreview({ title: "Lampada vintage anni 70", price: "25" }, page)).toEqual([]);
    expect(comparePreview({ title: "Lampada vintage anni 70", price: "30" }, page)).toEqual([{ field: "price", expected: "30" }]);
  });

  it("the pre-submit check compares what a page shows as written, not the plan's description", () => {
    const text = "Ciao Andrea, sono Alessio 👋\n\nÈ ancora «disponibile», quando ti posso chiamare?";
    const plan = { Destinatario: "Andrea (AutoScout24) · +39 329 000 0000", Testo: text, Allegati: "Nessuno", Quando: "23/12/2026 alle 09:10, una sola volta", chat: "https://www.vinted.it/inbox/1" };
    // the page draws the emoji as an image and breaks lines its own way
    const page = "+39 329 000 0000\nCiao Andrea, sono Alessio È ancora «disponibile»,\nquando ti posso chiamare?";
    expect(comparePreview(plan, page)).toEqual([]);
    expect(comparePreview(plan, "Bozza: 📦 Ender 3 Pro – 100 €").map((m) => m.field)).toEqual(["Testo"]);
    expect(comparePreview({ testo: "Nessuna didascalia", messaggio: "👍" }, "chat")).toEqual([]);
    // two messages: the one being sent now is enough; neither is not
    const two = { "Messaggio 1": "Primo messaggio", "Messaggio 2": "Secondo messaggio" };
    expect(comparePreview(two, "… Primo messaggio")).toEqual([]);
    expect(comparePreview(two, "altro")).toHaveLength(2);
  });

  it("a long text is a row, not a button", () => {
    expect(classifyClick("Invia messaggio")?.effect).toBe("communicate");
    expect(classifyClick("Davide Micali 14:49 Bozza: domani ti rispondo e ti mando la stampante con il corriere, poi mi dici se è arrivata bene")).toBeUndefined();
  });
});

describe("intents in the service and the gates", () => {
  it("an intent with no expiry stops after a day without activity; standing ones stay", () => {
    const now = new Date("2026-12-20T12:00:00Z");
    const old = intent({ tools: ["browser_*"] }, { createdAt: "2026-12-17T16:00:00Z", updatedAt: "2026-12-17T16:00:00Z" });
    expect(intentLive(old, now)).toBe(false);
    expect(intentLive({ ...old, updatedAt: "2026-12-20T09:00:00Z" }, now)).toBe(true);
    expect(intentLive({ ...old, standing: true }, now)).toBe(true);
    expect(intentLive({ ...old, scope: { ...old.scope, expiresAt: "2026-12-21T00:00:00Z" } }, now)).toBe(true);
  });

  it("a tool the person allowed always is not asked again because it is outside a live intent", async () => {
    const { service } = await setup({ level: "L2", rules: [{ id: "ask-msg", match: { tools: ["message_agent"] }, decision: "ask" }] });
    const thread = { kind: "session" as const, id: "s1" };
    const now = new Date().toISOString();
    const live = intent({ tools: ["browser_*"], effects: ["communicate"], domains: ["web.whatsapp.com"] }, { id: "int_live", thread, createdAt: now, updatedAt: now });
    (service.intents as unknown as { load(): Intent[] }).load().push(live);
    const call = { tool: "message_agent", args: { agent: "whatsapp", message: "x" }, effect: { effect: "communicate" as const } };
    const before = await service.decide(call, { agent: "atlas", context: "chat", thread });
    expect(before.decision).toBe("ask");
    service.addAlways("atlas", { id: "always-x", match: { tools: ["message_agent"] }, decision: "auto" });
    const after = await service.decide(call, { agent: "atlas", context: "chat", thread });
    expect(after.decision).toBe("auto");
  });

  it("proposed → approval kind intent → active; calls inside run counted, the rest asks", async () => {
    const { service, approvals, resolve, events } = await setup({ level: "L3" });
    const thread = { kind: "task" as const, id: "t1" };
    const text = await service.intentTool("intent_propose", {
      goal: "Publish the lamp on Vinted", outcome: "a live listing at 25 €",
      scope: { tools: ["browser_*"], domains: ["vinted.it"], effects: ["publish", "write_local"], maxIrreversible: 1 },
    }, { agent: "atlas", context: "task", thread, origin: { taskId: "t1" } });
    expect(text).toMatch(/is proposed: the person sees it in their Approvals \(request apr_1\)/);
    const req = approvals.get("apr_1")!;
    expect(req).toMatchObject({ kind: "intent", gateId: "autonomy-intent" });
    expect(req.preview?.fields?.map((f) => f.label)).toEqual(expect.arrayContaining(["Tools", "Sites", "Irreversible actions"]));

    // before the answer the publish click asks
    const click = { tool: "browser_click", args: { selector: "@e9" }, effect: { effect: "publish" as const, reversible: "window" as const, audience: "public" as const }, domain: "vinted.it" };
    expect((await service.decide(click, { agent: "atlas", context: "task", thread })).decision).toBe("ask");
    await resolve("apr_1", "approved");
    const id = service.intents.list({ agent: "atlas" })[0].id;
    expect(service.intents.get(id)?.status).toBe("active");
    expect(events.some((e) => e.event === "intent:updated" && e.data.status === "active")).toBe(true);

    const inside = await service.decide(click, { agent: "atlas", context: "task", thread });
    expect(inside).toMatchObject({ decision: "auto", source: { layer: "intent", ruleId: id } });
    expect(service.intents.get(id)?.usage).toEqual({ actions: 1, irreversible: 1 });
    // the one irreversible action is used: the next publish asks, saying why
    const again = await service.decide(click, { agent: "atlas", context: "task", thread });
    expect(again.decision).toBe("ask");
    expect(again.reason).toMatch(/outside the intent "Publish the lamp on Vinted": the intent's 1 irreversible actions are used up/);
    // another thread is not covered
    expect((await service.decide(click, { agent: "atlas", context: "task", thread: { kind: "task", id: "t2" } })).source.layer).not.toBe("intent");
  });

  it("a scheduled check works under the intent approved in its chat; what it asks belongs to the chat", async () => {
    const { dir, service, resolve } = await setup({ level: "L2" });
    const sessions = new Map<string, { scope?: string }>([["chat", {}], ["runs", { scope: "check-runs:chat" }], ["orphan", { scope: "check-runs:deleted" }], ["other", {}]]);
    const store = { getSession: async (id: string) => sessions.get(id) };
    expect(await autonomySession(store, "runs")).toBe("chat");
    expect(await autonomySession(store, "chat")).toBe("chat");
    expect(await autonomySession(store, "orphan")).toBe("orphan");
    expect(await autonomySession(store, "missing")).toBe("missing");
    expect(await autonomySession(store, undefined)).toBeUndefined();

    const mail = { goal: "New year wishes at midnight", outcome: "one email sent", scope: { tools: ["mcp__gmail__send_message"], effects: ["communicate"], maxIrreversible: 1 } };
    await service.intentTool("intent_propose", mail, { agent: "atlas", context: "chat", thread: { kind: "session", id: "chat" }, origin: { sessionId: "chat" } });
    await resolve("apr_1", "approved");

    const run = (await autonomySession(store, "runs"))!;
    expect(await service.intentTool("intent_list", {}, { agent: "atlas", context: "chat", thread: { kind: "session", id: run }, origin: { sessionId: run } })).toContain("ACTIVE: New year wishes at midnight");
    const call = { agent: "atlas", tool: "mcp__gmail__send_message", args: { to: ["fabio@example.com"], body: "Auguri" }, meta: { ask: true } };
    expect(await gateChatCall(dir, { ...call, sessionId: run })).toEqual({ run: true, approvalId: "apr_1" });
    // used up: the run asks, in the chat
    const asked = await gateChatCall(dir, { ...call, sessionId: run });
    expect(asked).toMatchObject({ run: false });
    expect((await service.findChatRequest("chat", call.tool, call.args))?.id).toBe((asked as { approvalId?: string }).approvalId);
    // another chat's approvals are not touched
    expect(await gateChatCall(dir, { ...call, sessionId: (await autonomySession(store, "other"))! })).toMatchObject({ run: false });
  });

  it("a call inside an intent the person approved carries that approval: a connector that asks to confirm it (Gmail) is answered for them", async () => {
    const { dir, service, resolve } = await setup({ level: "L2" });
    const mail = { goal: "Answer Andrea", outcome: "one email sent", scope: { tools: ["mcp__gmail__send_message"], effects: ["communicate"], maxActions: 2, maxIrreversible: 2 } };
    const args = { to: ["andrea@example.com"], body: "Hi" };
    // the connector already asked once: its tool is on "ask", and the approved intent still covers it
    const meta = { ask: true };

    // the chat loop
    await service.intentTool("intent_propose", mail, { agent: "atlas", context: "chat", thread: { kind: "session", id: "s1" }, origin: { sessionId: "s1" } });
    await resolve("apr_1", "approved");
    expect(await gateChatCall(dir, { agent: "atlas", sessionId: "s1", tool: "mcp__gmail__send_message", args, meta })).toEqual({ run: true, approvalId: "apr_1" });
    // outside it (another chat) the person is asked as before
    expect(await gateChatCall(dir, { agent: "atlas", sessionId: "s2", tool: "mcp__gmail__send_message", args, meta })).toMatchObject({ run: false });

    // the run toolset (tasks)
    const thread = { kind: "task" as const, id: "t1" };
    await service.intentTool("intent_propose", mail, { agent: "atlas", context: "task", thread, origin: { taskId: "t1" } });
    const id = service.intents.list({ taskId: "t1" })[0].approvalId!;
    await resolve(id, "approved");
    const seen: Array<string | undefined> = [];
    const tool = { name: "mcp__gmail__send_message", label: "send", description: "", parameters: {}, autonomyMeta: meta,
      execute: async () => { seen.push(currentApprovedCall()); return { content: [], details: undefined }; } } as unknown as AgentTool<any>;
    const [wrapped] = wrapToolsWithGate([tool], { access: directAutonomy(service), agent: "atlas", context: "task", thread, origin: { taskId: "t1" } });
    await wrapped.execute("c1", args);
    expect(seen).toEqual([id]);
  });

  it("an intent that started by itself is nobody's approval", async () => {
    const { service } = await setup({ level: "L3" });
    const thread = { kind: "session" as const, id: "s1" };
    const now = new Date().toISOString();
    (service.intents as unknown as { load(): Intent[] }).load().push(intent({ tools: ["mcp__gmail__send_message"], effects: ["communicate"], maxIrreversible: 1 }, { thread, createdAt: now, updatedAt: now }));
    const r = await service.decide({ tool: "mcp__gmail__send_message", args: {} }, { agent: "atlas", context: "chat", thread });
    expect(r.source.layer).toBe("intent");
    expect(r.approvalId).toBeUndefined();
  });

  it("composite: the person leaves a step out; a step that leaves its scope stops alone", async () => {
    const { service, resolve } = await setup({ level: "L3" });
    const thread = { kind: "session" as const, id: "s1" };
    await service.intentTool("intent_propose", {
      goal: "Sell two items", outcome: "both listed",
      scope: { tools: ["browser_*"] },
      steps: [
        { goal: "List the lamp on Vinted", outcome: "listed", scope: { tools: ["browser_*"], domains: ["vinted.it"], effects: ["publish"] } },
        { goal: "List the chair on Subito", outcome: "listed", scope: { tools: ["browser_*"], domains: ["subito.it"], effects: ["publish"] } },
      ],
    }, { agent: "atlas", context: "chat", thread, origin: { sessionId: "s1" } });
    const [parent] = service.intents.list({ agent: "atlas" }).filter((i) => !i.parentId);
    const steps = service.intents.children(parent.id);
    const vinted = steps.find((x) => /Vinted/.test(x.goal))!;
    const subito = steps.find((x) => /Subito/.test(x.goal))!;
    expect(steps).toHaveLength(2);
    await resolve(parent.approvalId!, "approved", { answer: "edit", editedArgs: { skip: [subito.id] } });
    expect(service.intents.get(subito.id)?.status).toBe("revoked");
    expect(service.intents.get(vinted.id)?.status).toBe("active");
    const publish = (domain: string) => ({ tool: "browser_click", args: { selector: "@e1" }, effect: { effect: "publish" as const, reversible: "window" as const }, domain });
    expect((await service.decide(publish("vinted.it"), { agent: "atlas", context: "chat", thread })).source.layer).toBe("intent");
    expect((await service.decide(publish("subito.it"), { agent: "atlas", context: "chat", thread })).decision).toBe("ask");
  });

  it("starts at once when the agent may already do all of it; standing intents cover every chat", async () => {
    const { service, approvals } = await setup({ level: "L3" });
    const text = await service.intentTool("intent_propose", { goal: "Tidy the notes", outcome: "one file", scope: { effects: ["write_local"] } },
      { agent: "atlas", context: "task", thread: { kind: "task", id: "t1" }, origin: { taskId: "t1" } });
    expect(text).toMatch(/is active/);
    expect(approvals.size).toBe(0);

    const made = service.intents.create({ goal: "Answer buyers", outcome: "replies about availability and shipping", standing: true, scope: { tools: ["whatsapp_send"] } }, { agent: "atlas", by: "alessio" });
    expect(made.intent?.status).toBe("active");
    const r = await service.decide({ tool: "whatsapp_send", args: { to: "+39 333", text: "Sì, è disponibile" } }, { agent: "atlas", context: "chat", thread: { kind: "session", id: "any" } });
    expect(r).toMatchObject({ decision: "auto", source: { layer: "intent" } });
    expect(service.intents.describe("atlas", { kind: "session", id: "any" })).toMatch(/ACTIVE \(standing\): Answer buyers/);
    // revoked: it asks again (the chat's message preview)
    service.intents.revoke(made.intent!.id, "alessio");
    expect((await service.decide({ tool: "whatsapp_send", args: { to: "+39 333" } }, { agent: "atlas", context: "chat", thread: { kind: "session", id: "any" } })).source.layer).not.toBe("intent");
  });

  it("a rejected intent tells the chat; the chat goes on with a line", async () => {
    expect(chatToContinue({ requestId: "apr_1", status: "rejected", kind: "intent", origin: { sessionId: "s1", context: "chat" } })).toBe("s1");
    expect(approvalMessage({ requestId: "apr_1", status: "approved", kind: "intent", goal: "Sell the lamp" })).toBe("[approval:apr_1] Intent approved: \"Sell the lamp\". Go on with it now; the calls inside it run without asking.");
    expect(approvalMessage({ requestId: "apr_1", status: "rejected", kind: "intent", goal: "Sell the lamp", note: "not yet" })).toMatch(/Intent not approved: "Sell the lamp"\. The person said: "not yet"/);
  });

  it("the run gate: an irreversible click asks; inside an intent it runs after the pre-submit check", async () => {
    const { service, approvals } = await setup({ level: "L3" });
    const clicks: unknown[] = [];
    let page = "Lampada vintage · 30,00 €";
    const click: AgentTool<any> = Object.assign({
      name: "browser_click", label: "click", description: "click", parameters: { type: "object", properties: {} } as never,
      execute: async (_id: string, params: unknown) => { clicks.push(params); return { content: [{ type: "text" as const, text: "clicked" }], details: {} }; },
    } as AgentTool<any>, {
      autonomyClassify: async () => ({ effect: { effect: "publish" as const, reversible: "window" as const, audience: "public" as const }, label: "Pubblica annuncio", url: "https://www.vinted.it/items/new", domain: "vinted.it", snapshot: async () => page }),
    });
    const [gated] = wrapToolsWithGate([click], { access: directAutonomy(service), agent: "atlas", context: "task", thread: { kind: "task", id: "t1" }, origin: { taskId: "t1" }, waitMs: 0 });
    const asked = await gated.execute("c1", { selector: "@e9" });
    expect((asked.content[0] as { text: string }).text).toMatch(/Waiting for a person's approval/);
    expect(approvals.get("apr_1")?.preview?.args).toEqual({ selector: "@e9", __element: "Pubblica annuncio", __page: "https://www.vinted.it/items/new" });
    expect(clicks).toHaveLength(0);

    service.intents.create({ goal: "List the lamp", outcome: "listed", scope: { tools: ["browser_*"], domains: ["vinted.it"], effects: ["publish"], preview: { title: "Lampada vintage", price: "25" } } },
      { agent: "atlas", thread: { kind: "task", id: "t1" }, by: "alessio" });
    const blocked = await gated.execute("c2", { selector: "@e9" });
    expect((blocked.content[0] as { text: string }).text).toMatch(/Not clicked: the page does not show what the intent "List the lamp" says \(price: "25"\)/);
    page = "Lampada vintage · 25,00 €";
    const ran = await gated.execute("c3", { selector: "@e9" });
    expect((ran.content[0] as { text: string }).text).toBe("clicked");
    expect(clicks).toEqual([{ selector: "@e9" }]);
  });

  it("the chat gate classifies too; the agent's intent tools work over the socket", async () => {
    const { dir, service } = await setup({ level: "L2" });
    const verdict = await gateChatCall(dir, {
      agent: "atlas", sessionId: "s1", tool: "browser_click", args: { selector: "@e3" },
      classifier: async () => ({ effect: { effect: "spend", reversible: "no", amount: true }, label: "Acquista", url: "https://www.vinted.it/checkout", domain: "vinted.it" }),
    });
    expect(verdict).toMatchObject({ run: false });
    expect(verdict.run === false && verdict.text).toMatch(/shown to them as a card in this chat/);

    const reply = await handleAutonomyWire({ type: "autonomy", runId: "r1", op: "intent", intent: { name: "intent_list", args: {} } }, {
      service, run: async () => ({ agentName: "atlas", taskId: "t9", status: "running" }) as never,
    });
    expect(reply).toEqual({ ok: true, text: expect.stringContaining("No open intents here") });
    // a runner cannot lower a call's effect: only a browser click's classified effect is taken
    const lowered = await handleAutonomyWire({ type: "autonomy", runId: "r1", op: "decide", call: { tool: "whatsapp_send", args: {}, effect: { effect: "read" } } }, {
      service, run: async () => ({ agentName: "atlas", taskId: "t9", status: "running" }) as never,
    });
    expect(lowered.ok && "result" in lowered && lowered.result.effect.effect).toBe("communicate");
  });
});

describe("REST /intents", () => {
  it("a person writes one (active at once), lists, reads it with its steps, reports progress and revokes", async () => {
    const { service } = await setup({ level: "L2" });
    const app = intentRoutes({ service: () => service, agent: async (n) => (n === "atlas" ? { name: n } as never : undefined) });
    const send = (method: string, path: string, body?: unknown) => app.request(path, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect((await send("POST", "/", { agent: "nobody", goal: "x", outcome: "y", scope: { tools: ["a"] } })).status).toBe(404);
    const made = await send("POST", "/", {
      agent: "atlas", goal: "Sell two items", outcome: "both listed", scope: { tools: ["browser_*"] }, taskId: "t1",
      steps: [{ goal: "Vinted", outcome: "listed", scope: { tools: ["browser_*"], domains: ["vinted.it"] } }],
    });
    expect(made.status).toBe(200);
    const { data } = await made.json() as { data: { intent: Intent; children: Intent[] } };
    expect(data.intent).toMatchObject({ status: "active", agent: "atlas", thread: { kind: "task", id: "t1" } });
    expect(data.children).toHaveLength(1);
    const list = await (await send("GET", "/?agent=atlas&status=open")).json() as { data: { intents: Intent[] } };
    expect(list.data.intents.map((i) => i.goal)).toEqual(expect.arrayContaining(["Sell two items", "Vinted"]));
    const one = await (await send("GET", `/${data.intent.id}`)).json() as { data: { children: Intent[] } };
    expect(one.data.children[0].goal).toBe("Vinted");
    const progressed = await (await send("PATCH", `/${data.intent.id}`, { step: 1, of: 2, note: "lamp listed" })).json() as { data: { intent: Intent } };
    expect(progressed.data.intent.progress).toEqual({ step: 1, of: 2, note: "lamp listed" });
    const revoked = await (await send("POST", `/${data.intent.id}/revoke`)).json() as { data: { intent: Intent } };
    expect(revoked.data.intent.status).toBe("revoked");
    expect(service.intents.get(data.children[0].id)?.status).toBe("revoked");
    expect((await send("GET", "/int_missing")).status).toBe(404);
  });
});
