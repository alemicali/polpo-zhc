import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ApprovalRequest } from "@polpo-ai/react";

const state = vi.hoisted(() => ({ payments: [] as unknown[] }));

vi.mock("@polpo-ai/react", () => {
  const client = { approveRequest: async () => ({}), rejectRequest: async () => ({}) };
  return {
    usePolpo: () => ({ client }),
    useAgents: () => ({ agents: [] }),
    useEvents: () => ({ events: [] }),
    useApprovalContext: () => ({ context: null, isLoading: false, error: null, refetch: () => {} }),
    useCardSpending: () => ({ payments: state.payments, isLoading: false, error: null, refetch: () => {} }),
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../src/components/ai-elements/message", () => ({
  MessageResponse: ({ children }: { children: string }) => <div data-md>{children}</div>,
}));

import { ApprovalCard } from "../src/components/approvals/approval-card";
import { CardForm, CardSpendingLog, CardSummary } from "../src/components/agents/vault-card-forms";
import { buildCardCredentials, defaultCardForm, validateCardForm } from "../src/lib/vault-card-form";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div"); document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove();
  state.payments = [];
});
const render = (node: React.ReactNode) => act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>));

const stored = {
  brand: "visa" as const, last4: "4242", expiry: "12/30", cardholder: "MARIO ROSSI", approval: "threshold" as const,
  autoApproveBelow: { amount: 20, currency: "EUR" }, billingAddress: "billing",
};

describe("card form logic", () => {
  test("a new card: Luhn, expiry, CVV length by brand, threshold amount", () => {
    const c = { ...defaultCardForm(), cardholder: "Mario", number: "4242 4242 4242 4241", expiry: "13/30", cvv: "12", approval: "threshold" as const };
    const e = validateCardForm(c, { isEdit: false });
    expect(e.number).toMatch(/not valid/);
    expect(e.expiry).toBe("Use MM/YY");
    expect(e.cvv).toBe("3 or 4 digits");
    expect(e.autoApproveBelow).toBeDefined();
    const amex = { ...defaultCardForm(), cardholder: "Mario", number: "378282246310005", expiry: "12/30", cvv: "123" };
    expect(validateCardForm(amex, { isEdit: false }).cvv).toMatch(/American Express uses 4 digits/);
    const ok = { ...defaultCardForm(), cardholder: "Mario", number: "4242 4242 4242 4242", expiry: "12/30", cvv: "123" };
    expect(validateCardForm(ok, { isEdit: false })).toEqual({});
    expect(buildCardCredentials(ok)).toEqual({ cardholder: "Mario", expiry: "12/30", approval: "always", number: "4242424242424242", cvv: "123" });
  });

  test("editing a card: no number or CVV needed, only changed fields are sent", () => {
    const initial = defaultCardForm(stored);
    expect(initial.number).toBe("");
    expect(initial.cvv).toBe("");
    expect(validateCardForm(initial, { isEdit: true, stored })).toEqual({});
    expect(buildCardCredentials(initial, initial)).toEqual({});
    expect(buildCardCredentials({ ...initial, billingAddress: "" }, initial)).toEqual({ billingAddress: "" });
    expect(buildCardCredentials({ ...initial, approval: "always" }, initial)).toEqual({ approval: "always" });
    expect(buildCardCredentials({ ...initial, autoApproveBelow: "30" }, initial)).toEqual({ approval: "threshold", autoApproveBelow: "30", autoApproveCurrency: "EUR" });
    const replaced = { ...initial, replaceSecrets: true, number: "5555 5555 5555 4444", cvv: "321" };
    expect(validateCardForm(replaced, { isEdit: true, stored })).toEqual({});
    expect(buildCardCredentials(replaced, initial)).toEqual({ number: "5555555555554444", cvv: "321" });
  });
});

describe("card UI", () => {
  test("the editor recommends a virtual card and never prefills the number or CVV when editing", async () => {
    await render(<CardForm value={defaultCardForm(stored)} errors={{}} onChange={() => {}} isEdit stored={stored} addresses={[]} />);
    expect(container.querySelector("[data-testid=virtual-card-advice]")?.textContent).toMatch(/virtual card/);
    expect(container.textContent).toContain("Visa •••• 4242");
    expect(container.querySelector("input[aria-label='Card number']")).toBeNull();
    expect(container.querySelector("input[aria-label='CVV']")).toBeNull();
  });

  test("live brand and check-digit feedback on a new card", async () => {
    await render(<CardForm value={{ ...defaultCardForm(), number: "4242424242424242" }} errors={{}} onChange={() => {}} isEdit={false} addresses={[]} />);
    const fb = container.querySelector("[data-testid=card-number-feedback]")!.textContent!;
    expect(fb).toContain("Visa");
    expect(fb).toContain("looks valid");
    expect(container.querySelector<HTMLInputElement>("input[aria-label='CVV']")!.type).toBe("password");
  });

  test("masked row: brand, last4, expired badge, approval rule", async () => {
    await render(<CardSummary card={{ ...stored, expired: true }} />);
    expect(container.textContent).toContain("Visa •••• 4242");
    expect(container.textContent).toContain("expired");
    expect(container.textContent).toMatch(/Automatic below 20.00 EUR/);
  });

  test("spending log: site, amount, outcome, approval and task links", async () => {
    state.payments = [{
      id: "p1", at: "2026-12-02T10:00:00.000Z", agent: "ada", owner: "ada", service: "card", card: { brand: "visa", last4: "4242" },
      origin: "https://shop.example", title: "Checkout", amount: 12.5, currency: "EUR", outcome: "filled", approvedBy: "auto", approvalId: "A1", taskId: "T1",
    }];
    await render(<CardSpendingLog query={{ agent: "ada" }} />);
    const row = container.querySelector("[data-testid=card-spend-row]")!;
    expect(row.textContent).toContain("shop.example");
    expect(row.textContent).toContain("Filled");
    expect(row.textContent).toContain("Auto");
    expect(row.querySelector("a[href='/approvals?request=A1']")).not.toBeNull();
    expect(row.querySelector("a[href='/tasks/T1']")).not.toBeNull();
  });
});

describe("card payment approvals", () => {
  test("a card_payment request shows agent, masked card, merchant, amount, reason and task", async () => {
    const request: ApprovalRequest = {
      id: "R9", gateId: "vault-card-payment", gateName: "Card payment", status: "pending", requestedAt: new Date().toISOString(),
      payload: {
        kind: "card_payment", agent: "ada", owner: "ada", service: "card", card: { brand: "visa", last4: "4242", label: "Virtual" },
        origin: "https://shop.example", title: "Checkout", amount: 49, currency: "EUR", reason: "Domain renewal", taskId: "T7",
      },
    } as ApprovalRequest;
    await render(<ApprovalCard request={request} />);
    const block = container.querySelector("[data-testid=approval-card-payment]")!;
    expect(block.textContent).toContain("shop.example");
    expect(block.textContent).toContain("Visa •••• 4242");
    expect(block.textContent).toContain("ada");
    expect(block.textContent).toContain("Domain renewal");
    expect(block.querySelector("[data-testid=approval-card-payment-amount]")!.textContent).toMatch(/49/);
    expect(block.querySelector("a[href='/tasks/T7']")).not.toBeNull();
  });
});
