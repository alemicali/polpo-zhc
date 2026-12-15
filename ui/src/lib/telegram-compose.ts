/** The Telegram composer's form → a rich message (POST /telegram/send). */
import type { TelegramOutbound } from "@polpo-ai/react";

export type Kind = "text" | "media" | "place" | "contact" | "poll" | "buttons" | "keyboard" | "dice" | "invoice";
export const KINDS: Array<[Kind, string]> = [["text", "Text"], ["media", "Photo / file"], ["place", "Place"], ["contact", "Contact"], ["poll", "Poll"], ["buttons", "Link buttons"], ["keyboard", "Reply buttons"], ["dice", "Dice"], ["invoice", "Payment in Stars"]];
const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);

/** The rich message the form describes (undefined: plain text). Throws what is missing. */
export function composeTelegram(kind: Kind, f: Record<string, string>): TelegramOutbound | undefined {
  const src = (v: string) => (/^https:\/\//i.test(v.trim()) ? { url: v.trim() } : { file: v.trim() });
  switch (kind) {
    case "text": return undefined;
    case "media":
      if (!f.source?.trim()) throw new Error("A file of the workspace or an https URL");
      return { type: "media", kind: (f.mediaKind || "photo") as "photo", ...src(f.source), ...(f.caption?.trim() ? { caption: f.caption.trim() } : {}) };
    case "place": {
      const [lat, lng] = (f.coords ?? "").split(",").map((x) => Number(x.trim()));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error("Coordinates: latitude, longitude");
      return f.title?.trim() ? { type: "venue", latitude: lat!, longitude: lng!, title: f.title.trim(), address: f.address?.trim() || f.title.trim() } : { type: "location", latitude: lat!, longitude: lng! };
    }
    case "contact":
      if (!f.phone?.trim() || !f.firstName?.trim()) throw new Error("A phone number and a first name");
      return { type: "contact", phone: f.phone.trim(), firstName: f.firstName.trim(), ...(f.lastName?.trim() ? { lastName: f.lastName.trim() } : {}) };
    case "poll": {
      const options = lines(f.options ?? "");
      if (!f.question?.trim() || options.length < 2) throw new Error("A question and at least 2 options (one per line)");
      const correct = f.quizCorrect ? Number(f.quizCorrect) - 1 : undefined;
      return { type: "poll", question: f.question.trim(), options, ...(f.multiple === "1" && correct === undefined ? { multiple: true } : {}), ...(correct !== undefined ? { quiz: { correct } } : {}) };
    }
    case "buttons": {
      const buttons = lines(f.links ?? "").map((l) => {
        const [text, url] = l.split("|").map((x) => x.trim());
        if (!text || !url) throw new Error(`"${l}": write Text | https://link (or Text | app https://page)`);
        // "app https://…": the page opens as a Telegram Mini App
        const app = /^app\s+(\S+)$/i.exec(url)?.[1];
        return [app ? { text, app } : { text, url }];
      });
      if (!f.text?.trim() || !buttons.length) throw new Error("A message and at least one link (Text | https://link)");
      return { type: "buttons", text: f.text.trim(), buttons };
    }
    case "keyboard": {
      if (!f.text?.trim()) throw new Error("A message");
      // one row per line, buttons in a row split by ";"; "| location" / "| contact" asks for it; no buttons: removes the keyboard
      const rows = lines(f.keys ?? "").map((l) => l.split(";").map((cell) => {
        const [label, req] = cell.split("|").map((x) => x.trim());
        const request: "location" | "contact" | undefined = req === "location" || req === "contact" ? req : undefined;
        const app = /^app\s+(\S+)$/i.exec(req ?? "")?.[1];
        return { text: label ?? "", ...(request ? { request } : app ? { app } : {}) };
      }).filter((b) => b.text));
      return rows.length ? { type: "keyboard", text: f.text.trim(), buttons: rows } : { type: "keyboard", text: f.text.trim(), remove: true };
    }
    case "invoice": {
      const stars = Number(f.stars);
      if (!f.title?.trim() || !f.description?.trim() || !Number.isInteger(stars) || stars < 1) throw new Error("A title, a description and the price in stars");
      return { type: "invoice", title: f.title.trim(), description: f.description.trim(), stars, ...(f.payload?.trim() ? { payload: f.payload.trim() } : {}) };
    }
    case "dice": return { type: "dice", ...(f.emoji ? { emoji: f.emoji as "🎲" } : {}) };
  }
}

