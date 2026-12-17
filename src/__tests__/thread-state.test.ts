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
