/**
 * Syntax highlighting for the file viewer, with Shiki (already in the bundle through Streamdown's
 * code plugin: same version, same lazily loaded grammar chunks and Oniguruma WASM).
 *
 * - Fine-grained: shiki/core + the Oniguruma engine; each grammar is a dynamic import loaded the
 *   first time a file of that language is opened. Nothing of this is in the main bundle.
 * - Theme: one "css-variables" theme whose colours are var(--code-…) (index.css maps them to the
 *   design tokens), so highlighting follows light / dark and every configurable look.
 * - Never blocks the main thread for long: the file is tokenized in chunks of lines, carrying the
 *   grammar state across chunks, yielding to the browser between chunks, and can be cancelled.
 */
import type { HighlighterCore, ThemedToken, ThemeRegistration } from "shiki/core";

/** The CSS custom property prefix of the theme's colours (index.css defines --code-…). */
export const CODE_VAR_PREFIX = "--code-";
export const CODE_THEME_NAME = "polpo-tokens";

/** Lines tokenized per chunk before yielding to the browser. */
const CHUNK_LINES = 400;

export interface CodeToken {
  content: string;
  /** A var(--code-…) reference, or undefined for the default foreground. */
  color?: string;
  /** Shiki font style bit flags: 1 italic, 2 bold, 4 underline, 8 strikethrough. */
  fontStyle?: number;
}

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadingLangs = new Map<string, Promise<boolean>>();

/** The theme: Shiki's css-variables theme with our prefix, plus log levels and Markdown headings. */
export async function buildCodeTheme(): Promise<ThemeRegistration> {
  const { createCssVariablesTheme } = await import("shiki/core");
  const theme = createCssVariablesTheme({ name: CODE_THEME_NAME, variablePrefix: CODE_VAR_PREFIX, fontStyle: true }) as ThemeRegistration;
  const v = (name: string) => `var(${CODE_VAR_PREFIX}${name})`;
  theme.tokenColors = [
    ...(theme.tokenColors ?? []),
    { scope: ["markup.heading", "entity.name.section"], settings: { foreground: v("token-keyword"), fontStyle: "bold" } },
    { scope: ["log.error", "log.exceptiontype", "log.exception"], settings: { foreground: v("log-error") } },
    { scope: ["log.warning"], settings: { foreground: v("log-warning") } },
    { scope: ["log.info"], settings: { foreground: v("log-info") } },
    { scope: ["log.debug", "log.verbose"], settings: { foreground: v("log-debug") } },
    { scope: ["log.date"], settings: { foreground: v("log-date") } },
  ];
  return theme;
}

function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      const [{ createHighlighterCore }, { createOnigurumaEngine }, theme] = await Promise.all([
        import("shiki/core"),
        import("shiki/engine/oniguruma"),
        buildCodeTheme(),
      ]);
      return createHighlighterCore({ themes: [theme], langs: [], engine: createOnigurumaEngine(import("shiki/wasm")) });
    })();
    highlighterPromise.catch(() => { highlighterPromise = null; });
  }
  return highlighterPromise;
}

/** Load a grammar on demand; false when Shiki has no grammar for it (shown as plain text). */
async function ensureLanguage(highlighter: HighlighterCore, lang: string): Promise<boolean> {
  if (lang === "text") return false;
  if (highlighter.getLoadedLanguages().includes(lang)) return true;
  let pending = loadingLangs.get(lang);
  if (!pending) {
    pending = (async () => {
      const { bundledLanguages } = await import("shiki/langs");
      const loader = (bundledLanguages as Record<string, (() => Promise<{ default: unknown }>) | undefined>)[lang];
      if (!loader) return false;
      const mod = await loader();
      await highlighter.loadLanguage(mod.default as Parameters<HighlighterCore["loadLanguage"]>[0]);
      return true;
    })().catch(() => false);
    loadingLangs.set(lang, pending);
  }
  return pending;
}

const yieldToBrowser = () => new Promise<void>((resolve) => {
  const s = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (s?.yield) s.yield().then(resolve, resolve);
  else setTimeout(resolve, 0);
});

function toLine(tokens: ThemedToken[]): CodeToken[] {
  return tokens.map((t) => ({ content: t.content, color: t.color, fontStyle: t.fontStyle && t.fontStyle > 0 ? t.fontStyle : undefined }));
}

/**
 * Tokenize `lines` progressively. `onChunk(startLine, tokensPerLine)` is called for each chunk;
 * resolves with false when the language has no grammar, true when done. Stops when `signal` aborts.
 */
export async function highlightLines(
  lines: string[],
  lang: string,
  onChunk: (start: number, tokens: CodeToken[][]) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  const highlighter = await getHighlighter();
  if (signal?.aborted) return false;
  if (!(await ensureLanguage(highlighter, lang))) return false;
  let grammarState: ReturnType<HighlighterCore["getLastGrammarState"]> | undefined;
  for (let start = 0; start < lines.length; start += CHUNK_LINES) {
    if (signal?.aborted) return false;
    const chunk = lines.slice(start, start + CHUNK_LINES).join("\n");
    const result = highlighter.codeToTokens(chunk, { lang, theme: CODE_THEME_NAME, grammarState });
    grammarState = result.grammarState ?? highlighter.getLastGrammarState(chunk, { lang, theme: CODE_THEME_NAME, grammarState });
    onChunk(start, result.tokens.map(toLine));
    if (start + CHUNK_LINES < lines.length) await yieldToBrowser();
  }
  return true;
}
