/**
 * Payment cards and addresses in the vault: validation (Luhn, brand, expiry, CVV), masked views,
 * the approval rule, the card masker (PAN with spaces / dashes, CVV next to its label) in run output,
 * the resolved vault (number and CVV out of vault_get, env_from_vault, browser_fill), the agent
 * tools' text, and the REST routes (never a number or CVV after save, spending log).
 */
import { describe, it, expect } from "vitest";
import {
  luhnValid, cardBrand, parseCardExpiry, formatCardExpiry, cardExpired, validateCardCredentials, validateAddressCredentials,
  maskedCardView, cardSpendingSettings, cardApprovalDecision, createCardMasker, parseAmount, normalizeCurrency, isProtectedVaultKey,
  vaultEntryPublicExtras, withVaultEntryExtras, formatAddressLine, addressView,
  type CardSpendRecord, type VaultEntry,
} from "@polpo-ai/core";
import { vaultRoutes } from "@polpo-ai/server";
import { resolveAgentVault } from "../vault/resolver.js";
import { createRunSecrets, resolveEnvFromVault } from "../vault/env-from-vault.js";
import { createVaultToolsCore } from "../tools/vault-tools.js";

const VISA = "4242424242424242";
const AMEX = "378282246310005";
const NOW = new Date("2026-12-02T10:00:00Z");

const card = (over: Record<string, string> = {}): VaultEntry => ({
  type: "card", label: "Agent card",
  credentials: { cardholder: "Mario Rossi", number: VISA, expiry: "12/28", cvv: "737", brand: "visa", approval: "always", ...over },
});
const address = (over: Record<string, string> = {}): VaultEntry => ({
  type: "address", label: "Billing",
  credentials: {
    fullName: "Mario Rossi", company: "Acme Srl", line1: "Via Roma 1", postalCode: "20100", city: "Milano", province: "MI", country: "IT",
    phone: "+39 02 1234567", email: "billing@acme.it", vatNumber: "IT01234567890", taxCode: "RSSMRA80A01F205X", pec: "acme@pec.it", sdiCode: "M5UXCR1", ...over,
  },
});

describe("card number", () => {
  it("checks the Luhn digit, with or without separators", () => {
    expect(luhnValid(VISA)).toBe(true);
    expect(luhnValid("4242 4242 4242 4242")).toBe(true);
    expect(luhnValid("4242-4242-4242-4242")).toBe(true);
    expect(luhnValid("4242424242424241")).toBe(false);
    expect(luhnValid("1234")).toBe(false);
    expect(luhnValid("abcd efgh ijkl mnop")).toBe(false);
  });

  it("derives the brand from the leading digits", () => {
    expect(cardBrand(VISA)).toBe("visa");
    expect(cardBrand("5555555555554444")).toBe("mastercard");
    expect(cardBrand("2223003122003222")).toBe("mastercard");
    expect(cardBrand(AMEX)).toBe("amex");
    expect(cardBrand("6011111111111117")).toBe("discover");
    expect(cardBrand("3530111333300000")).toBe("jcb");
    expect(cardBrand("30569309025904")).toBe("diners");
    expect(cardBrand("6200000000000005")).toBe("unionpay");
    expect(cardBrand("6759649826438453")).toBe("maestro");
    expect(cardBrand("9999999999999995")).toBe("unknown");
  });
});

describe("expiry", () => {
  it("reads MM/YY, MM/YYYY, MMYY and MM / YY", () => {
    expect(parseCardExpiry("12/28")).toEqual({ month: 12, year: 2028 });
    expect(parseCardExpiry("03/2029")).toEqual({ month: 3, year: 2029 });
    expect(parseCardExpiry("1228")).toEqual({ month: 12, year: 2028 });
    expect(parseCardExpiry("12 / 28")).toEqual({ month: 12, year: 2028 });
    expect(parseCardExpiry("13/28")).toBeUndefined();
    expect(parseCardExpiry("12/2")).toBeUndefined();
    expect(parseCardExpiry("tomorrow")).toBeUndefined();
  });

  it("formats and knows when a card expired (valid through its month)", () => {
    expect(formatCardExpiry({ month: 3, year: 2029 })).toBe("03/29");
    expect(formatCardExpiry({ month: 3, year: 2029 }, "MM/YYYY")).toBe("03/2029");
    expect(formatCardExpiry({ month: 3, year: 2029 }, "MMYY")).toBe("0329");
    expect(cardExpired({ month: 12, year: 2026 }, NOW)).toBe(false);
    expect(cardExpired({ month: 11, year: 2026 }, NOW)).toBe(true);
    expect(cardExpired({ month: 1, year: 2027 }, NOW)).toBe(false);
  });
});

describe("validateCardCredentials", () => {
  it("normalizes a good card (digits only, MM/YY, brand) with approval always by default", () => {
    const r = validateCardCredentials({ cardholder: " Mario Rossi ", number: "4242 4242 4242 4242", expiry: "12/2028", cvv: "737" }, { now: NOW });
    expect(r.problems).toEqual([]);
    expect(r.credentials).toMatchObject({ cardholder: "Mario Rossi", number: VISA, expiry: "12/28", cvv: "737", brand: "visa", approval: "always" });
  });

  it("refuses a bad number, an expired card, a wrong CVV length and a missing cardholder, without echoing secrets", () => {
    const r = validateCardCredentials({ number: "4242424242424241", expiry: "10/26", cvv: "12" }, { now: NOW });
    expect(r.problems.join(" | ")).toMatch(/check digit/);
    expect(r.problems.join(" | ")).toMatch(/expired/);
    expect(r.problems.join(" | ")).toMatch(/CVV/);
    expect(r.problems.join(" | ")).toMatch(/cardholder/);
    expect(r.problems.join(" ")).not.toContain("4242424242424241");
    const amex = validateCardCredentials({ cardholder: "A", number: AMEX, expiry: "01/30", cvv: "123" }, { now: NOW });
    expect(amex.problems).toContain("a American Express CVV has 4 digits");
  });

  it("keeps the stored number and CVV when patching settings, and checks the threshold", () => {
    const existing = card().credentials;
    const ok = validateCardCredentials({ approval: "threshold", autoApproveBelow: "25,50", autoApproveCurrency: "eur" }, { existing, now: NOW });
    expect(ok.problems).toEqual([]);
    expect(ok.credentials).toMatchObject({ number: VISA, cvv: "737", approval: "threshold", autoApproveBelow: "25.5", autoApproveCurrency: "EUR" });
    const bad = validateCardCredentials({ approval: "threshold" }, { existing, now: NOW });
    expect(bad.problems.join(" ")).toMatch(/autoApproveBelow/);
    const back = validateCardCredentials({ approval: "always" }, { existing: ok.credentials, now: NOW });
    expect(back.credentials.autoApproveBelow).toBeUndefined();
  });
});

describe("validateAddressCredentials", () => {
  it("normalizes country, province, fiscal codes and checks emails", () => {
    const r = validateAddressCredentials({ fullName: "Mario Rossi", line1: "Via Roma 1", city: "Milano", country: "it", province: "mi", vatNumber: "it 0123 4567890", taxCode: "rssmra80a01f205x", pec: "acme@pec.it" });
    expect(r.problems).toEqual([]);
    expect(r.credentials).toMatchObject({ country: "IT", province: "MI", vatNumber: "IT01234567890", taxCode: "RSSMRA80A01F205X" });
    const bad = validateAddressCredentials({ line1: "x", country: "Italy", email: "nope", pec: "no" });
    expect(bad.problems.join(" | ")).toMatch(/full name or a company/);
    expect(bad.problems.join(" | ")).toMatch(/city/);
    expect(bad.problems.join(" | ")).toMatch(/two-letter/);
    expect(bad.problems.join(" | ")).toMatch(/email/);
    expect(bad.problems.join(" | ")).toMatch(/PEC/);
  });
});

describe("masked views", () => {
  it("a card shows brand, last4, expiry, cardholder, label and rule, never the number or CVV", () => {
    const view = maskedCardView(card().credentials, "Agent card", NOW);
    expect(view).toEqual({ label: "Agent card", brand: "visa", last4: "4242", expiry: "12/28", cardholder: "Mario Rossi", approval: "always" });
    const json = JSON.stringify(vaultEntryPublicExtras(card(), NOW));
    expect(json).not.toContain(VISA);
    expect(json).not.toContain("737");
    expect(maskedCardView(card({ expiry: "10/26" }).credentials, undefined, NOW).expired).toBe(true);
  });

  it("an address shows its fields and a one-line form", () => {
    const a = addressView(address().credentials, "Billing");
    expect(a.vatNumber).toBe("IT01234567890");
    expect(formatAddressLine(a)).toBe("Mario Rossi · Acme Srl, Via Roma 1, 20100 Milano (MI), IT");
  });

  it("withVaultEntryExtras reads shared entries from their owner", async () => {
    const store = { get: async (agent: string, service: string) => (agent === "owner" && service === "c" ? card() : undefined) };
    const [e] = await withVaultEntryExtras(store, "ada", [{ service: "c", type: "card", sharedFrom: "owner", keys: ["number"] }], NOW);
    expect(e!.card?.last4).toBe("4242");
  });
});

describe("approval rule", () => {
  const threshold = cardSpendingSettings({ approval: "threshold", autoApproveBelow: "50", autoApproveCurrency: "EUR" });

  it("always asks by default and with an incomplete threshold", () => {
    expect(cardSpendingSettings({})).toEqual({ approval: "always" });
    expect(cardSpendingSettings({ approval: "threshold", autoApproveBelow: "50" })).toEqual({ approval: "always" });
    expect(cardApprovalDecision({ approval: "always" }, { amount: 1, currency: "EUR" }).decision).toBe("ask");
  });

  it("threshold: automatic strictly below the limit in its currency, otherwise asks", () => {
    expect(cardApprovalDecision(threshold, { amount: 49.99, currency: "eur" }).decision).toBe("auto");
    expect(cardApprovalDecision(threshold, { amount: 50, currency: "EUR" }).decision).toBe("ask");
    expect(cardApprovalDecision(threshold, { amount: 10, currency: "USD" })).toMatchObject({ decision: "ask", reason: expect.stringMatching(/USD.*EUR/) });
    expect(cardApprovalDecision(threshold, { currency: "EUR" })).toMatchObject({ decision: "ask", reason: "no amount was given" });
    expect(cardApprovalDecision(threshold, { amount: 10 })).toMatchObject({ decision: "ask", reason: "no currency was given" });
  });

  it("reads amounts and currencies as people write them", () => {
    expect(parseAmount("1.234,56")).toBe(1234.56);
    expect(parseAmount("12.5")).toBe(12.5);
    expect(parseAmount("€ 9,90")).toBe(9.9);
    expect(parseAmount(-1)).toBeUndefined();
    expect(normalizeCurrency("€")).toBe("EUR");
    expect(normalizeCurrency("eur")).toBe("EUR");
    expect(normalizeCurrency("euro")).toBeUndefined();
  });
});

describe("card masker", () => {
  const mask = createCardMasker([{ number: VISA, cvv: "737" }]);

  it("masks the number written any way, keeping the last four", () => {
    for (const written of [VISA, "4242 4242 4242 4242", "4242-4242-4242-4242", "4242.4242.4242.4242", "4242 - 4242 - 4242 - 4242"]) {
      const out = mask(`paid with ${written} today`);
      expect(out).toBe("paid with **** **** **** 4242 today");
    }
    // not inside a longer number
    expect(mask("id 142424242424242421")).toBe("id 142424242424242421");
  });

  it("masks the CVV next to its label, not every 737", () => {
    expect(mask("cvv: 737")).toBe("cvv: ***");
    expect(mask('{"cvc":"737"}')).toBe('{"cvc":"***"}');
    expect(mask("Codice di sicurezza 737")).toBe("Codice di sicurezza ***");
    expect(mask("security code=737")).toBe("security code=***");
    expect(mask("flight 737 to Rome")).toBe("flight 737 to Rome");
  });

  it("the run's secrets mask cards in text and deep values", () => {
    const run = createRunSecrets();
    run.addCard({ number: VISA, cvv: "737" });
    expect(run.mask("card 4242 4242 4242 4242, CVV 737")).toBe("card **** **** **** 4242, CVV ***");
    expect(run.maskDeep({ out: ["n=4242-4242-4242-4242"], cvc: "cvc 737" })).toEqual({ out: ["n=**** **** **** 4242"], cvc: "cvc ***" });
  });
});

describe("resolved vault and agent tools", () => {
  const vault = () => resolveAgentVault({ card: card(), billing: address(), gh: { type: "api_key", credentials: { token: "ghp_secretvalue123" } } });

  it("keeps the number and CVV out of get / getKey / list, available only to autofill", () => {
    const v = vault();
    expect(v.get("card")).not.toHaveProperty("number");
    expect(v.get("card")).not.toHaveProperty("cvv");
    expect(v.getKey("card", "number")).toBeUndefined();
    expect(v.list().find((s) => s.service === "card")!.keys).not.toContain("number");
    expect(v.isProtectedKey!("card", "number")).toBe(true);
    expect(v.isProtectedKey!("gh", "token")).toBe(false);
    expect(v.cardSecrets!("card")).toEqual({ number: VISA, cvv: "737" });
    expect(v.allCardSecrets!()).toEqual([{ number: VISA, cvv: "737" }]);
    expect(isProtectedVaultKey("card", "cvv")).toBe(true);
    expect(isProtectedVaultKey("login", "cvv")).toBe(false);
  });

  it("env_from_vault and browser_fill from_vault refuse a card's number and CVV", () => {
    const r = resolveEnvFromVault({ PAN: "card.number", CVV: { service: "card", key: "cvv" } }, vault());
    expect(r.env).toEqual({});
    expect(r.errors.join(" ")).toMatch(/browser_autofill/);
    expect(r.errors.join(" ")).not.toContain(VISA);
  });

  it("vault_get and vault_list show a card masked and an address in full, also in sandboxed runs", async () => {
    for (const opts of [{}, { sandboxProvider: "docker" }]) {
      const [get, list] = createVaultToolsCore(vault(), opts);
      const c = await get!.execute("1", { service: "card" } as any);
      const text = (c.content[0] as { text: string }).text;
      expect(text).toContain("last4: 4242");
      expect(text).toContain("browser_autofill");
      expect(text).not.toContain(VISA);
      expect(text).not.toContain("737");
      expect(JSON.stringify(c.details)).not.toContain(VISA);
      const a = await get!.execute("2", { service: "billing" } as any);
      expect((a.content[0] as { text: string }).text).toContain("vatNumber: IT01234567890");
      const l = await list!.execute("3", {} as any);
      const lt = (l.content[0] as { text: string }).text;
      expect(lt).toContain("Visa •••• 4242");
      expect(lt).toContain("Via Roma 1");
      expect(lt).not.toContain(VISA);
    }
  });
});

/** An in-memory VaultStore with patch and sharing. */
function memoryStore() {
  const data: Record<string, Record<string, VaultEntry>> = {};
  return {
    data,
    async get(agent: string, service: string) { return data[agent]?.[service] ? structuredClone(data[agent]![service]) : undefined; },
    async set(agent: string, service: string, entry: VaultEntry) { (data[agent] ??= {})[service] = structuredClone(entry); },
    async patch(agent: string, service: string, p: { type?: VaultEntry["type"]; label?: string; credentials?: Record<string, string> }) {
      const e = data[agent]![service]!;
      data[agent]![service] = { ...e, ...(p.type ? { type: p.type } : {}), ...(p.label !== undefined ? { label: p.label } : {}), credentials: { ...e.credentials, ...(p.credentials ?? {}) } };
      return Object.keys(data[agent]![service]!.credentials);
    },
    async remove(agent: string, service: string) { return delete data[agent]?.[service]; },
    async list(agent: string) {
      return Object.entries(data[agent] ?? {}).map(([service, e]) => ({ service, type: e.type, label: e.label, keys: Object.keys(e.credentials) }));
    },
  };
}

describe("REST routes", () => {
  const json = (body: unknown, method = "POST") => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("saves a card, then lists, gets and patches it without ever returning the number or CVV", async () => {
    const store = memoryStore();
    const app = vaultRoutes(() => ({ vaultStore: store }));
    await app.request("/entries", json({ agent: "ada", service: "billing", type: "address", credentials: address().credentials }));
    const save = await app.request("/entries", json({
      agent: "ada", service: "card", type: "card", label: "Agent card",
      credentials: { cardholder: "Mario Rossi", number: "4242 4242 4242 4242", expiry: "12/30", cvv: "737", billingAddress: "billing" },
    }));
    expect(save.status).toBe(200);
    const saved = await save.text();
    expect(saved).not.toContain(VISA);
    expect(saved).not.toContain("737");
    expect(JSON.parse(saved).data.card).toMatchObject({ brand: "visa", last4: "4242", expiry: "12/30", billingAddress: "billing", approval: "always" });
    expect(store.data.ada!.card!.credentials.number).toBe(VISA);

    for (const path of ["/entries/ada", "/entries/ada/card"]) {
      const body = await (await app.request(path)).text();
      expect(body).not.toContain(VISA);
      expect(body).not.toContain("\"737\"");
      expect(body).toContain("\"last4\":\"4242\"");
    }
    const list = await (await app.request("/entries/ada")).json();
    expect(list.data.find((e: { service: string }) => e.service === "billing").address.sdiCode).toBe("M5UXCR1");

    const patch = await app.request("/entries/ada/card", json({ credentials: { approval: "threshold", autoApproveBelow: "30", autoApproveCurrency: "EUR", number: "" } }, "PATCH"));
    expect(patch.status).toBe(200);
    const patched = await patch.text();
    expect(patched).not.toContain(VISA);
    expect(JSON.parse(patched).data.card.autoApproveBelow).toEqual({ amount: 30, currency: "EUR" });
    expect(store.data.ada!.card!.credentials.number).toBe(VISA);
  });

  it("refuses invalid cards, a missing billing address and turning a card into another type", async () => {
    const store = memoryStore();
    const app = vaultRoutes(() => ({ vaultStore: store }));
    const bad = await app.request("/entries", json({ agent: "ada", service: "c", type: "card", credentials: { cardholder: "A", number: "4242424242424241", expiry: "12/30", cvv: "737" } }));
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain("4242424242424241");
    const noAddr = await app.request("/entries", json({ agent: "ada", service: "c", type: "card", credentials: { cardholder: "A", number: VISA, expiry: "12/30", cvv: "737", billingAddress: "nope" } }));
    expect(noAddr.status).toBe(400);
    await app.request("/entries", json({ agent: "ada", service: "c", type: "card", credentials: { cardholder: "A", number: VISA, expiry: "12/30", cvv: "737" } }));
    expect((await app.request("/entries/ada/c", json({ type: "custom" }, "PATCH"))).status).toBe(400);
    expect((await app.request("/entries", json({ agent: "ada", service: "c", type: "custom", credentials: { x: "1" } }))).status).toBe(400);
  });

  it("serves the spending log with filters", async () => {
    const rows: CardSpendRecord[] = [
      { id: "1", at: "2026-12-01T10:00:00Z", agent: "ada", owner: "ada", service: "card", card: { brand: "visa", last4: "4242" }, outcome: "filled", amount: 9.9, currency: "EUR" },
    ];
    let seen: unknown;
    const app = vaultRoutes(() => ({ vaultStore: memoryStore(), cardSpending: { list: async (q) => { seen = q; return rows; } } }));
    const res = await app.request("/cards/spending?agent=ada&outcome=filled&limit=5");
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual(rows);
    expect(seen).toEqual({ agent: "ada", outcome: "filled", limit: 5 });
    expect((await vaultRoutes(() => ({ vaultStore: memoryStore() })).request("/cards/spending")).status).toBe(503);
  });
});
