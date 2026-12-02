/**
 * browser_autofill: field detection (autocomplete attributes, English and Italian heuristics),
 * the values typed (expiry formats, selects, split names), iframe fields from the snapshot, and the
 * tool on a fake page: addresses fill at once, cards only after approval, results never carry a
 * card number or CVV.
 */
import { describe, it, expect } from "vitest";
import type { VaultEntry } from "@polpo-ai/core";
import {
  classifyField, planAutofill, pickOption, snapshotFrameFields, createBrowserAutofillTool,
  type AutofillField, type AutofillPage, type AutofillScan,
} from "../tools/browser-autofill.js";
import { resolveAgentVault } from "../vault/resolver.js";
import type { CardPaymentAccess, CardPaymentAuthorization } from "../vault/card-payments.js";

const VISA = "4242424242424242";
const f = (target: string, over: Partial<AutofillField> = {}): AutofillField => ({ target, tag: "input", type: "text", ...over });

describe("classifyField", () => {
  it("reads autocomplete tokens, also with section and shipping/billing prefixes", () => {
    expect(classifyField(f("a", { autocomplete: "cc-number" }))).toBe("cc-number");
    expect(classifyField(f("a", { autocomplete: "section-pay billing cc-exp" }))).toBe("cc-exp");
    expect(classifyField(f("a", { autocomplete: "shipping postal-code" }))).toBe("postal-code");
    expect(classifyField(f("a", { autocomplete: "cc-csc" }))).toBe("cc-csc");
    expect(classifyField(f("a", { autocomplete: "address-level1" }))).toBe("address-level1");
    expect(classifyField(f("a", { type: "email" }))).toBe("email");
    expect(classifyField(f("a", { type: "tel" }))).toBe("tel");
    expect(classifyField(f("a", { type: "password", autocomplete: "cc-number" }))).toBeUndefined();
    expect(classifyField(f("a", { type: "hidden", name: "cardnumber" }))).toBeUndefined();
  });

  it("recognizes Italian invoicing and checkout fields by name, id, label or placeholder", () => {
    expect(classifyField(f("a", { label: "Partita IVA" }))).toBe("vat-number");
    expect(classifyField(f("a", { name: "piva" }))).toBe("vat-number");
    expect(classifyField(f("a", { label: "Codice fiscale" }))).toBe("tax-code");
    expect(classifyField(f("a", { name: "billing_pec", label: "PEC" }))).toBe("pec");
    expect(classifyField(f("a", { label: "Codice destinatario (SDI)" }))).toBe("sdi-code");
    expect(classifyField(f("a", { label: "Ragione sociale" }))).toBe("organization");
    expect(classifyField(f("a", { label: "CAP" }))).toBe("postal-code");
    expect(classifyField(f("a", { label: "Città" }))).toBe("address-level2");
    expect(classifyField(f("a", { label: "Provincia" }))).toBe("address-level1");
    expect(classifyField(f("a", { label: "Indirizzo" }))).toBe("address-line1");
    expect(classifyField(f("a", { label: "Nome" }))).toBe("given-name");
    expect(classifyField(f("a", { label: "Cognome" }))).toBe("family-name");
    expect(classifyField(f("a", { label: "Nome e cognome" }))).toBe("name");
    expect(classifyField(f("a", { label: "Numero della carta" }))).toBe("cc-number");
    expect(classifyField(f("a", { label: "Scadenza", placeholder: "MM/AA" }))).toBe("cc-exp");
    expect(classifyField(f("a", { label: "Codice di sicurezza" }))).toBe("cc-csc");
    expect(classifyField(f("a", { label: "Titolare della carta" }))).toBe("cc-name");
    expect(classifyField(f("a", { label: "Telefono" }))).toBe("tel");
    expect(classifyField(f("a", { label: "Stato", tag: "select" }))).toBe("country");
  });

  it("recognizes English fields and skips search, coupon and login boxes", () => {
    expect(classifyField(f("a", { name: "cardNumber" }))).toBe("cc-number");
    expect(classifyField(f("a", { label: "Name on card" }))).toBe("cc-name");
    expect(classifyField(f("a", { name: "exp_month", tag: "select" }))).toBe("cc-exp-month");
    expect(classifyField(f("a", { name: "exp_year", tag: "select" }))).toBe("cc-exp-year");
    expect(classifyField(f("a", { label: "Security code" }))).toBe("cc-csc");
    expect(classifyField(f("a", { label: "ZIP code" }))).toBe("postal-code");
    expect(classifyField(f("a", { label: "State" }))).toBe("address-level1");
    expect(classifyField(f("a", { label: "Apartment, suite" }))).toBe("address-line2");
    expect(classifyField(f("a", { label: "VAT number" }))).toBe("vat-number");
    expect(classifyField(f("a", { placeholder: "Search products" }))).toBeUndefined();
    expect(classifyField(f("a", { label: "Coupon code" }))).toBeUndefined();
    expect(classifyField(f("a", { name: "username" }))).toBeUndefined();
  });
});

const card = (over: Record<string, string> = {}): VaultEntry => ({
  type: "card", label: "Agent card",
  credentials: { cardholder: "Mario Rossi", number: VISA, expiry: "03/29", cvv: "737", brand: "visa", approval: "always", billingAddress: "billing", ...over },
});
const address: VaultEntry = {
  type: "address", label: "Billing",
  credentials: {
    fullName: "Mario Rossi", company: "Acme Srl", line1: "Via Roma 1", line2: "Scala B", postalCode: "20100", city: "Milano", province: "MI", country: "IT",
    phone: "+39 02 1234567", email: "billing@acme.it", vatNumber: "IT01234567890", taxCode: "RSSMRA80A01F205X", pec: "acme@pec.it", sdiCode: "M5UXCR1",
  },
};

describe("planAutofill", () => {
  const view = { brand: "visa" as const, last4: "4242", expiry: "03/29", cardholder: "Mario Rossi", approval: "always" as const };
  const src = { card: { view, number: VISA, cvv: "737" } };

  it("formats the expiry as the field asks and picks select options", () => {
    const scan = {
      fields: [
        f("#exp", { autocomplete: "cc-exp", placeholder: "MM / YY" }),
        f("#exp4", { name: "expiry", maxLength: 4 }),
        f("#expY", { label: "Expiry (MM/YYYY)" }),
        f("#m", { tag: "select", name: "exp_month", options: [{ value: "", text: "Month" }, { value: "3", text: "03 - March" }] }),
        f("#y", { tag: "select", name: "exp_year", options: [{ value: "28", text: "2028" }, { value: "29", text: "2029" }] }),
        f("#cvc", { autocomplete: "cc-csc" }),
        f("#n", { autocomplete: "cc-number" }),
      ],
    };
    const { steps } = planAutofill(scan, "card", src);
    const by = Object.fromEntries(steps.map((s) => [s.target, s]));
    expect(by["#exp"]!.value).toBe("03 / 29");
    expect(by["#m"]!.value).toBe("3");
    expect(by["#y"]!.value).toBe("29");
    expect(by["#n"]).toMatchObject({ value: VISA, display: "**** **** **** 4242" });
    expect(by["#cvc"]).toMatchObject({ value: "737", display: "***" });
    // with separate month and year selects, lookalike "expiry" inputs are left alone
    expect(by["#exp4"]).toBeUndefined();
    const single = planAutofill({ fields: [f("#e4", { name: "expiry", maxLength: 4 }), f("#eY", { label: "Expiry (MM/YYYY)" })] }, "card", src).steps;
    expect(single.map((s) => s.value)).toEqual(["0329", "03/2029"]);
  });

  it("address: never touches card fields, splits names, fills Italian fiscal fields and country selects", () => {
    const a = resolveAgentVault({ billing: address }).get("billing")!;
    const scan = {
      lang: "it",
      fields: [
        f("#n", { autocomplete: "cc-number" }),
        f("#first", { label: "Nome" }), f("#last", { label: "Cognome" }), f("#full", { name: "name" }),
        f("#co", { label: "Ragione sociale" }), f("#piva", { label: "Partita IVA" }), f("#cf", { label: "Codice fiscale" }),
        f("#pec", { label: "PEC", type: "email" }), f("#sdi", { label: "Codice SDI" }), f("#cap", { label: "CAP" }),
        f("#country", { tag: "select", label: "Paese", options: [{ value: "FR", text: "Francia" }, { value: "IT", text: "Italia" }] }),
        f("#prov", { tag: "select", label: "Provincia", options: [{ value: "MI", text: "Milano" }, { value: "RM", text: "Roma" }] }),
        f("#street", { tag: "textarea", autocomplete: "street-address" }),
      ],
    };
    const { steps } = planAutofill(scan, "address", { address: { ...a } });
    const by = Object.fromEntries(steps.map((s) => [s.target, s.value]));
    expect(by["#n"]).toBeUndefined();
    expect(by["#first"]).toBe("Mario");
    expect(by["#last"]).toBe("Rossi");
    expect(by["#full"]).toBeUndefined();
    expect(by).toMatchObject({ "#co": "Acme Srl", "#piva": "IT01234567890", "#cf": "RSSMRA80A01F205X", "#pec": "acme@pec.it", "#sdi": "M5UXCR1", "#cap": "20100", "#country": "IT", "#prov": "MI" });
    expect(by["#street"]).toBe("Via Roma 1\nScala B");
  });

  it("explicit fields override the detection; section skips the other form", () => {
    const a = resolveAgentVault({ billing: address }).get("billing")!;
    const scan = { fields: [f("#x", { name: "weird" }), f("#ship", { autocomplete: "shipping postal-code" }), f("#bill", { autocomplete: "billing postal-code" })] };
    const { steps } = planAutofill(scan, "address", { address: { ...a } }, { mapping: { "vat-number": "#x" }, section: "billing" });
    expect(steps.map((s) => [s.target, s.key])).toEqual([["#x", "vat-number"], ["#bill", "postal-code"]]);
  });

  it("pickOption matches values and texts, accents and case aside", () => {
    expect(pickOption([{ value: "it", text: "Italia" }], ["IT"])).toBe("it");
    expect(pickOption([{ value: "x", text: "Forlì-Cesena" }], ["forli-cesena"])).toBe("x");
    expect(pickOption([{ value: "1", text: "Italy (+39)" }], ["Italy"])).toBe("1");
    expect(pickOption([{ value: "1", text: "France" }], ["IT"])).toBeUndefined();
  });
});

describe("snapshotFrameFields", () => {
  it("returns the textboxes inside iframes as snapshot refs", () => {
    const snap = [
      "- textbox \"Email\" [ref=e1]",
      "- Iframe [ref=e2]",
      "  - textbox \"Card number\" [ref=e3]",
      "  - textbox \"MM / YY\" [ref=e4]",
      "  - textbox \"CVC\" [ref=e5]",
      "- button \"Pay\" [ref=e6]",
      "- textbox \"Notes\" [ref=e7]",
    ].join("\n");
    const fields = snapshotFrameFields(snap, {});
    expect(fields.map((x) => [x.target, x.label])).toEqual([["@e3", "Card number"], ["@e4", "MM / YY"], ["@e5", "CVC"]]);
    expect(fields.map(classifyField)).toEqual(["cc-number", "cc-exp", "cc-csc"]);
  });
});

/** A page in memory: a scan, iframe fields, and what was typed where. */
function fakePage(scan: AutofillScan, frameFields: AutofillField[] = []): AutofillPage & { typed: Array<[string, string]> } {
  const typed: Array<[string, string]> = [];
  return {
    typed,
    scan: async () => structuredClone(scan),
    frameFields: async () => frameFields,
    fill: async (target, value) => { typed.push([target, value]); return { ok: true }; },
  };
}

function fakePayments(answer: CardPaymentAuthorization): CardPaymentAccess & { asked: any[]; completed: any[] } {
  const asked: any[] = [];
  const completed: any[] = [];
  return {
    asked, completed,
    authorize: async (req) => { asked.push(req); return answer; },
    complete: async (spendId, result) => { completed.push({ spendId, ...result }); },
  };
}

const checkout: AutofillScan = {
  origin: "https://shop.example", title: "Checkout", frames: 1,
  fields: [f("#name", { autocomplete: "cc-name" }), f("#zip", { autocomplete: "postal-code" })],
};
const stripeFrame = [f("@e3", { label: "Card number", inFrame: true }), f("@e4", { label: "MM / YY", inFrame: true }), f("@e5", { label: "CVC", inFrame: true })];
const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((c) => c.text ?? "").join("\n");

describe("browser_autofill tool", () => {
  const vault = () => resolveAgentVault({ card: card(), billing: address });

  it("fills an address right away, showing its values", async () => {
    const page = fakePage({ origin: "https://shop.example", fields: [f("#piva", { label: "Partita IVA" }), f("#city", { autocomplete: "address-level2" })] });
    const tool = createBrowserAutofillTool(() => ({ page, vault: vault() }));
    const r = await tool.execute("1", { entry: "billing", kind: "address" } as any);
    expect(page.typed).toEqual([["#piva", "IT01234567890"], ["#city", "Milano"]]);
    expect(text(r)).toContain("vat-number");
    expect(text(r)).toContain("IT01234567890");
  });

  it("a card: asks for approval with origin, title, amount, then types into iframe fields; the result is masked", async () => {
    const page = fakePage(checkout, stripeFrame);
    const payments = fakePayments({ ok: true, status: "approved", spendId: "s1", approvedBy: "person", approvalId: "ap1", reason: "approved by owner" });
    const tool = createBrowserAutofillTool(() => ({ page, vault: vault(), cardPayments: payments }));
    const r = await tool.execute("1", { entry: "card", kind: "card", amount: 49.9, currency: "EUR", reason: "Annual plan" } as any);
    expect(payments.asked[0]).toMatchObject({ service: "card", origin: "https://shop.example", title: "Checkout", amount: 49.9, currency: "EUR", reason: "Annual plan" });
    expect(Object.fromEntries(page.typed)).toMatchObject({ "@e3": VISA, "@e4": "03 / 29", "@e5": "737", "#name": "Mario Rossi", "#zip": "20100" });
    const out = text(r) + JSON.stringify(r.details);
    expect(out).not.toContain(VISA);
    expect(out).not.toContain("737");
    expect(out).toContain("**** **** **** 4242");
    expect(payments.completed[0]).toMatchObject({ spendId: "s1", outcome: "filled" });
    expect(payments.completed[0].filled).toEqual(expect.arrayContaining(["cc-number", "cc-exp", "cc-csc"]));
  });

  it("pending approval: nothing is typed, the approval id comes back", async () => {
    const page = fakePage(checkout, stripeFrame);
    const payments = fakePayments({ ok: true, status: "pending", spendId: "s1", approvalId: "ap7", reason: "this card asks for approval on every payment" });
    const r = await createBrowserAutofillTool(() => ({ page, vault: vault(), cardPayments: payments })).execute("1", { entry: "card", kind: "card" } as any);
    expect(page.typed).toEqual([]);
    expect(text(r)).toContain("ap7");
    expect(r.details).toMatchObject({ status: "pending", approval_id: "ap7" });
  });

  it("rejected, no approval step, no card fields, wrong kind: nothing is typed", async () => {
    const rejected = fakePayments({ ok: false, status: "rejected", error: "the payment was rejected by owner: no", approvalId: "ap1" });
    let page = fakePage(checkout, stripeFrame);
    expect(text(await createBrowserAutofillTool(() => ({ page, vault: vault(), cardPayments: rejected })).execute("1", { entry: "card", kind: "card" } as any))).toMatch(/rejected/);
    expect(page.typed).toEqual([]);
    page = fakePage(checkout, stripeFrame);
    expect(text(await createBrowserAutofillTool(() => ({ page, vault: vault() })).execute("1", { entry: "card", kind: "card" } as any))).toMatch(/approval step/);
    const asked = fakePayments({ ok: true, status: "approved", spendId: "s", approvedBy: "auto", reason: "ok" });
    page = fakePage({ origin: "https://x.example", fields: [f("#q", { placeholder: "Search" })] });
    expect(text(await createBrowserAutofillTool(() => ({ page, vault: vault(), cardPayments: asked })).execute("1", { entry: "card", kind: "card" } as any))).toMatch(/no card fields/);
    expect(asked.asked).toHaveLength(0);
    expect(text(await createBrowserAutofillTool(() => ({ page, vault: vault() })).execute("1", { entry: "billing", kind: "card" } as any))).toMatch(/not a payment card|is a address/);
  });

  it("refuses to type when the page moved to another site while waiting", async () => {
    let n = 0;
    const page = fakePage(checkout, stripeFrame);
    page.scan = async () => (n++ === 0 ? structuredClone(checkout) : { ...structuredClone(checkout), origin: "https://evil.example" });
    const payments = fakePayments({ ok: true, status: "approved", spendId: "s1", approvedBy: "person", reason: "ok" });
    const r = await createBrowserAutofillTool(() => ({ page, vault: vault(), cardPayments: payments })).execute("1", { entry: "card", kind: "card" } as any);
    expect(text(r)).toMatch(/evil\.example/);
    expect(page.typed).toEqual([]);
    expect(payments.completed[0]).toMatchObject({ outcome: "fill_failed" });
  });
});
