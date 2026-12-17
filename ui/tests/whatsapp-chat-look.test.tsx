import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { WaBusinessMessage } from "@polpo-ai/react";

vi.mock("@polpo-ai/react", () => ({ useWaMedia: () => ({ url: undefined, isLoading: false, error: null }) }));

const at = (daysAgo: number, h: number) => { const d = new Date(); d.setDate(d.getDate() - daysAgo); d.setHours(h, 5, 0, 0); return d.toISOString(); };
const msg = (o: Partial<WaBusinessMessage>): WaBusinessMessage => ({
  id: "m", channel: "shop", waId: "39333", direction: "in", type: "text", text: "ciao", status: "received", statuses: [], createdAt: at(0, 9), ...o,
} as WaBusinessMessage);

describe("the WhatsApp page's chat look", () => {
  it("draws bubbles by side, day separators, the sender on the first of a run and read ticks", async () => {
    const { WaTranscript } = await import("../src/components/config/whatsapp-business/transcript");
    render(<WaTranscript channel="shop" look="whatsapp" messages={[
      msg({ id: "a", text: "Avete posto stasera?", createdAt: at(1, 20) }),
      msg({ id: "b", direction: "out", text: "Sì, per quanti?", sentBy: "leo", status: "read", createdAt: at(1, 21) }),
      msg({ id: "c", direction: "out", text: "Alle 20?", sentBy: "leo", status: "delivered", createdAt: at(1, 21) }),
      msg({ id: "d", text: "In 4", createdAt: at(0, 9) }),
    ]} />);
    expect(screen.getAllByTestId("wabiz-day").map((e) => e.textContent)).toEqual(["Yesterday", "Today"]);
    const bubbles = screen.getAllByTestId("wabiz-message");
    expect(bubbles.map((b) => b.dataset.direction)).toEqual(["in", "out", "out", "in"]);
    expect(bubbles.every((b) => b.dataset.look === "whatsapp")).toBe(true);
    expect(screen.getAllByText("leo")).toHaveLength(1);
    expect(screen.getByTestId("wabiz-status-read").className).toContain("text-wa-tick-read");
    expect(screen.getByTestId("wabiz-status-delivered").className).toContain("text-wa-meta");
  });
});
