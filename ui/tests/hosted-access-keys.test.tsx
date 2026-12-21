import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }) }));

import { HostedAccessKeys } from "../src/components/connectors/hosted-access-keys";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text);
const base = { id: "etsy", name: "Etsy", visibility: "public", publicUrl: "https://x.test/mcp/servers/etsy", rateLimits: { perIpPerMinute: 30, globalPerMinute: 300 } };

function render(server: Record<string, unknown>, over: Partial<Parameters<typeof HostedAccessKeys>[0]> = {}) {
  const props = {
    server: server as never, busy: false,
    act: vi.fn(async (_l: string, fn: () => Promise<unknown>) => { await fn(); }),
    createKey: vi.fn(async (name: string) => ({ key: "pmk_secretvalue123", accessKey: { id: "k1", name, prefix: "pmk_secret", createdAt: "2026-12-21T10:00:00Z" }, requireKey: true })),
    revokeKey: vi.fn(async () => undefined),
    updateSettings: vi.fn(async () => undefined),
    ...over,
  };
  act(() => root.render(<HostedAccessKeys {...props} />));
  return props;
}

test("no keys: the URL is open; a new key is shown once with the URL form; Done hides it", async () => {
  const p = render({ ...base, requireKey: false, publicWrites: "off", accessKeys: [] });
  expect(container.textContent).toMatch(/Anyone with the URL can call the read tools/);
  const input = container.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "Claude Desktop");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { button("New key")!.click(); });
  expect(p.createKey).toHaveBeenCalledWith("Claude Desktop");
  expect(container.textContent).toMatch(/copy it now, it will not be shown again/);
  expect(container.textContent).toContain("pmk_secretvalue123");
  expect(container.textContent).toContain("https://x.test/mcp/servers/etsy?key=pmk_secretvalue123");
  await act(async () => { button("Done")!.click(); });
  expect(container.textContent).not.toContain("pmk_secretvalue123");
});

test("keys listed by name and prefix, revoke asks first; public writes need a key and a confirmation", async () => {
  const p = render({ ...base, requireKey: true, publicWrites: "off", accessKeys: [{ id: "k1", name: "ChatGPT", prefix: "pmk_ab12cd", createdAt: "2026-12-20T10:00:00Z" }] });
  expect(container.textContent).toContain("ChatGPT");
  expect(container.textContent).toContain("pmk_ab12cd…");
  expect(container.textContent).toMatch(/never used/);
  await act(async () => { button("Revoke")!.click(); });
  expect(document.body.textContent).toMatch(/Revoke the key for ChatGPT\?/);
  expect(p.revokeKey).not.toHaveBeenCalled();
  const confirm = [...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button, [role=dialog] button")].find((b) => b.textContent?.trim() === "Revoke")!;
  await act(async () => { confirm.click(); });
  expect(p.revokeKey).toHaveBeenCalledWith("k1");
  const writes = container.querySelector<HTMLButtonElement>('[aria-label="Public writes with approval"]')!;
  expect(writes.disabled).toBe(false);
  await act(async () => { writes.click(); });
  expect(p.updateSettings).not.toHaveBeenCalled();
  const allow = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Allow with approval")!;
  await act(async () => { allow.click(); });
  expect(p.updateSettings).toHaveBeenCalledWith({ publicWrites: "approval" });
});

test("without keys required, public writes cannot be turned on", () => {
  render({ ...base, requireKey: false, publicWrites: "off", accessKeys: [] });
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Public writes with approval"]')!.disabled).toBe(true);
});
