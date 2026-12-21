import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const push = vi.hoisted(() => ({
  state: { supported: true, permission: "default", subscribed: false, subscriptionCount: 0 } as Record<string, unknown>,
  enable: vi.fn(async () => ({ supported: true, permission: "granted", subscribed: true, subscriptionCount: 1 })),
  disable: vi.fn(),
  test: vi.fn(async () => undefined),
}));
vi.mock("@/lib/push-notifications", () => ({
  getPushSupportState: () => push.state,
  getCurrentPushState: async () => push.state,
  enablePushNotifications: push.enable,
  disablePushNotifications: push.disable,
  sendTestPush: push.test,
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

import { BrowserNotificationsBridge, BrowserNotificationsCard, BrowserNotificationsPrompt } from "../src/components/layout/browser-notifications";

let container: HTMLDivElement;
let root: Root;
const swListeners: Array<(e: MessageEvent) => void> = [];
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  localStorage.clear();
  push.state = { supported: true, permission: "default", subscribed: false, subscriptionCount: 0 };
  vi.clearAllMocks();
  swListeners.length = 0;
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { addEventListener: (_t: string, fn: (e: MessageEvent) => void) => swListeners.push(fn), removeEventListener: () => undefined },
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text);

test("the prompt offers to turn notifications on; Turn on subscribes; Not now hides it for good", async () => {
  await act(async () => root.render(<BrowserNotificationsPrompt />));
  expect(container.textContent).toMatch(/something waits for you/);
  await act(async () => { button("Turn on")!.click(); });
  expect(push.enable).toHaveBeenCalled();
  expect(container.textContent).toBe("");
  act(() => root.unmount());
  root = createRoot(container);
  push.state = { supported: true, permission: "default", subscribed: false, subscriptionCount: 0 };
  await act(async () => root.render(<BrowserNotificationsPrompt />));
  await act(async () => { (container.querySelector('[aria-label="Not now"]') as HTMLButtonElement).click(); });
  expect(container.textContent).toBe("");
  expect(localStorage.getItem("polpo-browser-notifications-dismissed")).toBe("1");
});

test("no prompt where notifications cannot work or are blocked", async () => {
  push.state = { supported: true, permission: "denied", subscribed: false, subscriptionCount: 0 };
  await act(async () => root.render(<BrowserNotificationsPrompt />));
  expect(container.textContent).toBe("");
});

test("the card: on → Send a test", async () => {
  push.state = { supported: true, permission: "granted", subscribed: true, subscriptionCount: 1 };
  await act(async () => root.render(<BrowserNotificationsCard />));
  expect(container.textContent).toMatch(/Browser notifications on/);
  await act(async () => { button("Send a test")!.click(); });
  expect(push.test).toHaveBeenCalled();
});

test("a clicked notification moves the dashboard to its page", async () => {
  function Where() {
    const loc = useLocation();
    return <span data-testid="where">{loc.pathname + loc.search}</span>;
  }
  const where = () => container.querySelector('[data-testid="where"]')?.textContent ?? "";
  await act(async () => root.render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <BrowserNotificationsBridge />
      <Routes><Route path="*" element={<Where />} /></Routes>
    </MemoryRouter>,
  ));
  expect(where()).toBe("/dashboard");
  await act(async () => { swListeners.forEach((fn) => fn({ data: { type: "polpo:navigate", path: "/approvals?request=r1" } } as MessageEvent)); });
  expect(where()).toBe("/approvals?request=r1");
  await act(async () => { swListeners.forEach((fn) => fn({ data: { type: "polpo:navigate", path: "https://evil.test/" } } as MessageEvent)); });
  expect(where()).toBe("/approvals?request=r1");
});
