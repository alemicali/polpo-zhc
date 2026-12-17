import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { WorkingIndicator } from "../src/components/chat/working-indicator";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { vi.useFakeTimers(); container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); });

test("one quiet line: the verb, then the seconds once it takes a while", async () => {
  await act(async () => root.render(<WorkingIndicator />));
  const el = container.querySelector("[data-testid=working-indicator]")!;
  expect(el.textContent).toContain("Working…");
  expect(el.textContent).not.toMatch(/\ds/);
  await act(async () => { vi.advanceTimersByTime(5000); });
  expect(el.textContent).toMatch(/5s$/);
  expect(el.querySelector(".text-shimmer")!.textContent).toBe("Working…");
});
