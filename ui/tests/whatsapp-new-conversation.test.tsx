/**
 * The WhatsApp inbox's «New conversation»: a typed number is validated and normalised; a number
 * already in the inbox opens its conversation; a new one gets the composer's template mode with the
 * consent check, the opt-in recorded before the send, and the conversation opens after it. A deep
 * link to a number that is not in the inbox opens the new conversation with it.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { WaBusinessContact, WaBusinessTemplate } from "@polpo-ai/react";

const live = vi.hoisted(() => ({
  contacts: [] as unknown[],
  conversation: undefined as unknown,
  templates: [] as unknown[],
  setOptIn: (() => {}) as (...a: unknown[]) => unknown,
  sendTemplate: (() => {}) as (...a: unknown[]) => unknown,
  refetch: (() => {}) as (...a: unknown[]) => unknown,
  conversationFor: [] as string[],
}));
vi.mock("@polpo-ai/react", () => ({
  useEvents: () => ({ events: [] }),
  useWaMedia: () => ({ isLoading: false, error: null }),
  useWaThreadControl: () => ({ threadControl: vi.fn() }),
  useWaContacts: () => ({ contacts: live.contacts, isLoading: false, error: null, refetch: live.refetch, setOptIn: live.setOptIn, setBlocked: vi.fn(), erase: vi.fn() }),
  useWaConversation: (_c: string, waId: string) => {
    live.conversationFor.push(waId);
    return { conversation: live.conversation, isLoading: false, error: null, refetch: vi.fn(async () => {}), send: vi.fn(), sendTemplate: live.sendTemplate, sendDirect: vi.fn(), react: vi.fn(), markRead: vi.fn() };
  },
  useWaTemplates: () => ({ templates: live.templates, isLoading: false, error: null, sync: vi.fn(), create: vi.fn(), edit: vi.fn(), remove: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { toast } from "sonner";
import { WaInbox } from "../src/components/whatsapp/inbox";

const contact = (o: Partial<WaBusinessContact>): WaBusinessContact => ({
  channel: "shop", waId: "393331112222", optIn: null, optOut: null, createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z", ...o,
});
const fresh = (waId: string) => ({ contact: contact({ waId, createdAt: "2026-12-18T10:00:00Z" }), window: { open: false }, optedOut: false, messages: [] });
const promo: WaBusinessTemplate = { id: "t1", name: "promo_natale", language: "it", status: "APPROVED", category: "MARKETING", components: [{ type: "BODY", text: "Buone feste: -20%" }] };

let root: Root;
let container: HTMLDivElement;
let onSelect: ReturnType<typeof vi.fn>;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  live.contacts = [contact({ waId: "393331112222", name: "Anna" })];
  live.conversation = undefined;
  live.templates = [promo];
  live.conversationFor = [];
  live.setOptIn = vi.fn(async () => {});
  live.sendTemplate = vi.fn(async () => ({ status: "sent", ids: ["wamid.1"] }));
  live.refetch = vi.fn(async () => {});
  onSelect = vi.fn();
  vi.mocked(toast.info).mockClear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function click(el: HTMLElement | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => { el!.click(); });
  await act(async () => {});
}
async function type(el: Element | null | undefined, value: string) {
  expect(el).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit() {
  await act(async () => { q("wa-new-number")!.closest("form")!.requestSubmit(); });
  await act(async () => {});
}
async function pick(trigger: Element | null, option: RegExp) {
  expect(trigger).toBeTruthy();
  await act(async () => { (trigger as HTMLElement).focus(); trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  const opt = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => option.test(o.textContent ?? ""));
  expect(opt, String(option)).toBeTruthy();
  await act(async () => { opt!.focus(); opt!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await act(async () => {});
}
const render = (selected: string | null = null) => act(async () => root.render(<WaInbox channel="shop" answeredBy="support" directSend={false} selected={selected} onSelect={onSelect} />));

describe("new conversation", () => {
  test("validates the number, then a marketing template needs consent: opt-in recorded, sent, the conversation opens", async () => {
    await render();
    await click(q("wa-inbox-new"));
    expect(q("wa-new-conversation")).toBeTruthy();
    await type(q("wa-new-number"), "333 1234567");
    await submit();
    expect(q("wa-new-number-error")?.textContent).toContain("Start with + and the country code");
    expect(q("wa-new-compose")).toBeNull();

    live.conversation = fresh("393331234567");
    await type(q("wa-new-number"), "+39 333 123 4567");
    expect(q("wa-new-number-hint")?.textContent).toContain("393331234567");
    await submit();
    expect(live.conversationFor).toContain("393331234567");
    expect(q("wa-new-compose")?.textContent).toContain("only an approved template");
    // the composer's own template mode, outside the window
    expect(q("wabiz-composer")).toBeTruthy();
    await pick(q("wabiz-tpl-select"), /promo_natale/);
    expect(q("wabiz-composer-send")).toHaveProperty("disabled", true);
    await click(q("wabiz-tpl-consent-check"));
    await click(q("wabiz-composer-send"));
    expect(live.setOptIn).toHaveBeenCalledWith("393331234567", true, "operator (new conversation)");
    expect(vi.mocked(live.setOptIn).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(live.sendTemplate).mock.invocationCallOrder[0]!);
    expect(live.sendTemplate).toHaveBeenCalledWith({ template: "promo_natale", language: "it", components: {} });
    expect(live.refetch).toHaveBeenCalled();
    expect(onSelect).toHaveBeenLastCalledWith("393331234567");
  });

  test("a number already in the inbox opens its conversation", async () => {
    await render();
    await click(q("wa-inbox-new"));
    await type(q("wa-new-number"), "+39 333 111 2222");
    await submit();
    expect(onSelect).toHaveBeenLastCalledWith("393331112222");
    expect(toast.info).toHaveBeenCalledWith(expect.stringContaining("already in the inbox"));
    expect(live.sendTemplate).not.toHaveBeenCalled();
  });

  test("a number the server knows (opted out, beyond the list) opens its conversation instead of a send", async () => {
    live.conversation = { ...fresh("393330001111"), contact: contact({ waId: "393330001111", optOut: { at: "2026-12-01T00:00:00Z", keyword: "STOP" } }), optedOut: true };
    await render();
    await click(q("wa-inbox-new"));
    await type(q("wa-new-number"), "+39 333 000 1111");
    await submit();
    expect(toast.info).toHaveBeenCalledWith(expect.stringContaining("opted out"));
    expect(q("wa-new-compose")).toBeNull();
    expect(onSelect).toHaveBeenLastCalledWith("393330001111");
  });

  test("a deep link to a number that is not in the inbox opens the new conversation with it", async () => {
    live.conversation = fresh("14155550100");
    await render("14155550100");
    expect(q("wa-new-conversation")).toBeTruthy();
    expect((q("wa-new-number") as HTMLInputElement).value).toBe("+14155550100");
    expect(q("wa-new-compose")).toBeTruthy();
  });
});
