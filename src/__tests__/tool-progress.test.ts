import { describe, expect, it } from "vitest";
import { progressLanguage, progressSender, statusProgressLine, toolProgressLine } from "../notifications/tool-progress.js";
import { toolProgressDetail } from "@polpo-ai/server";

const first = () => 0;

describe("tool progress lines", () => {
  it("says it a little differently each time, and tells what an image shows", () => {
    expect(toolProgressLine("image_generate", "un tramonto su Trapani", "it", first)).toBe("🎨 Sto disegnando un tramonto su Trapani…");
    expect(toolProgressLine("image_generate", undefined, "it", () => 1)).toBe("🎨 Ti disegno qualcosa…");
    const seen = new Set(Array.from({ length: 40 }, () => toolProgressLine("search_web", "meteo", "it")));
    expect(seen.size).toBeGreaterThan(1);
    expect(toolProgressLine("search_web", "meteo", "it", () => 99)).toBe("🔎 Vediamo cosa si trova su «meteo»…");
  });

  it("tells searches, pages and browsing, with their detail", () => {
    expect(toolProgressLine("search_web", "pizzerie a Trapani", "it", first)).toBe("🔎 Cerco sul web: «pizzerie a Trapani»…");
    expect(toolProgressLine("http_fetch", "example.com", "en", first)).toBe("🌐 Reading example.com…");
    expect(toolProgressLine("browser_navigate", "comune.trapani.it", "it", first)).toBe("🧭 Apro comune.trapani.it nel browser…");
    expect(toolProgressLine("browser_click", undefined, "en", first)).toBe("🖱️ Using the browser…");
  });

  it("stays quiet for internal tools", () => {
    expect(toolProgressLine("memory_save", undefined, "it")).toBeUndefined();
    expect(toolProgressLine("set_session_title", undefined, "en")).toBeUndefined();
  });

  it("keeps a task's status short", () => {
    expect(statusProgressLine("  Building the site  ")).toBe("⏳ Building the site");
    expect(statusProgressLine("x".repeat(200))!.length).toBeLessThanOrEqual(122);
    expect(statusProgressLine(" ")).toBeUndefined();
  });

  it("follows the person's language", () => {
    expect(progressLanguage("ciao, mi trovi un idraulico?")).toBe("it");
    expect(progressLanguage("find me a plumber")).toBe("en");
  });
});

describe("tool progress detail", () => {
  it("gives a URL's host, a query or a file name, never the arguments", () => {
    expect(toolProgressDetail({ url: "https://www.example.com/a?token=secret" })).toEqual({ detail: "example.com" });
    expect(toolProgressDetail({ query: "  meteo   oggi " })).toEqual({ detail: "meteo oggi" });
    expect(toolProgressDetail({ path: "/workspace/out/report.pdf", content: "secret" })).toEqual({ detail: "report.pdf" });
    expect(toolProgressDetail({ content: "secret" })).toEqual({});
    expect(toolProgressDetail({ prompt: "Un tramonto su Trapani, stile acquerello, luce calda", size: "1024x1024" })).toEqual({ detail: "un tramonto su Trapani" });
    expect(toolProgressDetail(undefined)).toEqual({});
  });
});

describe("progress sender", () => {
  it("throttles, drops repeats and stops at the cap or when closed", () => {
    let t = 0;
    const sent: string[] = [];
    const p = progressSender(async (l) => { sent.push(l); }, { minGapMs: 1000, max: 3, now: () => t });
    p.push("a");
    p.push("b"); // too soon
    t = 1500; p.push("a"); // same line again
    p.push("b");
    t = 3000; p.push("c");
    t = 5000; p.push("d"); // over the cap
    expect(sent).toEqual(["a", "b", "c"]);
    const q = progressSender(async (l) => { sent.push(l); }, { now: () => 0 });
    q.close(); q.push("late");
    expect(sent).not.toContain("late");
  });
});
