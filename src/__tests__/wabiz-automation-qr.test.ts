import { describe, expect, it } from "vitest";
import { WaGraphClient, automationProblem, qrMessageProblem } from "../notifications/channels/whatsapp-business.js";

type Call = { method: string; url: string; body?: any };

function graph(responses: Array<Record<string, unknown>>) {
  const calls: Call[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ method: String(init.method), url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    return new Response(JSON.stringify(responses.shift() ?? { success: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  const client = new WaGraphClient({ phoneNumberId: "PN1", wabaId: "WABA1", token: async () => "t", fetch });
  return { client, calls };
}

describe("conversational components (ice breakers, commands, welcome)", () => {
  it("checks Meta's limits", () => {
    expect(automationProblem({ prompts: ["Orari?", "Consegnate oggi?"], commands: [{ name: "menu", description: "Il menu del giorno" }] })).toBeUndefined();
    expect(automationProblem({ prompts: ["a", "b", "c", "d", "e"], commands: [] })).toMatch(/at most 4/);
    expect(automationProblem({ prompts: ["x".repeat(81)], commands: [] })).toMatch(/80/);
    expect(automationProblem({ prompts: ["Ciao 👋"], commands: [] })).toMatch(/emoji/);
    expect(automationProblem({ prompts: [], commands: [{ name: "a b", description: "x" }] })).toMatch(/spaces/);
    expect(automationProblem({ prompts: [], commands: [{ name: "x".repeat(33), description: "x" }] })).toMatch(/32/);
    expect(automationProblem({ prompts: [], commands: [{ name: "menu", description: "" }] })).toMatch(/description/);
    expect(automationProblem({ prompts: [], commands: [{ name: "menu", description: "a" }, { name: "/MENU", description: "b" }] })).toMatch(/twice/);
    expect(automationProblem({ prompts: [], commands: Array.from({ length: 31 }, (_, i) => ({ name: `c${i}`, description: "x" })) })).toMatch(/30/);
  });

  it("reads and sets them through Meta's API", async () => {
    const { client, calls } = graph([
      { success: true },
      { id: "PN1", conversational_automation: { prompts: ["Orari?"], commands: [{ command_name: "menu", command_description: "Il menu" }] } },
    ]);
    await client.setConversationalAutomation({ welcomeMessage: true, prompts: ["Orari?"], commands: [{ name: "/menu", description: "Il menu" }] });
    expect(calls[0]).toMatchObject({ method: "POST", body: { enable_welcome_message: true, prompts: ["Orari?"], commands: [{ command_name: "menu", command_description: "Il menu" }] } });
    expect(calls[0]!.url).toMatch(/\/PN1\/conversational_automation$/);
    const read = await client.conversationalAutomation();
    expect(calls[1]!.url).toMatch(/\/PN1\?fields=conversational_automation$/);
    expect(read).toEqual({ prompts: ["Orari?"], commands: [{ name: "menu", description: "Il menu" }] });
  });
});

describe("QR codes / short links", () => {
  it("checks the message", () => {
    expect(qrMessageProblem("Vorrei prenotare")).toBeUndefined();
    expect(qrMessageProblem("  ")).toMatch(/empty/);
    expect(qrMessageProblem("x".repeat(141))).toMatch(/140/);
  });

  it("creates, lists, updates and deletes them", async () => {
    const created = { code: "ABC", prefilled_message: "Ciao", deep_link_url: "https://wa.me/message/ABC", qr_image_url: "https://scontent.example/qr.svg" };
    const { client, calls } = graph([created, { data: [{ code: "ABC", prefilled_message: "Ciao", deep_link_url: "https://wa.me/message/ABC" }] }, { ...created, prefilled_message: "Salve" }, { success: true }]);
    expect(await client.createQrCode("Ciao")).toEqual({ code: "ABC", prefilledMessage: "Ciao", deepLinkUrl: "https://wa.me/message/ABC", qrImageUrl: "https://scontent.example/qr.svg" });
    expect(calls[0]).toMatchObject({ method: "POST", body: { prefilled_message: "Ciao", generate_qr_image: "SVG" } });
    expect(await client.qrCodes()).toEqual([{ code: "ABC", prefilledMessage: "Ciao", deepLinkUrl: "https://wa.me/message/ABC" }]);
    expect(calls[1]).toMatchObject({ method: "GET" });
    expect(calls[1]!.url).toMatch(/\/PN1\/message_qrdls$/);
    expect((await client.updateQrCode("ABC", "Salve")).prefilledMessage).toBe("Salve");
    expect(calls[2]).toMatchObject({ method: "POST", body: { code: "ABC", prefilled_message: "Salve" } });
    await client.deleteQrCode("ABC");
    expect(calls[3]).toMatchObject({ method: "DELETE" });
    expect(calls[3]!.url).toMatch(/\/PN1\/message_qrdls\/ABC$/);
  });
});
