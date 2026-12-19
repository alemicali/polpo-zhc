/**
 * The WhatsApp composer's live preview: formatting and ids made from titles (pure helpers), the
 * bubble with its buttons and list, and the chat bar (Enter sends, the «+» menu of kinds).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { parseCoordinates, slugId, templateExamples, templateHeaderSample, uniqueIds, waSpans } from "@/components/config/whatsapp-business/preview-lib";
import { WaPreview } from "@/components/config/whatsapp-business/preview";
import { WaComposer } from "@/components/config/whatsapp-business/composer";

afterEach(cleanup);

describe("preview helpers", () => {
  it("reads WhatsApp formatting and unfilled variables", () => {
    expect(waSpans("Ciao {{1}}, *ottima* _notizia_ ~vecchio~ ```code```!")).toEqual([
      { text: "Ciao " }, { text: "{{1}}", variable: true }, { text: ", " }, { text: "ottima", bold: true }, { text: " " },
      { text: "notizia", italic: true }, { text: " " }, { text: "vecchio", strike: true }, { text: " " }, { text: "code", mono: true }, { text: "!" },
    ]);
    expect(waSpans("plain")).toEqual([{ text: "plain" }]);
  });

  it("makes ids from titles, unique, keeping the ones given", () => {
    expect(slugId("Sì, prenota!", "b1")).toBe("si_prenota");
    expect(slugId("🙂", "b1")).toBe("b1");
    expect(uniqueIds([{ title: "Yes" }, { title: "yes" }, { title: "", id: "" }, { title: "No", id: "custom" }], "b")).toEqual(["yes", "yes_2", "b3", "custom"]);
  });

  it("reads coordinates from what people paste", () => {
    expect(parseCoordinates("41.9028, 12.4964")).toEqual({ latitude: 41.9028, longitude: 12.4964 });
    expect(parseCoordinates("https://www.google.com/maps/place/Colosseo/@41.8902102,12.4922309,17z")).toEqual({ latitude: 41.8902102, longitude: 12.4922309 });
    expect(parseCoordinates("https://maps.google.com/?q=45.4642,9.19")).toEqual({ latitude: 45.4642, longitude: 9.19 });
    expect(parseCoordinates("120, 10")).toBeUndefined();
    expect(parseCoordinates("Via Roma 1")).toBeUndefined();
  });

  it("reads a template's sample values and header media", () => {
    const components = [
      { type: "HEADER", format: "IMAGE", example: { header_handle: ["https://scontent.example/x.jpg"] } },
      { type: "BODY", text: "Ciao {{1}}, {{2}}", example: { body_text: [["Mario", "Pizzeria"]] } },
    ];
    expect(templateExamples(components)).toEqual({ 1: "Mario", 2: "Pizzeria" });
    expect(templateHeaderSample(components)).toBe("https://scontent.example/x.jpg");
    expect(templateExamples([{ type: "BODY", example: { body_text_named_params: [{ param_name: "nome", example: "Anna" }] } }])).toEqual({ nome: "Anna" });
  });
});

describe("WaPreview", () => {
  it("draws the bubble with its buttons, and opens a list from its button", () => {
    render(<WaPreview message={{
      header: { type: "text", text: "Menu" }, body: "Scegli *uno*", footer: "Pizzeria",
      buttons: [{ label: "See options", kind: "list" }],
      list: { button: "See options", sections: [{ rows: [{ title: "Margherita", description: "6 €" }] }] },
    }} />);
    expect(screen.getByText("Menu")).toBeTruthy();
    expect(screen.getByText("uno").tagName).toBe("STRONG");
    expect(screen.getByText("Pizzeria")).toBeTruthy();
    expect(screen.queryByTestId("wabiz-preview-list")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /See options/ }));
    expect(screen.getByTestId("wabiz-preview-list").textContent).toContain("Margherita");
  });

  it("shows a placeholder when there is nothing yet", () => {
    render(<WaPreview message={{}} />);
    expect(screen.getByText("Your message appears here")).toBeTruthy();
  });
});

describe("WaComposer chat bar", () => {
  const base = { templates: [], sendTemplate: vi.fn() };

  it("sends a text with Enter and clears the box", async () => {
    const send = vi.fn().mockResolvedValue({});
    render(<WaComposer windowOpen send={send} {...base} />);
    const box = screen.getByTestId("wabiz-composer-body") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Ciao!" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenCalledWith({ type: "text", text: "Ciao!" }, undefined));
    await waitFor(() => expect(box.value).toBe(""));
  });

  it("does not send on Shift+Enter or when empty", () => {
    const send = vi.fn();
    render(<WaComposer windowOpen send={send} {...base} />);
    const box = screen.getByTestId("wabiz-composer-body");
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.change(box, { target: { value: "riga" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(send).not.toHaveBeenCalled();
  });

  it("outside the window opens on templates, without the chat bar", () => {
    render(<WaComposer windowOpen={false} send={vi.fn()} {...base} />);
    expect(screen.queryByTestId("wabiz-composer-text")).toBeNull();
    expect(screen.getByTestId("wabiz-window-closed")).toBeTruthy();
  });
});
