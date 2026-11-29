import React, { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { detectLanguage, languageFromContent } from "../src/components/shared/code-viewer/code-language";
import { parseDelimited, guessCsvDelimiter } from "../src/components/shared/code-viewer/csv";
import { previewCategory } from "../src/components/shared/file-preview-utils";
import { useFilePreview } from "../src/components/shared/use-file-preview";

const highlight = vi.fn(async (lines: string[], _lang: string, onChunk: (start: number, tokens: Array<Array<{ content: string; color?: string }>>) => void) => {
  onChunk(0, lines.map((l) => [{ content: l, color: "var(--code-token-keyword)" }]));
  return true;
});
vi.mock("../src/components/shared/code-viewer/code-highlighter", () => ({
  highlightLines: (...args: Parameters<typeof highlight>) => highlight(...args),
}));
vi.mock("../src/components/ai-elements/message", () => ({
  MessageResponse: (props: { children: string }) => <div data-testid="markdown">{props.children}</div>,
}));

const { CodeViewer } = await import("../src/components/shared/code-viewer/code-viewer");
const { LARGE_FILE_LINES } = await import("../src/components/shared/code-viewer/code-lines");
const { FileContentView } = await import("../src/components/shared/code-viewer/file-content-view");

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div"); document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove();
  highlight.mockClear(); vi.unstubAllGlobals();
});
const render = async (node: React.ReactNode) => { await act(async () => root.render(node)); };
const clickTab = async (name: string) => {
  const tab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((t) => t.textContent === name)!;
  await act(async () => tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
};

// ── Language detection matrix ──

test.each([
  ["src/app.ts", "typescript", "code"], ["App.tsx", "tsx", "code"], ["index.js", "javascript", "code"],
  ["view.jsx", "jsx", "code"], ["server.mjs", "javascript", "code"], ["config.cjs", "javascript", "code"],
  ["data.json", "json", "code"], ["tsconfig.json", "jsonc", "code"], ["settings.jsonc", "jsonc", "code"], ["a.json5", "json5", "code"],
  ["ci.yaml", "yaml", "code"], ["compose.yml", "yaml", "code"], ["Cargo.toml", "toml", "code"],
  ["setup.ini", "ini", "code"], [".env", "dotenv", "code"], [".env.local", "dotenv", "code"],
  ["README.md", "markdown", "markdown"], ["page.mdx", "mdx", "markdown"],
  ["index.html", "html", "html"], ["feed.xml", "xml", "code"], ["logo.svg", "xml", "svg"],
  ["site.css", "css", "code"], ["theme.scss", "scss", "code"], ["main.py", "python", "code"],
  ["run.sh", "bash", "code"], ["deploy.bash", "bash", "code"], [".zshrc", "zsh", "code"], ["q.sql", "sql", "code"],
  ["main.go", "go", "code"], ["lib.rs", "rust", "code"], ["Main.java", "java", "code"], ["App.kt", "kotlin", "code"],
  ["View.swift", "swift", "code"], ["x.c", "c", "code"], ["x.cpp", "cpp", "code"], ["x.h", "c", "code"],
  ["index.php", "php", "code"], ["app.rb", "ruby", "code"], ["Dockerfile", "dockerfile", "code"],
  ["Dockerfile.prod", "dockerfile", "code"], ["Makefile", "makefile", "code"], ["data.csv", "csv", "csv"],
  ["data.tsv", "tsv", "tsv"], ["fix.diff", "diff", "code"], ["fix.patch", "diff", "code"], ["server.log", "log", "code"],
  ["schema.graphql", "graphql", "code"], ["schema.prisma", "prisma", "code"], ["init.lua", "lua", "code"],
  ["notes.txt", "text", "code"],
])("%s → %s (%s)", (path, lang, kind) => {
  const d = detectLanguage({ path });
  expect(d.lang).toBe(lang);
  expect(d.kind).toBe(kind);
});

test("MIME type when the name says nothing; the name wins over a generic MIME", () => {
  expect(detectLanguage({ path: "output", mime: "application/json" }).lang).toBe("json");
  expect(detectLanguage({ path: "noext", mime: "text/x-python" }).lang).toBe("python");
  expect(detectLanguage({ mime: "text/csv" }).kind).toBe("csv");
  expect(detectLanguage({ path: "Cargo.toml", mime: "text/plain" }).lang).toBe("toml");
  expect(detectLanguage({ path: "x.svg", mime: "image/svg+xml" }).kind).toBe("svg");
});

test.each([
  ["#!/usr/bin/env python3\nprint(1)", "python"],
  ["#!/usr/bin/env node\nconsole.log(1)", "javascript"],
  ["#!/usr/bin/env -S deno run\nlet a = 1", "typescript"],
  ["#!/bin/bash\necho hi", "bash"],
  ["#!/bin/zsh\necho hi", "zsh"],
  ["#!/usr/bin/env ruby\nputs 1", "ruby"],
  ['{"a": [1, 2]}', "json"],
  ['<?xml version="1.0"?>\n<a/>', "xml"],
  ["<!DOCTYPE html>\n<html></html>", "html"],
  ["diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b", "diff"],
  ["2026-11-28 10:00:01 INFO started\n2026-11-28 10:00:02 WARN slow\n2026-11-28 10:00:03 ERROR boom", "log"],
])("content sniffing %#", (content, lang) => {
  expect(languageFromContent(content)).toBe(lang);
  expect(detectLanguage({ path: "script", content }).lang).toBe(lang);
});

test("plain prose stays plain text; broken JSON is not JSON", () => {
  expect(languageFromContent("Hello there.\nJust some notes.")).toBeUndefined();
  expect(languageFromContent("{ not json")).toBeUndefined();
  expect(detectLanguage({ path: "notes.txt", content: "hello" }).lang).toBe("text");
});

test("files the server types as octet-stream are previewed as code when the name is known", () => {
  expect(previewCategory("application/octet-stream", "Dockerfile")).toBe("code");
  expect(previewCategory("application/octet-stream", "schema.prisma")).toBe("code");
  expect(previewCategory(undefined, "Cargo.toml")).toBe("code");
  expect(previewCategory("application/octet-stream", "archive.zip")).toBe("binary");
  expect(previewCategory("image/png", "a.png")).toBe("image");
});

// ── CSV ──

test("CSV parser: quotes, doubled quotes, newlines in quotes, CRLF, row cap; delimiter guess", () => {
  expect(parseDelimited('a,b\r\n"x, y","say ""hi"""\n"multi\nline",2\n', ",").rows).toEqual([["a", "b"], ["x, y", 'say "hi"'], ["multi\nline", "2"]]);
  const many = parseDelimited("h\n" + "1\n".repeat(10), ",", 5);
  expect(many.rows).toHaveLength(5); expect(many.truncated).toBe(true);
  expect(parseDelimited("a\tb\n1\t2", "\t").rows).toEqual([["a", "b"], ["1", "2"]]);
  expect(guessCsvDelimiter("a;b;c\n1;2;3")).toBe(";");
  expect(guessCsvDelimiter("a,b\n1,2")).toBe(",");
});

// ── Viewer ──

test("highlights with the theme variables, line numbers, wrap toggle and copy", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  await render(<CodeViewer content={"const a = 1;\nconst b = 2;\n"} lang="typescript" langLabel="TypeScript" />);
  expect(highlight).toHaveBeenCalledTimes(1);
  expect(highlight.mock.calls[0]![0]).toEqual(["const a = 1;", "const b = 2;"]);
  const spans = container.querySelectorAll<HTMLSpanElement>('pre span[style*="color"]');
  expect(spans.length).toBe(2);
  for (const s of spans) expect(s.style.color).toBe("var(--code-token-keyword)");
  expect(container.querySelector('[data-line="2"]')?.textContent).toContain("2");
  expect(container.textContent).toContain("TypeScript · 2 lines");

  const wrap = container.querySelector<HTMLButtonElement>('[aria-label="Wrap lines"]')!;
  expect(container.querySelector(".whitespace-pre-wrap")).toBeNull();
  await act(async () => wrap.click());
  expect(wrap.getAttribute("aria-pressed")).toBe("true");
  expect(container.querySelector(".whitespace-pre-wrap")).not.toBeNull();

  const numbers = container.querySelector<HTMLButtonElement>('[aria-label="Line numbers"]')!;
  await act(async () => numbers.click());
  expect(container.querySelector('[data-line="1"] [aria-hidden]')).toBeNull();

  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Copy"]')!.click());
  expect(writeText).toHaveBeenCalledWith("const a = 1;\nconst b = 2;\n");
});

test("plain text is not sent to the highlighter", async () => {
  await render(<CodeViewer content="just text" lang="text" />);
  expect(highlight).not.toHaveBeenCalled();
  expect(container.querySelector("pre")?.textContent).toContain("just text");
});

test("large files open plain, with a Highlight anyway button", async () => {
  const content = "x = 1\n".repeat(LARGE_FILE_LINES + 1);
  await render(<CodeViewer content={content} lang="python" forceStatic />);
  expect(highlight).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Large file: shown without syntax highlighting.");
  const button = [...container.querySelectorAll("button")].find((b) => b.textContent === "Highlight anyway")!;
  await act(async () => button.click());
  expect(highlight).toHaveBeenCalledTimes(1);
  expect(container.textContent).not.toContain("Highlight anyway");
});

test("large by size (bytes) too, and empty files say so", async () => {
  await render(<CodeViewer content={"a".repeat(300 * 1024)} lang="json" forceStatic />);
  expect(highlight).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Highlight anyway");
  await render(<CodeViewer content="" lang="json" />);
  expect(container.textContent).toContain("This file is empty.");
});

test("Markdown renders, with a Source toggle to the highlighted source", async () => {
  await render(<FileContentView content={"# Title\n\nText"} path="README.md" />);
  expect(container.querySelector('[data-testid="markdown"]')?.textContent).toContain("# Title");
  await clickTab("Source");
  expect(container.querySelector('[data-testid="markdown"]')).toBeNull();
  expect(container.querySelector('[data-lang="markdown"] pre')?.textContent).toContain("# Title");
  expect(highlight.mock.lastCall![1]).toBe("markdown");
  await clickTab("Rendered");
  expect(container.querySelector('[data-testid="markdown"]')).not.toBeNull();
});

test("CSV and TSV show a table, with a Source toggle", async () => {
  await render(<FileContentView content={'name,city\n"Rossi, Ada",Roma\nBo,Napoli\n'} path="people.csv" />);
  const table = container.querySelector('table[aria-label="Table preview"]')!;
  expect([...table.querySelectorAll("th")].map((t) => t.textContent)).toEqual(["#", "name", "city"]);
  expect(table.querySelectorAll("tbody tr")).toHaveLength(2);
  expect(table.textContent).toContain("Rossi, Ada");
  await clickTab("Source");
  expect(container.querySelector("table")).toBeNull();
  expect(container.querySelector('[data-lang="csv"] pre')?.textContent).toContain('"Rossi, Ada"');

  await render(<FileContentView key="tsv" content={"a\tb\n1\t2\n"} path="x.tsv" />);
  expect(container.querySelectorAll("table tbody td")).toHaveLength(3);
});

test("SVG shows the image, with a Source toggle to the highlighted XML", async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';
  await render(<FileContentView content={svg} path="logo.svg" mimeType="image/svg+xml" rawUrl="/api/v1/files/read?path=logo.svg" title="logo.svg" />);
  expect(container.querySelector("img")?.getAttribute("src")).toBe("/api/v1/files/read?path=logo.svg");
  await clickTab("Source");
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector('[data-lang="xml"] pre')?.textContent).toContain("<circle");
});

test("HTML previews in a sandboxed frame, with the source next to it", async () => {
  await render(<FileContentView content="<p>hi</p>" path="page.html" />);
  const frame = container.querySelector("iframe")!;
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(frame.getAttribute("srcdoc")).toBe("<p>hi</p>");
  await clickTab("Source");
  expect(container.querySelector('[data-lang="html"] pre')?.textContent).toContain("<p>hi</p>");
});

test("inline text with no language renders as Markdown; a truncated file says so", async () => {
  await render(<FileContentView content="**done**" path="Summary" fallbackMarkdown />);
  expect(container.querySelector('[data-testid="markdown"]')).not.toBeNull();
  await render(<FileContentView key="t" content="x = 1" path="a.py" truncated />);
  expect(container.textContent).toContain("Only the beginning of this file is shown.");
});

test("the Files preview dialog shows a highlighted file (lazy viewer), even one typed octet-stream", async () => {
  const { FilePreviewDialog } = await import("../src/components/shared/file-preview");
  await render(
    <FilePreviewDialog
      preview={{ item: { label: "Cargo.toml", path: "Cargo.toml", mimeType: "application/octet-stream" }, content: "[package]\nname = \"x\"\n", loading: false }}
      onClose={() => {}}
    />,
  );
  await act(async () => { await vi.dynamicImportSettled(); });
  const viewer = document.body.querySelector('[data-lang="toml"]');
  expect(viewer).not.toBeNull();
  expect(viewer!.textContent).toContain("TOML · 2 lines");
  expect(highlight.mock.lastCall![1]).toBe("toml");
});

// ── Loading ──

let preview: ReturnType<typeof useFilePreview>;
function Harness() {
  const value = useFilePreview();
  useEffect(() => { preview = value; });
  return null;
}

test("text files are fetched without the 500-line cap; truncated is kept", async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { content: "a", truncated: true } })));
  vi.stubGlobal("fetch", fetchMock);
  await render(<Harness />);
  await act(async () => preview.openPreview({ path: "src/a.ts", label: "a.ts" }));
  expect(fetchMock.mock.calls[0]![0]).toContain("/files/preview?path=src%2Fa.ts&maxLines=100000");
  expect(preview.previewState).toMatchObject({ content: "a", truncated: true, loading: false });
});

test("SVG files fetch their source; unknown octet-stream names are not fetched", async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response("<svg/>"));
  vi.stubGlobal("fetch", fetchMock);
  await render(<Harness />);
  await act(async () => preview.openPreview({ path: "logo.svg", label: "logo.svg", mimeType: "image/svg+xml" }));
  expect(fetchMock.mock.calls[0]![0]).toContain("/files/read?path=logo.svg");
  expect(preview.previewState?.content).toBe("<svg/>");
  await act(async () => preview.openPreview({ path: "blob.bin", label: "blob.bin", mimeType: "application/octet-stream" }));
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
