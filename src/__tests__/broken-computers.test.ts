/**
 * Broken computers and continuations, the pure parts:
 * - computerBrokenMessage / computerBrokenOf (a failed run's output names its broken computer) and
 *   isUnrestorableSnapshotError (what Daytona v2 says about a snapshot that can never be restored);
 * - ComputerBrokenNotifier: computer:changed "broken" reaches the instance's channels once per
 *   computer (until recovered), unless the instance has its own rules on computer:changed;
 * - continuationSwitch / runEngineKey: a "continue" after the engine or computer changed starts a
 *   fresh session.
 */
import { describe, expect, it, vi } from "vitest";
import { computerBrokenMessage, computerBrokenOf, continuationSwitch, isUnrestorableSnapshotError, runEngineKey } from "@polpo-ai/core";
import { ComputerBrokenNotifier } from "../core/computer-broken-notify.js";

describe("broken computer messages", () => {
  it("a run's failure names the computer and the reason, which the orchestrator reads back", () => {
    const m = computerBrokenMessage("ms-nina-01", "the saved sandbox state failed its integrity check and cannot be restored.");
    expect(m).toMatch(/^Computer "ms-nina-01" is broken: the saved sandbox state failed its integrity check and cannot be restored\. Recover it by recreating/);
    expect(m).toMatch(/local disk and memory state are lost, its volumes are kept$/);
    expect(computerBrokenOf(`Harness failed: ${m}\nmore`)).toEqual({ id: "ms-nina-01", reason: "the saved sandbox state failed its integrity check and cannot be restored" });
    expect(computerBrokenOf("Computer \"x\" could not start")).toBeUndefined();
    expect(computerBrokenOf(undefined)).toBeUndefined();
  });

  it("which provider errors mean the snapshot can never be restored", () => {
    expect(isUnrestorableSnapshotError("sandbox sbx reached terminal state error: the saved sandbox state failed its integrity check and cannot be restored")).toBe(true);
    expect(isUnrestorableSnapshotError("snapshot data is corrupt")).toBe(true);
    expect(isUnrestorableSnapshotError("sandbox reached terminal state error: out of capacity")).toBe(false);
    expect(isUnrestorableSnapshotError("timeout")).toBe(false);
  });
});

describe("ComputerBrokenNotifier", () => {
  const router = (rules: Array<{ events: string[]; enabled?: boolean }> = []) => ({
    sent: [] as any[],
    getChannelIds: () => ["telegram", "slack", "email", "push"],
    getRules: () => rules,
    async sendDirect(o: any) { this.sent.push(o); },
  });

  it("notifies the first channels once per broken computer, with how to recover; again after a recovery", async () => {
    const r = router();
    const n = new ComputerBrokenNotifier({ router: () => r, pageUrl: (id) => `https://polpo.test/computers/${id}` });
    expect(await n.handle({ id: "ms-nina-01", action: "broken", status: "error", error: "integrity check failed" })).toBe(true);
    expect(r.sent.map((s) => s.channel)).toEqual(["telegram", "slack", "email"]);
    expect(r.sent[0]).toMatchObject({ severity: "critical", ruleName: "computer-broken", title: "Computer ms-nina-01 is broken: its tasks are paused" });
    expect(r.sent[0].body).toMatch(/integrity check failed[\s\S]*no retries are spent[\s\S]*https:\/\/polpo\.test\/computers\/ms-nina-01 → Recreate from image[\s\S]*volumes are kept/);
    // the same break announced again (a second run, the server's own manager): no second message
    expect(await n.handle({ id: "ms-nina-01", action: "broken", status: "error" })).toBe(false);
    expect(r.sent).toHaveLength(3);
    // other actions are not notified
    expect(await n.handle({ id: "ms-nina-01", action: "status", status: "error" })).toBe(false);
    // recovered, then broken again: notified again
    await n.handle({ id: "ms-nina-01", action: "recovered", status: "running" });
    expect(await n.handle({ id: "ms-nina-01", action: "broken", status: "error" })).toBe(true);
    expect(r.sent).toHaveLength(6);
  });

  it("the instance's own rules on computer:changed dispatch it themselves; no router: nothing", async () => {
    const r = router([{ events: ["computer:*"] }]);
    expect(await new ComputerBrokenNotifier({ router: () => r }).handle({ id: "x", action: "broken", status: "error" })).toBe(false);
    expect(r.sent).toEqual([]);
    expect(await new ComputerBrokenNotifier({ router: () => undefined }).handle({ id: "x", action: "broken", status: "error" })).toBe(false);
    const failing = { ...router(), sendDirect: vi.fn().mockRejectedValue(new Error("down")) };
    const log = vi.fn();
    expect(await new ComputerBrokenNotifier({ router: () => failing, log }).handle({ id: "y", action: "broken", status: "error" })).toBe(false);
    expect(log).toHaveBeenCalledWith("warn", expect.stringMatching(/notifying on "telegram" failed: down/));
  });
});

describe("continuation across an engine or computer change", () => {
  it("the engine key of a run", () => {
    expect(runEngineKey({})).toBe("polpo");
    expect(runEngineKey({ harness: "codex" })).toBe("harness:codex");
    expect(runEngineKey({ cli: "claude" })).toBe("cli:claude");
  });

  it("a continuation resumes only on the same engine and computer; an older checkpoint (no record) is not compared", () => {
    const cur = { engine: "harness:codex", computerId: "ms-nina-02" };
    expect(continuationSwitch({ engine: "harness:codex", computerId: "ms-nina-02" }, cur)).toBeUndefined();
    // the case seen live: engineOverride.profile opencode removed (the agent's codex), and another computer
    expect(continuationSwitch({ engine: "harness:opencode", computerId: "ms-nina-01" }, cur)).toBe("the previous run was on harness:opencode, this one on harness:codex");
    expect(continuationSwitch({ engine: "harness:codex", computerId: "ms-nina-01" }, cur)).toBe("the previous run was on computer ms-nina-01, this one on ms-nina-02");
    expect(continuationSwitch({ engine: "polpo" }, { engine: "polpo", computerId: "host" })).toBeUndefined();
    expect(continuationSwitch({}, cur)).toBeUndefined();
    expect(continuationSwitch(undefined, cur)).toBeUndefined();
  });
});
