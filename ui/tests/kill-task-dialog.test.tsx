/**
 * Kill asks first: the dialog lists the waiting tasks that depend on the task (down the chain),
 * which are cancelled with it unless "Also cancel the tasks that depend on it" is unticked
 * (cascade: false, they stay pending); the toast after the kill names what went with it.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { KillTaskDialog, type KillChoice } from "../src/components/tasks/kill-task-dialog";
import { killResultMessage } from "../src/lib/kill-result";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

const tasks = [
  { id: "a", title: "Write copy", status: "in_progress" },
  { id: "b", title: "Review copy", status: "pending", dependsOn: ["a"] },
  { id: "c", title: "Publish", status: "pending", dependsOn: ["b"] },
  { id: "d", title: "Done already", status: "done", dependsOn: ["a"] },
  { id: "e", title: "Unrelated", status: "pending" },
];
const $ = (sel: string) => document.querySelector<HTMLElement>(sel);
const click = (el: Element | null) => act(async () => { (el as HTMLElement).click(); });

test("lists the dependents down the chain; confirming with the box ticked cancels them (cascade true)", async () => {
  const onConfirm = vi.fn<(c: KillChoice) => void>();
  await act(async () => root.render(<KillTaskDialog target={tasks[0]!} tasks={tasks} onCancel={() => {}} onConfirm={onConfirm} />));
  expect($('[role="dialog"]')!.textContent).toMatch(/Kill "Write copy"\?.*cancelled, not failed/);
  const list = $('[data-testid="kill-dependents"]')!.textContent!;
  expect(list).toMatch(/Review copy.*cancelled.*Publish.*cancelled/);
  expect(list).not.toMatch(/Done already|Unrelated/);
  expect($('[data-testid="kill-confirm"]')!.textContent).toBe("Kill 3 tasks");
  await click($('[data-testid="kill-confirm"]'));
  expect(onConfirm).toHaveBeenCalledWith({ cascade: true });
});

test("unticked: only this task, the dependents stay pending (cascade false), with the reason", async () => {
  const onConfirm = vi.fn<(c: KillChoice) => void>();
  await act(async () => root.render(<KillTaskDialog target={tasks[0]!} tasks={tasks} onCancel={() => {}} onConfirm={onConfirm} />));
  await click($('[data-testid="kill-cascade"]'));
  expect($('[data-testid="kill-dependents"]')!.textContent).toMatch(/Review copy.*stays pending.*Publish.*stays pending/);
  expect($('[role="dialog"]')!.textContent).toMatch(/They stay pending: they run once this task is retried and done/);
  const reason = $('textarea[aria-label="Reason"]') as HTMLTextAreaElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(reason, "replacing it");
    reason.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect($('[data-testid="kill-confirm"]')!.textContent).toBe("Kill");
  await click($('[data-testid="kill-confirm"]'));
  expect(onConfirm).toHaveBeenCalledWith({ cascade: false, reason: "replacing it" });
});

test("no dependents: no list, a plain Kill", async () => {
  await act(async () => root.render(<KillTaskDialog target={tasks[4]!} tasks={tasks} onCancel={() => {}} onConfirm={() => {}} />));
  expect($('[data-testid="kill-dependents"]')).toBeNull();
  expect($('[data-testid="kill-confirm"]')!.textContent).toBe("Kill");
});

test("the toast names what went with it, or stayed pending", () => {
  expect(killResultMessage({ cascaded: [{ title: "Review copy" }, { title: "Publish" }], waiting: [] })).toBe('Task stopped (cancelled, not failed), with 2 that depended on it: "Review copy", "Publish"');
  expect(killResultMessage({ cascaded: [], waiting: [{ title: "Review copy" }] })).toBe('Task stopped (cancelled, not failed). Its dependents stay pending: "Review copy"');
  expect(killResultMessage({ cascaded: [], waiting: [] })).toBe("Task stopped: cancelled, not failed");
});
