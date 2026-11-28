// @vitest-environment node
/**
 * The file viewer's highlighting takes every colour from the theme: Shiki's tokens carry
 * var(--code-…) only, and index.css defines each of those variables from the look's tokens.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { buildCodeTheme, CODE_VAR_PREFIX, highlightLines, type CodeToken } from "../src/components/shared/code-viewer/code-highlighter";

const css = readFileSync(fileURLToPath(new URL("../src/index.css", import.meta.url)), "utf8");
const defined = (name: string) => new RegExp(`^\\s*${name.replace(/[-]/g, "\\-")}:\\s*(var\\(--|color-mix\\(|transparent)`, "m").test(css);

test("the theme uses only CSS variables, each defined in index.css from the look's tokens", async () => {
  const theme = await buildCodeTheme();
  const colors = [
    ...Object.values(theme.colors ?? {}),
    ...(theme.tokenColors ?? []).map((t) => t.settings.foreground).filter((c): c is string => !!c),
  ];
  expect(colors.length).toBeGreaterThan(20);
  for (const c of colors) {
    expect(c).toMatch(new RegExp(`^var\\(${CODE_VAR_PREFIX}[a-z-]+\\)$`));
    expect(defined(c.slice(4, -1)), `${c} defined in index.css`).toBe(true);
  }
});

test("real highlighting: tokens carry theme variables; grammar state crosses chunks", async () => {
  const lines = ["const greeting = `hello", ...Array.from({ length: 450 }, () => "still in the template"), "` + 1;", "// done"];
  const out: CodeToken[][] = [];
  let chunks = 0;
  const ok = await highlightLines(lines, "typescript", (start, tokens) => { chunks++; tokens.forEach((t, i) => { out[start + i] = t; }); });
  expect(ok).toBe(true);
  expect(chunks).toBe(2);
  expect(out).toHaveLength(lines.length);
  const all = out.flat();
  for (const t of all) if (t.color) expect(t.color.startsWith(`var(${CODE_VAR_PREFIX}`)).toBe(true);
  const keyword = out[0]!.find((t) => t.content === "const");
  expect(keyword?.color).toBe("var(--code-token-keyword)");
  // line 420 is in the second chunk and still inside the template string
  expect(out[420]!.some((t) => t.color === "var(--code-token-string-expression)")).toBe(true);
  expect(out[lines.length - 1]!.find((t) => t.content.includes("done"))?.color).toBe("var(--code-token-comment)");
}, 30_000);

test("log levels and unknown languages", async () => {
  const out: CodeToken[][] = [];
  await highlightLines(["2026-11-28 10:00:00 ERROR boom"], "log", (s, t) => { out[s] = t[0]!; });
  expect(out[0]!.find((t) => t.content === "ERROR")?.color).toBe("var(--code-log-error)");
  expect(await highlightLines(["x"], "no-such-language", () => {})).toBe(false);
}, 30_000);
