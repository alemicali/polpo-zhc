import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptyThreadState, foldThreadEvents, parseNewThreadEvents, renderThreadHeader, threadUpdateToEvents,
  type ThreadEvent, type ThreadRef,
} from "@polpo-ai/core/thread-state";
import { FileThreadStateStore } from "../stores/file-thread-state-store.js";
import { ThreadStateService } from "../core/thread-state-service.js";
import { handleThreadWire } from "../core/thread-bridge.js";

const ref: ThreadRef = { kind: "session", id: "s1" };
let seq = 0;
const at = (n: number) => new Date(Date.UTC(2026, 11, 17, 10, n)).toISOString();
const ev = (type: string, payload: Record<string, unknown>, n = seq): ThreadEvent =>
  ({ id: `e${++seq}`, thread: ref, seq, ts: at(n), source: "model", type, payload });

describe("thread state fold", () => {
  it("tracks goal, topic switches with spans, facts", () => {
    seq = 0;
    const s = foldThreadEvents([
      ev("goal.set", { text: "Vendere la bici" }),
      ev("topic.open", { title: "Vinted", goal: "annuncio online" }),
      ev("fact.set", { key: "prezzo minimo", value: "40 €" }),
      ev("topic.open", { title: "WhatsApp" }),
      ev("topic.switch", { id: "vinted" }),
    ]);
    expect(s.goal?.text).toBe("Vendere la bici");
    expect(s.currentTopicId).toBe("vinted");
    const vinted = s.topics.find((t) => t.id === "vinted")!;
    const wa = s.topics.find((t) => t.id === "whatsapp")!;
    expect(vinted.status).toBe("active");
    expect(vinted.goal).toBe("annuncio online");
    expect(vinted.spans).toHaveLength(2);
    expect(vinted.spans[0].to).toBeDefined();
    expect(wa.status).toBe("paused");
    expect(s.facts).toEqual([expect.objectContaining({ key: "prezzo minimo", value: "40 €" })]);
    expect(s.seq).toBe(5);
  });

  it("renders a header only when there is something to say", () => {
    expect(renderThreadHeader(emptyThreadState())).toBe("");
    seq = 0;
    const h = renderThreadHeader(foldThreadEvents([ev("goal.set", { text: "Vendere la bici" }), ev("topic.open", { title: "Vinted" })]));
    expect(h).toContain("Vendere la bici");
    expect(h).toContain("Vinted");
    expect(h.length).toBeLessThanOrEqual(2500);
  });

  it("thread_update switches back to a known topic instead of opening a duplicate", () => {
    seq = 0;
    const s = foldThreadEvents([ev("topic.open", { title: "Vinted" }), ev("topic.open", { title: "WhatsApp" })]);
    const events = threadUpdateToEvents({ topic: "vinted", facts: { taglia: "M" }, unset_facts: ["x"] }, s, "m1");
    expect(events.map((e) => e.type)).toEqual(["topic.switch", "fact.set", "fact.unset"]);
    expect(events[0].payload).toMatchObject({ id: "vinted", messageId: "m1" });
    expect(threadUpdateToEvents({ topic: "Etsy" }, s)[0]).toMatchObject({ type: "topic.open", payload: { title: "Etsy" } });
  });

  it("goal null clears it; unknown event types are dropped from input", () => {
    seq = 0;
    const s = foldThreadEvents([ev("goal.set", { text: "x" }), ev("goal.set", { text: null })]);
    expect(s.goal).toBeUndefined();
    expect(parseNewThreadEvents([{ type: "nope" }, { type: "fact.set", payload: { key: "a", value: "b" } }], "person")).toHaveLength(1);
  });
});

describe("thread state stores", () => {
  it("file store appends, copies up to a time, removes; service folds incrementally and emits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "thread-"));
    try {
      const emitted: unknown[] = [];
      const svc = new ThreadStateService(new FileThreadStateStore(dir), (_e, d) => emitted.push(d));
      await svc.append(ref, [{ source: "model", type: "topic.open", payload: { title: "Vinted" } }]);
      const { state } = await svc.append(ref, [{ source: "person", type: "fact.set", payload: { key: "k", value: "v" } }]);
      expect(state.seq).toBe(2);
      expect((await svc.get(ref)).facts).toHaveLength(1);
      expect(emitted).toHaveLength(2);
      const to: ThreadRef = { kind: "session", id: "s2" };
      expect(await svc.copy(ref, to)).toBe(2);
      expect((await svc.get(to)).topics[0].title).toBe("Vinted");
      await svc.remove(ref);
      expect((await svc.get(ref)).seq).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the task bridge works on the run's own task only while it runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "thread-"));
    try {
      const service = new ThreadStateService(new FileThreadStateStore(dir), () => {});
      const run = async (id: string) => (id === "r1" ? { agentName: "atlas", taskId: "t1", status: "running" as const } : undefined);
      const up = await handleThreadWire({ type: "thread", runId: "r1", op: "update", update: { goal: "Ship it" } }, { service, run: run as any });
      expect(up).toMatchObject({ ok: true });
      expect((await service.get({ kind: "task", id: "t1" })).goal?.text).toBe("Ship it");
      expect(await handleThreadWire({ type: "thread", runId: "nope", op: "get" }, { service, run: run as any })).toMatchObject({ ok: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("per-topic compaction", () => {
  it("the summary prompt asks for one section per topic; the sections are read back", async () => {
    const { buildSummaryPrompt, parseTopicSummaries } = await import("@polpo-ai/core");
    const { prompt } = buildSummaryPrompt({ messages: [{ role: "user", content: "hi" }] as any, topics: [{ id: "menu", title: "Menu", current: true }, { id: "prices", title: "Prices" }] });
    expect(prompt).toContain("## Topics");
    expect(prompt).toContain("- Menu [menu] (current)");
    expect(buildSummaryPrompt({ messages: [{ role: "user", content: "hi" }] as any }).prompt).not.toContain("## Topics");
    const summary = "## Goal\nX\n\n## Topics\n### Menu [menu]\n- Done: dishes\n- Next: photos\n### Prices (current) [prices]\nUp 10%\n\n## Next Steps\n1. go";
    expect(parseTopicSummaries(summary)).toEqual([
      { id: "menu", title: "Menu", text: "- Done: dishes\n- Next: photos" },
      { id: "prices", title: "Prices", text: "Up 10%" },
    ]);
    expect(parseTopicSummaries("## Goal\nX")).toEqual([]);
  });

  it("each section is saved on its topic, and the header shows where the current topic stands", async () => {
    const { threadTopicCompaction } = await import("@polpo-ai/server");
    const dir = mkdtempSync(join(tmpdir(), "polpo-topics-"));
    try {
      const svc = new ThreadStateService(new FileThreadStateStore(dir), () => {});
      const ref: ThreadRef = { kind: "session", id: "s1" };
      await svc.append(ref, [
        { source: "model", type: "topic.open", payload: { title: "Menu" } },
        { source: "model", type: "topic.open", payload: { title: "Prices" } },
      ]);
      const hooks = threadTopicCompaction(svc, ref);
      const topics = await hooks.topics!();
      expect(topics.map((t) => t.title)).toEqual(["Menu", "Prices"]);
      expect(topics.find((t) => t.title === "Prices")?.current).toBe(true);
      const menuId = topics.find((t) => t.title === "Menu")!.id;
      await hooks.onTopicSummaries!([{ id: menuId, title: "Menu", text: "Dishes done; photos next" }, { title: "prices", text: "Up 10%" }, { title: "Unknown", text: "x" }]);
      const st = await svc.get(ref);
      expect(st.topics.find((t) => t.id === menuId)?.summary).toBe("Dishes done; photos next");
      expect(renderThreadHeader(st)).toContain("Where it stands: Up 10%");
      // back on Menu: its summary comes back in the header
      await svc.append(ref, [{ source: "model", type: "topic.switch", payload: { id: menuId } }]);
      expect(renderThreadHeader(await svc.get(ref))).toContain("Where it stands: Dishes done; photos next");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("post-turn review", () => {
  it("parses only the fields it may set; empty or broken answers change nothing", async () => {
    const { parseThreadReview } = await import("@polpo-ai/core/thread-state");
    expect(parseThreadReview('Sure: {"topic":"Prices","topic_summary":"Up 10%","facts":{"price":"12 €","bad":3},"close_topic":true}'))
      .toEqual({ topic: "Prices", topic_summary: "Up 10%", facts: { price: "12 €" } });
    expect(parseThreadReview("{}")).toBeUndefined();
    expect(parseThreadReview("no json")).toBeUndefined();
    expect(parseThreadReview("{broken")).toBeUndefined();
  });

  it("a missed topic switch and summary are recorded as review events; a goal already set stays", async () => {
    const { reviewThreadTurn } = await import("@polpo-ai/server");
    const dir = mkdtempSync(join(tmpdir(), "polpo-review-"));
    try {
      const svc = new ThreadStateService(new FileThreadStateStore(dir), () => {});
      const ref: ThreadRef = { kind: "session", id: "s1" };
      await svc.append(ref, [{ source: "model", type: "goal.set", payload: { text: "Open the shop" } }, { source: "model", type: "topic.open", payload: { title: "Menu" } }]);
      let seen = "";
      const completeLLM = async (_m: unknown, ctx: { messages: Array<{ content: Array<{ text: string }> }> }) => {
        seen = ctx.messages[0].content[0].text;
        return { content: [{ type: "text", text: '{"topic":"Prices","topic_summary":"Coffee up to 1.30","facts":{"coffee":"1.30 €"},"goal":"Something else"}' }] };
      };
      const events = await reviewThreadTurn({ threadState: svc, thread: ref, userText: "Now prices: coffee goes to 1.30", assistantText: "Done, coffee is 1.30 €.", completeLLM, model: { id: "cheap" } });
      expect(seen).toContain("- Menu [menu] (current)");
      expect(events.every((e) => e.source === "review")).toBe(true);
      const st = await svc.get(ref);
      expect(st.goal?.text).toBe("Open the shop");
      expect(st.topics.find((t) => t.id === st.currentTopicId)?.title).toBe("Prices");
      expect(st.topics.find((t) => t.id === st.currentTopicId)?.summary).toBe("Coffee up to 1.30");
      expect(st.facts).toEqual(expect.arrayContaining([expect.objectContaining({ key: "coffee", value: "1.30 €" })]));
      // a failing model changes nothing
      expect(await reviewThreadTurn({ threadState: svc, thread: ref, userText: "x", assistantText: "y", completeLLM: async () => { throw new Error("down"); }, model: {} })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
