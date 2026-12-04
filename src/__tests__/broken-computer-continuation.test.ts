/**
 * A continuation run (a "continue" direction or a resume) that fails because its computer is broken
 * never applied its direction: the direction is queued again, but the run is still the task's result,
 * so it reaches assessment (which pauses the task on the computer) instead of being "superseded" by
 * its own continuation, which started it again on the same broken computer in a loop.
 */
import { describe, expect, test } from "vitest";
import { TaskRunner, computerBrokenMessage } from "@polpo-ai/core";
import { TypedEmitter } from "../core/events.js";

function setup(stderr: string, exitCode = 1) {
  const task: any = { id: "t1", status: "in_progress", outcomes: [] };
  const directions: any[] = [{ id: "d1", taskId: "t1", runId: "run-2", mode: "continue", status: "delivered", message: "go on", createdAt: "now" }];
  const runs: any[] = [{
    id: "run-2", taskId: "t1", agentName: "dev", status: "failed", pid: 1, startedAt: new Date().toISOString(),
    activity: { filesCreated: [], filesEdited: [], toolCalls: 0, totalTokens: 0, lastUpdate: "now" },
    result: { exitCode, stdout: "", stderr, duration: 50 },
  }];
  const deleted: string[] = [];
  const ctx = {
    emitter: new TypedEmitter(),
    runStore: { getTerminalRuns: async () => runs.splice(0), deleteRun: async (id: string) => { deleted.push(id); } },
    registry: {
      getTask: async () => task,
      updateTask: async (_id: string, u: any) => { Object.assign(task, u); return task; },
      unsafeSetStatus: async (_id: string, status: string) => { task.status = status; },
    },
    taskControlStore: {
      listDirections: async () => directions,
      requeueDirection: async (id: string) => { const d = directions.find((x) => x.id === id); d.status = "queued"; delete d.runId; },
      failDirection: async () => undefined,
    },
  } as never;
  return { runner: new TaskRunner(ctx), task, directions, deleted };
}

describe("a continuation run on a broken computer", () => {
  test("its failure is handed to assessment (which pauses the task); the continuation stays queued for after the recovery", async () => {
    const { runner, directions, deleted } = setup(computerBrokenMessage("fy-qads-01", "the saved sandbox state failed its integrity check and cannot be restored"));
    const results: Array<{ taskId: string; exitCode: number }> = [];
    await runner.collectResults((taskId, r) => { results.push({ taskId, exitCode: r.exitCode }); });
    expect(results).toEqual([{ taskId: "t1", exitCode: 1 }]);
    expect(directions[0].status).toBe("queued");
    expect(deleted).toEqual(["run-2"]);
  });

  test("any other failure of an interrupted continuation is still superseded by it (no result)", async () => {
    const { runner, directions } = setup("Runner stopped");
    const results: string[] = [];
    await runner.collectResults((taskId) => { results.push(taskId); });
    expect(results).toEqual([]);
    expect(directions[0].status).toBe("queued");
  });
});
