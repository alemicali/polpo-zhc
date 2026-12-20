/**
 * The vault card (src/server/mcp-vault-card.ts, mcp-server/vault-cards.ts): addresses with the
 * Italian invoicing fields, masked payment cards (never a number or CVV, whatever the API returns),
 * other credentials by field name, the latest card payments, and polpo_vault_show through MCP.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleMcpRequest, type ApiResponse, type McpDeps } from "../server/mcp.js";
import { buildVaultCard, vaultCardText, type CardSpendShape, type VaultEntryShape } from "../server/mcp-vault-card.js";
import { expectValidOutput } from "./helpers/mcp-output.js";

const NUMBER = "4111111111111111";
const CVV = "737";

const entries: VaultEntryShape[] = [
  {
    service: "billing", type: "address", label: "Billing – Acme Srl", keys: ["fullName", "company"],
    address: {
      fullName: "Mario Rossi", company: "Acme Srl", line1: "Via Roma 1", postalCode: "20100", city: "Milano", province: "MI", country: "IT",
      vatNumber: "IT01234567890", taxCode: "RSSMRA80A01F205X", pec: "acme@pec.it", sdiCode: "M5UXCR1", secret: "nope",
    },
  },
  {
    service: "visa-ops", type: "card", keys: ["number", "cvv", "expiry"],
    // a broken API leaking the secrets: the card must not carry them
    card: {
      label: "Ops", brand: "visa", last4: "1111", expiry: "12/28", cardholder: "MARIO ROSSI", billingAddress: "billing",
      approval: "threshold", autoApproveBelow: { amount: 50, currency: "EUR" }, number: NUMBER, cvv: CVV, pan: NUMBER,
    } as Record<string, unknown>,
  },
  { service: "old-card", type: "card", card: { brand: "mastercard", last4: `55555555${"4444"}`, expiry: "01/24", expired: true, approval: "always" } },
  { service: "gmail", type: "email", label: "Mail", keys: ["email", "password", 3 as unknown as string] },
];

const payments: CardSpendShape[] = Array.from({ length: 12 }, (_, i) => ({
  at: `2026-12-0${(i % 9) + 1}T10:00:00.000Z`, agent: "nina", owner: "nina", service: "visa-ops",
  card: { brand: "visa", last4: "1111", number: NUMBER, cvv: CVV } as Record<string, unknown>,
  origin: "https://shop.example.com/checkout?x=1", amount: 19.9, currency: "EUR", outcome: i === 0 ? "filled" : "pending", approvedBy: i === 0 ? "auto" : undefined,
}));

const key = { createdAt: 1, seq: 1 };

// the card carries generatedAt (now): a fixed time, so its milliseconds never spell the test CVV ("…:39.737Z")
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-20T10:00:00.000Z")); });
afterEach(() => { vi.useRealTimers(); });

describe("the vault card builder", () => {
  it("never carries a card number or CVV, in the card or its text", () => {
    const card = buildVaultCard({ agent: "nina", entries, payments, key, link: "https://polpo.example/agents/nina?tab=credentials" });
    const json = JSON.stringify(card);
    const text = vaultCardText(card);
    for (const s of [json, text]) {
      expect(s).not.toContain(NUMBER);
      expect(s).not.toContain("number");
      expect(s).not.toContain("cvv");
      expect(s).not.toContain(CVV);
      expect(s).not.toContain("nope");
    }
    expect(Object.keys(card.cards[0]!).sort()).toEqual(["approval", "autoApproveBelow", "billingAddress", "brand", "brandName", "cardholder", "expiry", "label", "last4", "service"]);
    expect(Object.keys(card.payments[0]!)).not.toContain("card");
  });

  it("addresses in a line with P.IVA / CF / PEC / SDI; cards masked with the approval rule; others by field name", () => {
    const card = buildVaultCard({ agent: "nina", entries, payments, key });
    expect(card.addresses[0]).toMatchObject({
      service: "billing", label: "Billing – Acme Srl", line: "Mario Rossi · Acme Srl, Via Roma 1, 20100 Milano (MI), IT",
      fiscal: [{ label: "P.IVA", value: "IT01234567890" }, { label: "CF", value: "RSSMRA80A01F205X" }, { label: "PEC", value: "acme@pec.it" }, { label: "SDI", value: "M5UXCR1" }],
    });
    expect(card.cards[0]).toMatchObject({ brandName: "Visa", last4: "1111", approval: "threshold", autoApproveBelow: { amount: 50, currency: "EUR" } });
    expect(card.cards[1]).toMatchObject({ brandName: "Mastercard", last4: "4444", expired: true, approval: "always" });
    expect(card.others).toEqual([{ service: "gmail", type: "email", label: "Mail", fields: ["email", "password"] }]);
    expect(card.payments).toHaveLength(10);
    expect(card.payments[0]).toMatchObject({ host: "shop.example.com", amount: 19.9, currency: "EUR", outcome: "filled", approvedBy: "auto", last4: "1111" });
    const text = vaultCardText(card);
    expect(text).toContain("Visa •••• 1111 exp 12/28, MARIO ROSSI, approval automatic below 50.00 EUR, billing address billing");
    expect(text).toContain("Mastercard •••• 4444 exp 01/24 (EXPIRED)");
    expect(text).toContain("P.IVA IT01234567890 · CF RSSMRA80A01F205X · PEC acme@pec.it · SDI M5UXCR1");
    expect(text).toContain("dedicated virtual card with a spending limit");
    expect(text).toContain("3-D Secure");
    expect(text).toContain("shop.example.com · 19.90 EUR · filled (auto)");
  });

  it("with service: only that entry", () => {
    const card = buildVaultCard({ agent: "nina", service: "billing", entries, payments: [], key });
    expect(card.service).toBe("billing");
    expect(card.cards).toEqual([]);
    expect(card.addresses).toHaveLength(1);
    expect(vaultCardText(card)).not.toContain("virtual card");
  });
});

// ── Through MCP ──

const calls: string[] = [];
const api: McpDeps["api"] = async (method, path) => {
  calls.push(`${method} ${path}`);
  const reply = (status: number, body: unknown): ApiResponse => ({ status, body, headers: new Headers() });
  const url = new URL(path, "http://x");
  if (url.pathname === "/api/v1/vault/entries/nina") return reply(200, { ok: true, data: entries });
  if (url.pathname === "/api/v1/vault/entries/ghost") return reply(404, { ok: false, error: "Agent not found", code: "NOT_FOUND" });
  if (url.pathname === "/api/v1/vault/cards/spending") return reply(200, { ok: true, data: payments });
  if (url.pathname.startsWith("/api/v1/config")) return reply(200, { ok: true, data: {} });
  return reply(404, { ok: false, error: "not found", code: "NOT_FOUND" });
};
const deps: McpDeps = { api, version: "1", toolsets: ["core", "vault"], dashboardUrl: "https://polpo.example" };

async function rpc(d: McpDeps, method: string, params: Record<string, unknown> = {}) {
  const res = await handleMcpRequest(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), d);
  return (await res.json() as { result?: any }).result;
}
const call = async (name: string, args: Record<string, unknown>) => {
  const result = await rpc(deps, "tools/call", { name, arguments: args });
  await expectValidOutput(deps, async () => (await rpc(deps, "tools/list")).tools, name, result);
  return result;
};

describe("polpo_vault_show through MCP", () => {
  it("is a read-only app tool of the vault toolset, linked to a self-contained vault card", async () => {
    const tools = (await rpc(deps, "tools/list")).tools as Array<{ name: string; annotations?: Record<string, unknown>; _meta?: { ui?: { resourceUri?: string } } }>;
    const show = tools.find((t) => t.name === "polpo_vault_show")!;
    expect(show._meta?.ui?.resourceUri).toBe("ui://polpo/vault-card.html");
    expect(show.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    // not offered without the vault toolset
    const off = (await rpc({ ...deps, toolsets: ["core"] }, "tools/list")).tools as Array<{ name: string }>;
    expect(off.map((t) => t.name)).not.toContain("polpo_vault_show");
    const read = (await rpc(deps, "resources/read", { uri: "ui://polpo/vault-card.html" })).contents[0];
    expect(read.mimeType).toBe("text/html;profile=mcp-app");
    expect(read.text).toMatch(/^<!doctype html>/);
    expect(read.text).not.toMatch(/<script[^>]+src=|<link[^>]+href=/);
  });

  it("the whole vault: text and card without secrets, the agent's latest payments, the dashboard link", async () => {
    calls.length = 0;
    const r = await call("polpo_vault_show", { agent: "nina" });
    expect(r.isError).toBeFalsy();
    expect(calls).toContain("GET /api/v1/vault/cards/spending?agent=nina&limit=10");
    const all = JSON.stringify(r);
    expect(all).not.toContain(NUMBER);
    expect(all).not.toContain("cvv");
    expect(r.structuredContent).toMatchObject({ kind: "vault", agent: "nina", link: "https://polpo.example/agents/nina?tab=credentials" });
    expect(r.structuredContent.cards).toHaveLength(2);
    expect(r.content[0].text).toContain("Visa •••• 1111");
  });

  it("one card: its own payments; an unknown entry or agent is an error with the next step", async () => {
    calls.length = 0;
    const r = await call("polpo_vault_show", { agent: "nina", service: "visa-ops" });
    expect(calls).toContain("GET /api/v1/vault/cards/spending?owner=nina&service=visa-ops&limit=10");
    expect(r.structuredContent).toMatchObject({ service: "visa-ops", addresses: [], others: [] });
    calls.length = 0;
    await call("polpo_vault_show", { agent: "nina", service: "gmail" });
    expect(calls.some((c) => c.includes("/spending"))).toBe(false);
    const missing = await call("polpo_vault_show", { agent: "nina", service: "nope" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("polpo_vault_list");
    const ghost = await call("polpo_vault_show", { agent: "ghost" });
    expect(ghost.isError).toBe(true);
    expect(ghost.content[0].text).toContain("ghost");
  });
});
