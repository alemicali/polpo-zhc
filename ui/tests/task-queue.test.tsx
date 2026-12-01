import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { TaskQueueReason } from "@polpo-ai/react";
import { TaskQueueBanner } from "../src/components/tasks/task-queue";
import { taskQueueOf, taskQueueText } from "../src/lib/task-queue";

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

const since = "2026-12-01T10:00:00.000Z";
const computer: TaskQueueReason = { reason: "computer", agent: "nina", computer: "ms-nina-01", running: 2, max: 2, since, message: "Queued: computer ms-nina-01 is full (2/2)" };
const agent: TaskQueueReason = { reason: "agent", agent: "nina", running: 8, max: 8, since, message: "Queued: agent nina is at its limit (8/8 running)" };

test("says which cap holds it: the computer's or the agent's", () => {
  expect(taskQueueText(computer)).toBe("in coda: ms-nina-01 al massimo (2/2)");
  expect(taskQueueText(agent)).toBe("in coda: agente nina al massimo (8/8)");
  expect(taskQueueText({ ...computer, computers: [{ id: "ms-nina-01", running: 2, max: 2 }, { id: "ms-nina-02", running: 2, max: 2 }] }))
    .toBe("in coda: tutti i computer di nina al massimo (ms-nina-01 2/2, ms-nina-02 2/2)");
  expect(taskQueueText({ ...agent, reason: "instance", running: 10, max: 10 })).toBe("in coda: istanza al massimo (10/10)");
  // only a pending task waits
  expect(taskQueueOf({ status: "in_progress", queue: computer })).toBeUndefined();
});

test("the task page's banner names the full computer and links to it", () => {
  act(() => root.render(<MemoryRouter><TaskQueueBanner task={{ status: "pending", queue: computer }} /></MemoryRouter>));
  const banner = host.querySelector("[data-testid=task-queue-banner]")!;
  expect(banner.getAttribute("data-reason")).toBe("computer");
  expect(banner.textContent).toContain("in coda: ms-nina-01 al massimo (2/2)");
  expect(banner.querySelector("a")!.getAttribute("href")).toBe("/computers/ms-nina-01?tab=settings");
  // the look's info token, never a fixed colour
  expect(banner.className).toContain("border-info/40");
});

test("no banner for a task that does not wait for a slot", () => {
  act(() => root.render(<MemoryRouter><TaskQueueBanner task={{ status: "pending" }} /></MemoryRouter>));
  expect(host.querySelector("[data-testid=task-queue-banner]")).toBeNull();
});

test("an external agent's task waits for an outside worker: its own text, no slot banner (the external banner says it)", () => {
  const external: TaskQueueReason = { reason: "external", agent: "outside", running: 0, max: 0, since, message: "Waiting for an external worker to claim it (agent outside runs outside Polpo)" };
  expect(taskQueueText(external)).toBe("in attesa di un lavoratore esterno");
  act(() => root.render(<MemoryRouter><TaskQueueBanner task={{ status: "pending", queue: external }} /></MemoryRouter>));
  expect(host.querySelector("[data-testid=task-queue-banner]")).toBeNull();
});
