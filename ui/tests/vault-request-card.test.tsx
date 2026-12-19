/**
 * The secure credential form an agent asks for in a chat: the person fills the Credentials
 * form, the entry is saved through the vault API, and the agent hears only its name and a
 * masked summary.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const state = vi.hoisted(() => ({
  saved: [] as Array<Record<string, unknown>>,
  client: {} as Record<string, unknown>,
}));

vi.mock("@polpo-ai/react", () => {
  state.client = {
    saveVaultEntry: async (body: Record<string, unknown>) => { state.saved.push(body); return { ok: true }; },
    listVaultEntries: async () => [],
  };
  return {
    usePolpo: () => ({ client: state.client }),
    useAgents: () => ({ agents: [] }),
    useEvents: () => ({ events: [] }),
    useCardSpending: () => ({ payments: [], isLoading: false, error: null, refetch: () => {} }),
    useApprovalContext: () => ({ context: null, isLoading: false, error: null, refetch: () => {} }),
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../src/components/agents/agent-detail-context", () => ({ useAgentDetail: () => ({}) }));

import { VaultRequestCard } from "../src/components/chat/vault-request-card";
import { CredentialDialog } from "../src/components/agents/agent-credentials-tab";
import { vaultRequestFromArgs, vaultRequestReply } from "../src/lib/vault-request";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div"); document.body.append(container);
  root = createRoot(container);
  state.saved = [];
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove();
  document.body.innerHTML = "";
});
const render = (node: React.ReactNode) => act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>));
const type = async (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) as HTMLButtonElement;

describe("the request", () => {
  test("from the tool's arguments: unknown types fall back to custom, empty fields are dropped", () => {
    expect(vaultRequestFromArgs({ type: "card", service: " virtual-card ", reason: "To pay the hotel" }, "atlas"))
      .toEqual({ agent: "atlas", type: "card", service: "virtual-card", reason: "To pay the hotel" });
    expect(vaultRequestFromArgs({ type: "password", service: "x", fields: ["user", " ", 3, "pin"] }, "atlas"))
      .toEqual({ agent: "atlas", type: "custom", service: "x", fields: ["user", "pin"] });
  });

  test("the agent hears the entry's name and the masked summary, never a value", () => {
    const req = vaultRequestFromArgs({ type: "card", service: "virtual-card" }, "atlas");
    const saved = vaultRequestReply(req, { action: "saved", service: "virtual-card", type: "card", label: "Hotel", summary: "Visa •••• 4242" });
    expect(saved).toContain(`"virtual-card" (Hotel), type card, Visa •••• 4242`);
    expect(saved).toContain("not in this conversation");
    expect(vaultRequestReply(req, { action: "cancel" })).toContain("did not add");
  });
});

describe("the card in the chat", () => {
  test("Not now tells the agent the form was closed", async () => {
    const onRespond = vi.fn(async () => {});
    await render(<VaultRequestCard request={{ agent: "atlas", service: "amazon", type: "login", reason: "To order the toner" }} onRespond={onRespond} />);
    expect(container.textContent).toContain("atlas asks for a login");
    expect(container.textContent).toContain("To order the toner");
    await act(async () => button("Not now").click());
    expect(onRespond).toHaveBeenCalledWith({ action: "cancel" });
  });

  test("answered: no buttons", async () => {
    await render(<VaultRequestCard request={{ agent: "atlas", service: "amazon", type: "login" }} onRespond={vi.fn()} disabled />);
    expect(button("Fill in")).toBeUndefined();
  });
});

describe("the form", () => {
  test("a card is saved through the vault API; the agent gets brand and last 4 digits only", async () => {
    const onSavedEntry = vi.fn();
    await render(
      <CredentialDialog open onOpenChange={() => {}} agent="atlas" initial={{ type: "card", service: "virtual-card" }} isEdit={false}
        addresses={[]} onSaved={() => {}} onSavedEntry={onSavedEntry} />,
    );
    const inputs = [...document.querySelectorAll("input")] as HTMLInputElement[];
    const byPlaceholder = (re: RegExp) => inputs.find((i) => re.test(i.placeholder ?? "") || re.test(i.getAttribute("aria-label") ?? "") || re.test(i.name ?? "") || re.test(i.autocomplete ?? ""))!;
    await type(byPlaceholder(/cc-name|name on|cardholder/i), "Ada Lovelace");
    await type(byPlaceholder(/cc-number|1234|number/i), "4242 4242 4242 4242");
    await type(byPlaceholder(/cc-exp|MM/i), "12/30");
    await type(byPlaceholder(/cc-csc|cvv|cvc/i), "123");
    await act(async () => button("Add credential").click());
    expect(state.saved).toHaveLength(1);
    expect(state.saved[0]).toMatchObject({ agent: "atlas", service: "virtual-card", type: "card" });
    expect(onSavedEntry).toHaveBeenCalledWith({ service: "virtual-card", type: "card", summary: "Visa •••• 4242" });
    expect(JSON.stringify(onSavedEntry.mock.calls)).not.toContain("4242 4242");
  });

  test("custom: the fields the agent named are asked for; the summary lists names, not values", async () => {
    const onSavedEntry = vi.fn();
    await render(
      <CredentialDialog open onOpenChange={() => {}} agent="atlas" initial={{ type: "custom", service: "portal" }} isEdit={false}
        addresses={[]} onSaved={() => {}} customFieldNames={["username", "pin"]} onSavedEntry={onSavedEntry} />,
    );
    const inputs = [...document.querySelectorAll("input")] as HTMLInputElement[];
    const keys = inputs.filter((i) => i.value === "username" || i.value === "pin");
    expect(keys.map((i) => i.value)).toEqual(["username", "pin"]);
    const values = inputs.filter((i) => i.value === "" && inputs.indexOf(i) > inputs.indexOf(keys[0]!));
    await type(values[0]!, "ada");
    await type(values[1]!, "9876");
    await act(async () => button("Add credential").click());
    expect(state.saved[0]).toMatchObject({ credentials: { username: "ada", pin: "9876" } });
    expect(onSavedEntry).toHaveBeenCalledWith({ service: "portal", type: "custom", summary: "fields: username, pin" });
  });
});
