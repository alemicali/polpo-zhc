import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { TaskRunContext } from "@polpo-ai/react";
import { TaskExternalBanner } from "../src/components/tasks/task-external-claim";
import { RunContextCard } from "../src/components/shared/run-context";
import { externalRunTotals, isExternalEngine } from "../src/lib/external-work";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const externalRun = (over: Partial<TaskRunContext> = {}): TaskRunContext => ({
  runId: "ext-1", startedAt: ago(600_000), endedAt: ago(0), status: "completed", agent: "outside", engine: "external", model: "claude-opus-4-5",
  computer: { id: "external", kind: "external" }, egress: { mode: "direct" }, worker: "claude-code@laptop", durationMs: 600_000, exitCode: 0,
  cost: { harnessUsd: 0, tokens: 2800, cachedTokens: 10_000, costSource: "external", equivalentUsd: 0.9, tokenDetail: { input: 2000, output: 800, cacheRead: 10_000, cacheWrite: 0 } },
  note: "Max plan",
  ...over,
});

test("a pending task of an external agent waits for an external worker", () => {
  act(() => root.render(<TaskExternalBanner task={{ status: "pending", dependsOn: [] }} agentEngine="external" />));
  const banner = host.querySelector("[data-testid=task-external-banner]")!;
  expect(banner.textContent).toContain("Waiting for an external worker");
  // the look's info token, never a fixed colour
  expect(banner.className).toContain("border-info/40");
  // an agent Polpo runs: nothing
  act(() => root.render(<TaskExternalBanner task={{ status: "pending", dependsOn: [] }} agentEngine={undefined} />));
  expect(host.querySelector("[data-testid=task-external-banner]")).toBeNull();
});

test("a claimed task shows the worker, the claim's age and the last heartbeat", () => {
  act(() => root.render(
    <TaskExternalBanner agentEngine="external" task={{
      status: "in_progress", dependsOn: [],
      externalClaim: { claimId: "ext-1", worker: "claude-code@laptop", claimedAt: ago(300_000), heartbeatAt: ago(60_000), ageMs: 300_000, note: "drawing" },
    }} />,
  ));
  const text = host.querySelector("[data-testid=task-external-claimed]")!.textContent!;
  expect(text).toContain("Claimed by claude-code@laptop 5 minutes ago");
  expect(text).toContain("last heartbeat 1 minute ago");
  expect(host.textContent).toContain("drawing");
});

test("the Run card shows an external run's worker, tokens, actual cost and pay-as-you-go equivalent", () => {
  act(() => root.render(<MemoryRouter><RunContextCard runs={[externalRun()]} /></MemoryRouter>));
  expect(host.querySelector("[data-testid=run-worker]")!.textContent).toBe("claude-code@laptop");
  expect(host.querySelector("[data-testid=run-actual-cost]")!.textContent).toBe("$0");
  expect(host.querySelector("[data-testid=run-equivalent-cost]")!.textContent).toContain("$0.90 pay-as-you-go equivalent");
  expect(host.querySelector("[data-testid=run-tokens]")!.textContent).toContain("cached");
  expect(host.querySelector("[data-testid=run-engine]")!.textContent).toContain("External worker");
  expect(host.querySelector("[data-testid=task-cost-equivalent]")!.textContent).toContain("$0.90");
});

test("an agent's external runs add up: actual and equivalent", () => {
  expect(isExternalEngine("external")).toBe(true);
  expect(isExternalEngine({ harness: "codex" })).toBe(false);
  const totals = externalRunTotals([
    { runs: [externalRun(), externalRun({ runId: "ext-2", cost: { harnessUsd: 0.2, tokens: 100 } }), externalRun({ runId: "ext-3", status: "released", cost: undefined })] },
    { runs: [{ ...externalRun({ runId: "p1" }), engine: "polpo" }] },
  ]);
  expect(totals).toMatchObject({ runs: 2, tokens: 2900, actualUsd: 0.2, equivalentUsd: 1.1 });
});
