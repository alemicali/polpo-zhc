// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  applyEvents, computerOfRun, emptyWorld, formatTokens, pace, seedFromProcesses, toolCategory, toolSentence,
} from "../src/components/agents/world/world-model";
import { computerFamily } from "../src/components/agents/world/map-scene";
import { columnOf, emptyPlaces, formatBytes, placesRadius } from "../src/components/agents/world/places";
import { execId, parseExec } from "../src/components/agents/world/world-describe";
import { describeScale, formatRatio, hasLogo, placeAmong, SCALE_REFS, scaleRadius } from "../src/components/agents/world/company-scale";

const ev = (id: string, event: string, data: unknown, at = "2026-12-11T10:00:00Z") => ({ id, event, data, timestamp: at });

describe("agents world model", () => {
  it("files tool calls by where they happen", () => {
    expect(toolCategory("bash")).toBe("pc");
    expect(toolCategory("browser_navigate")).toBe("web");
    expect(toolCategory("mcp__sitoinchat__publish_site")).toBe("site");
    expect(toolCategory("data_sql")).toBe("data");
    expect(toolCategory("vault_get")).toBe("vault");
    expect(toolCategory("register_outcome")).toBe("out");
    expect(toolCategory("message_agent")).toBe("team");
    expect(toolCategory("request_computer_takeover")).toBe("you");
    expect(toolCategory("skill")).toBe("skill");
    expect(toolCategory(undefined)).toBe("pc");
    expect(toolSentence("edit", "/a/b/page.html")).toBe("edits page.html");
    expect(toolSentence("browser_navigate")).toBe("opens a page");
  });

  it("follows a run from spawn to finish, once per event id", () => {
    const w = emptyWorld();
    const events = [
      ev("1", "agent:spawned", { taskId: "t1", agentName: "nina", taskTitle: "Logo", computerId: "fy-nina-03" }),
      ev("2", "agent:activity", { taskId: "t1", agentName: "nina", tool: "bash" }),
      ev("3", "agent:activity", { taskId: "t1", agentName: "nina", tool: "bash" }),
      ev("4", "agent:activity", { taskId: "t1", agentName: "nina", tool: "browser_navigate" }),
      ev("5", "agent:message", { from: "nina", to: "kimi", kind: "question", message: "ok?", status: "working" }),
      ev("6", "agent:activity", { taskId: "t1", agentName: "nina", tool: "register_outcome", summary: "logo.png" }),
    ];
    expect(applyEvents(w, events)).toBe(true);
    expect(applyEvents(w, events)).toBe(false);
    const run = w.runs.get("t1")!;
    expect(run.computerId).toBe("fy-nina-03");
    expect(run.rows[0].cat).toBe("out");
    expect(run.rows.find((r) => r.tool === "bash")?.count).toBe(2);
    expect(w.talks).toBe(1);
    expect(w.deliveries).toBe(1);
    expect(w.cues.map((c) => c.kind)).toEqual(["spawn", "step", "step", "step", "talk", "deliver"]);

    applyEvents(w, [ev("7", "agent:finished", { taskId: "t1", agentName: "nina", exitCode: 1, duration: 10 })]);
    expect(w.runs.size).toBe(0);
    expect(w.recent[0].outcome).toBe("failed");
    expect(w.streak).toBe(0);
    expect(w.cues.at(-1)).toMatchObject({ kind: "finish", outcome: "failed" });
  });

  it("marks a run asking the person until its next step", () => {
    const w = emptyWorld();
    applyEvents(w, [
      ev("1", "agent:spawned", { taskId: "t1", agentName: "dev" }),
      ev("2", "task:question", { taskId: "t1", question: "Which logo?" }),
    ]);
    expect(w.runs.get("t1")!.asking).toBe(true);
    expect(w.asks).toBe(1);
    applyEvents(w, [ev("3", "agent:activity", { taskId: "t1", agentName: "dev", tool: "bash" })]);
    expect(w.runs.get("t1")!.asking).toBe(false);
  });

  it("seeds runs already going and closes the ones that ended unseen", () => {
    const w = emptyWorld();
    seedFromProcesses(w, [{ agentName: "kimi", taskId: "t9", startedAt: "2026-12-11T09:00:00Z", alive: true, activity: { lastTool: "edit", totalTokens: 1200 } }], Date.now());
    expect(w.runs.get("t9")?.tokens).toBe(1200);
    seedFromProcesses(w, [], Date.now());
    expect(w.runs.size).toBe(0);
    expect(w.recent[0].taskId).toBe("t9");
  });

  it("measures pace and efficacy", () => {
    const w = emptyWorld();
    const now = Date.parse("2026-12-11T10:00:30Z");
    expect(pace(w, 0, 10, now)).toMatchObject({ level: "calm", efficacy: 1 });
    w.results.push("ok", "failed", "ok", "ok");
    for (let i = 0; i < 40; i++) w.calls.push(now - 1000);
    const p = pace(w, 8, 10, now);
    expect(p.efficacy).toBe(0.75);
    expect(p.callsPerMinute).toBe(40);
    expect(p.level).toBe("turbo");
  });

  it("places runs on computers", () => {
    const comps = [{ id: "a", concurrency: { agents: [{ name: "nina", running: 1 }] } }, { id: "b" }];
    expect(computerOfRun({ agent: "nina", computerId: "b" }, comps)).toBe("b");
    expect(computerOfRun({ agent: "nina" }, comps)).toBe("a");
    expect(computerOfRun({ agent: "kimi" }, comps, "host")).toBe("host");
    expect(computerFamily("fy-nina-03")).toBe("fy-nina");
    expect(computerFamily("host")).toBe("host");
    expect(formatTokens(23_452_988)).toBe("23.5M");
    expect(formatTokens(4200)).toBe("4k");
  });

  it("builds the map's places from the instance's own things", () => {
    expect(columnOf("in_progress")).toBe("running");
    expect(columnOf("awaiting_approval")).toBe("queue");
    expect(columnOf("cancelled")).toBe("failed");
    expect(columnOf("something-new")).toBe("queue");
    expect(formatBytes(undefined)).toBe("—");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(3 * 1024 ** 3)).toBe("3.0 GB");
    // more places need a wider disc
    const few = placesRadius(emptyPlaces());
    const many = placesRadius({
      ...emptyPlaces(),
      missions: Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, name: "m", status: "active", tasks: [] })),
      data: Array.from({ length: 6 }, (_, i) => ({ id: `d${i}`, name: "d", kind: "sqlite" })),
      connectors: Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, name: "c", enabled: true })),
    });
    expect(many).toBeGreaterThan(few);
    expect(parseExec(execId("task-1", "run#2"))).toEqual({ taskId: "task-1", runId: "run#2" });
    expect(parseExec(execId("task-1", "r2"))).toEqual({ taskId: "task-1", runId: "r2" });
  });

  it("compares the instance with real companies (one agent = one person)", () => {
    // area ∝ people: 4× the people, 2× the radius
    expect(scaleRadius(30, 10, 40)).toBeCloseTo(60);
    expect(scaleRadius(30, 10, 10)).toBeCloseTo(30);
    expect(placeAmong(10_010).below?.id).toBe("airbnb");
    expect(placeAmong(10_010).above?.id).toBe("stripe");
    expect(describeScale(10_010)).toBe("about as big as Stripe");
    expect(describeScale(18_500)).toBe("between Netflix and SpaceX");
    // well-known mid-size companies between the size classes and the giants
    expect(describeScale(1_400)).toBe("between Notion and Figma");
    // every real company has its official mark bundled
    expect(SCALE_REFS.filter((r) => !r.tier && !hasLogo(r.id)).map((r) => r.id)).toEqual([]);
    expect(formatRatio(16_000, 10)).toBe("×1,600");
    expect(formatRatio(5, 10)).toBe("÷2");
    expect(formatRatio(42, 10)).toBe("×4.2");
    expect(describeScale(42_500)).toBe("about as big as Nvidia");
    expect(describeScale(5)).toBe("smaller than a micro company");
    expect(describeScale(3_000_000)).toBe("bigger than Walmart");
  });
});
