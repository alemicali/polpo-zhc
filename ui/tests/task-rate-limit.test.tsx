import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { TaskRateLimitBanner } from "../src/components/tasks/task-rate-limit";
import { rateLimitWaiting } from "../src/lib/task-rate-limit";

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

const rateLimit = (inMs: number) => ({
  retries: 2, retryAt: new Date(Date.now() + inMs).toISOString(), provider: "Cloudflare Workers AI", at: new Date().toISOString(),
  message: "Too Many Requests: rate limiting: inference request per min rate reached",
});

test("a pending task waiting out a rate limit shows who, when it runs again and that no retry is counted", () => {
  act(() => root.render(<TaskRateLimitBanner task={{ status: "pending", rateLimit: rateLimit(120_000) }} />));
  const banner = host.querySelector("[data-testid=task-rate-limit-banner]")!;
  expect(banner.textContent).toContain("Rate limited by Cloudflare Workers AI: retry at");
  expect(banner.textContent).toContain("in 2 minutes");
  expect(banner.textContent).toContain("without counting a retry (2/8");
  expect(banner.textContent).toContain("inference request per min rate reached");
  // the look's warning token, never a fixed colour
  expect(banner.className).toContain("border-warning/40");
});

test("nothing once due, or for a task that is not pending", () => {
  expect(rateLimitWaiting({ status: "pending", rateLimit: rateLimit(-1000) })).toBe(false);
  expect(rateLimitWaiting({ status: "in_progress", rateLimit: rateLimit(60_000) })).toBe(false);
  act(() => root.render(<TaskRateLimitBanner task={{ status: "pending", rateLimit: rateLimit(-1000) }} />));
  expect(host.querySelector("[data-testid=task-rate-limit-banner]")).toBeNull();
  act(() => root.render(<TaskRateLimitBanner task={{ status: "pending" }} />));
  expect(host.querySelector("[data-testid=task-rate-limit-banner]")).toBeNull();
});
