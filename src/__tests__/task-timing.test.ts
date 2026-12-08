import { describe, expect, test } from "vitest";
import { computeTaskTiming, describeTaskTiming, formatTimingMs, runWorkMs } from "@polpo-ai/core/task-timing";

const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const T0 = Date.parse("2026-12-08T00:00:00Z");

describe("task timing", () => {
  test("a paused and resumed task: work is its runs, total includes the pause", () => {
    const t = computeTaskTiming({
      status: "done",
      createdAt: iso(T0),
      updatedAt: iso(T0 + 19 * H),
      runs: [
        { startedAt: iso(T0 + 0.1 * H), endedAt: iso(T0 + 0.5 * H), durationMs: 0.4 * H, status: "paused" },
        // resumed 18 hours later, continued in the same session
        { startedAt: iso(T0 + 18.5 * H), endedAt: iso(T0 + 19 * H), status: "completed" },
      ],
    });
    expect(t.workMs).toBe(3_240_000);
    expect(t.totalMs).toBe(19 * H);
    expect(t.waitMs).toBe(65_160_000);
    expect(t).toMatchObject({ runs: 2, finished: true });
    expect(t.partial).toBeUndefined();
    expect(describeTaskTiming(t)).toBe("work 54m · total 19h 00m (waits and pauses 18h 06m)");
  });

  test("an unfinished task counts up to now, a running run included", () => {
    const now = T0 + 2 * H;
    const t = computeTaskTiming({ status: "in_progress", createdAt: iso(T0), updatedAt: iso(T0 + H), runs: [{ startedAt: iso(T0 + H), status: "running" }] }, now);
    expect(t).toMatchObject({ workMs: H, totalMs: 2 * H, waitMs: H, finished: false });
    expect(describeTaskTiming(t)).toBe("work 1h 00m · so far 2h 00m (waits and pauses 1h 00m)");
  });

  test("no runs, a run without times, dropped runs", () => {
    expect(computeTaskTiming({ status: "pending", createdAt: iso(T0) }, T0 + 60_000)).toMatchObject({ workMs: 0, totalMs: 60_000, runs: 0 });
    expect(runWorkMs({ status: "killed", startedAt: iso(T0) })).toBe(0);
    const many = Array.from({ length: 20 }, () => ({ durationMs: 1000 }));
    expect(computeTaskTiming({ status: "done", createdAt: iso(T0), updatedAt: iso(T0 + 10_000), runs: many })).toMatchObject({ workMs: 20_000, totalMs: 20_000, waitMs: 0, partial: true });
  });

  test("formats", () => {
    expect(formatTimingMs(45_000)).toBe("45s");
    expect(formatTimingMs(12 * 60_000)).toBe("12m");
    expect(formatTimingMs(65 * 60_000)).toBe("1h 05m");
    expect(formatTimingMs(51 * H)).toBe("2d 3h");
  });
});
