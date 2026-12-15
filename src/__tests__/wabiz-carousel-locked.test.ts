import { describe, expect, it } from "vitest";
import { outboundPayload, outboundSummary } from "../notifications/channels/whatsapp-business-messages.js";
import { createWabizTools, WABIZ_LOCKED_TOOL_NAMES } from "../tools/wabiz-tools.js";
import { isUserContextTool } from "../endpoints/service.js";
import type { WaBizOutbound } from "@polpo-ai/core/whatsapp-business";

const card = (i: number, extra: Record<string, unknown> = { url: { displayText: "Apri", url: `https://example.com/${i}` } }) =>
  ({ header: { type: "image" as const, link: `https://example.com/${i}.jpg` }, body: `Card ${i}`, ...extra });

describe("interactive media carousel", () => {
  it("builds Meta's carousel with link cards", () => {
    const p = outboundPayload({ type: "carousel", body: "Le nostre camere", cards: [card(1), card(2)] } as WaBizOutbound) as any;
    expect(p.type).toBe("interactive");
    expect(p.interactive.type).toBe("carousel");
    expect(p.interactive.body.text).toBe("Le nostre camere");
    expect(p.interactive.action.cards[1]).toEqual({
      card_index: 1, type: "cta_url", header: { type: "image", image: { link: "https://example.com/2.jpg" } }, body: { text: "Card 2" },
      action: { name: "cta_url", parameters: { display_text: "Apri", url: "https://example.com/2" } },
    });
  });

  it("builds quick-reply cards", () => {
    const b = { buttons: [{ id: "a", title: "Prenota" }, { id: "b", title: "Info" }] };
    const p = outboundPayload({ type: "carousel", body: "x", cards: [card(1, b), card(2, b)] } as WaBizOutbound) as any;
    expect(p.interactive.action.cards[0].action).toEqual({ buttons: [
      { type: "quick_reply", quick_reply: { id: "a", title: "Prenota" } }, { type: "quick_reply", quick_reply: { id: "b", title: "Info" } },
    ] });
  });

  it("refuses what Meta refuses", () => {
    const build = (cards: unknown[]) => () => outboundPayload({ type: "carousel", body: "x", cards } as WaBizOutbound);
    expect(build([card(1)])).toThrow(/2 to 10 cards/);
    expect(build(Array.from({ length: 11 }, (_, i) => card(i)))).toThrow(/2 to 10 cards/);
    expect(build([card(1), card(2, { buttons: [{ id: "a", title: "A" }] })])).toThrow(/same kind of buttons/);
    expect(build([card(1, {}), card(2, {})])).toThrow(/link button .* or quick replies/);
    expect(build([card(1, { body: "x".repeat(161), url: { displayText: "A", url: "https://e.com" } }), card(2)])).toThrow(/160/);
    expect(build([{ header: { type: "document", link: "https://e.com/a.pdf" }, url: { displayText: "A", url: "https://e.com" } }, card(2)])).toThrow(/image or a video/);
  });

  it("summarizes for the conversation log", () => {
    expect(outboundSummary({ type: "carousel", body: "Offerte", cards: [card(1), card(2)] } as WaBizOutbound)).toContain("[carousel: 1. Card 1 (Apri → https://example.com/1)");
  });
});

describe("locked WhatsApp tools (an endpoint answering a WhatsApp chat)", () => {
  const sent: Array<{ channel: string; to: string; m: WaBizOutbound }> = [];
  const service = {
    channelNames: () => ["leo-local"],
    sendText: async (channel: string, to: string, t: string) => { sent.push({ channel, to, m: { type: "text", text: t } }); return ["wamid.t"]; },
    sendMessage: async (channel: string, to: string, m: WaBizOutbound) => { sent.push({ channel, to, m }); return { status: "sent", ids: ["wamid.1"] }; },
  } as any;
  const tools = createWabizTools({ service: () => service, sender: "leo", locked: true, origin: { channel: "leo-local", chatId: "123:393331112222" } });
  const tool = (name: string) => tools.find((t) => t.name === name)!;

  it("has only the answering tools", () => {
    expect(tools.map((t) => t.name).sort()).toEqual([...WABIZ_LOCKED_TOOL_NAMES].sort());
  });

  it("answers the person writing, never someone else", async () => {
    sent.length = 0;
    await tool("wabiz_send_interactive").execute("1", { kind: "buttons", body: "Scegli", buttons: [{ id: "a", title: "A" }] } as any);
    expect(sent[0]?.to).toBe("123:393331112222");
    await tool("wabiz_send").execute("2", { text: "ciao", to: "+39 333 111 2222" } as any);
    expect(sent).toHaveLength(2);
    const other = await tool("wabiz_send").execute("3", { text: "spam", to: "+39 333 999 0000" } as any) as any;
    expect(other.content[0].text).toMatch(/only answer the person/);
    const otherChannel = await tool("wabiz_send").execute("4", { text: "x", channel: "other" } as any) as any;
    expect(otherChannel.content[0].text).toMatch(/only answer the person/);
    expect(sent).toHaveLength(2);
  });

  it("cannot send workspace files", async () => {
    const r = await tool("wabiz_send_media").execute("5", { path: "/etc/passwd" } as any) as any;
    expect(r.content[0].text).toMatch(/Error/);
  });

  it("is allowed in an endpoint's turn-mode tools", () => {
    expect(isUserContextTool("wabiz_*")).toBe(true);
    expect(isUserContextTool("wabiz_send_interactive")).toBe(true);
    expect(isUserContextTool("wabiz_send_template")).toBe(false);
  });
});
