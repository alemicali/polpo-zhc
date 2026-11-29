import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Virtuoso } from "react-virtuoso";
import { Check, Copy, Hash, Loader2, WrapText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { highlightLines, type CodeToken } from "./code-highlighter";
import { isLargeFile, splitLines, VIRTUALIZE_LINES } from "./code-lines";

const STYLE_CLASSES: Array<[number, string]> = [[1, "italic"], [2, "font-bold"], [4, "underline"], [8, "line-through"]];

const Line = memo(function Line({ text, tokens }: { text: string; tokens?: CodeToken[] }) {
  if (!tokens) return <>{text || " "}</>;
  if (tokens.length === 0) return <> </>;
  return (
    <>
      {tokens.map((t, i) => (
        <span
          key={i}
          style={t.color ? { color: t.color } : undefined}
          className={t.fontStyle ? cn(STYLE_CLASSES.filter(([bit]) => t.fontStyle! & bit).map(([, c]) => c)) : undefined}
        >
          {t.content}
        </span>
      ))}
    </>
  );
});

const Row = memo(function Row({ index, text, tokens, lineNumbers, gutter, wrap }: { index: number; text: string; tokens?: CodeToken[]; lineNumbers: boolean; gutter: string; wrap: boolean }) {
  return (
    <div className={cn("flex", !wrap && "min-w-max")} data-line={index + 1}>
      {lineNumbers && (
        <span
          aria-hidden
          className="sticky left-0 shrink-0 select-none border-r border-border/40 bg-card pr-3 pl-4 text-right text-muted-foreground/60"
          style={{ width: gutter }}
        >
          {index + 1}
        </span>
      )}
      <span className={cn("pr-4 pl-3", wrap ? "min-w-0 flex-1 whitespace-pre-wrap break-all" : "whitespace-pre")}>
        <Line text={text} tokens={tokens} />
      </span>
    </div>
  );
});

/** Tokens per line, filled chunk by chunk; `for` / `lang` tie them to the lines they belong to. */
interface Highlighted {
  for: string[] | null;
  lang: string;
  tokens: Array<CodeToken[] | undefined>;
  result?: "done" | "plain";
}

export interface CodeViewerProps {
  content: string;
  /** Shiki language id ("text" for plain text). */
  lang: string;
  /** Toolbar label for the language. */
  langLabel?: string;
  /** Rendered at the start of the toolbar (e.g. a Rendered / Source switch). */
  leading?: ReactNode;
  /** A note under the toolbar (e.g. "only the first 512 KB are shown"). */
  notice?: ReactNode;
  className?: string;
  /** Render every line (no virtualization), for tests and small embeds. */
  forceStatic?: boolean;
}

/**
 * Highlighted source with line numbers, soft-wrap and copy. Large files open plain and virtualized
 * with a "Highlight anyway" button; highlighting runs in chunks so the page stays responsive.
 */
export function CodeViewer({ content, lang, langLabel, leading, notice, className, forceStatic }: CodeViewerProps) {
  const lines = useMemo(() => splitLines(content), [content]);
  const large = isLargeFile(content, lines.length);
  const [wrap, setWrap] = useState(false);
  const [lineNumbers, setLineNumbers] = useState(true);
  const [forced, setForced] = useState(false);
  const [copied, setCopied] = useState(false);
  const [highlighted, setHighlighted] = useState<Highlighted>({ for: null, lang, tokens: [] });
  const enabled = lang !== "text" && (!large || forced);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const update = (fn: (tokens: Array<CodeToken[] | undefined>) => Partial<Highlighted>) => setHighlighted((prev) => {
      const tokens = prev.for === lines && prev.lang === lang ? prev.tokens.slice() : [];
      return { for: lines, lang, tokens, ...fn(tokens) };
    });
    highlightLines(lines, lang, (start, chunk) => {
      if (controller.signal.aborted) return;
      update((tokens) => { for (let i = 0; i < chunk.length; i++) tokens[start + i] = chunk[i]; return {}; });
    }, controller.signal)
      .then((ok) => { if (!controller.signal.aborted) update(() => ({ result: ok ? "done" : "plain" })); })
      .catch(() => { if (!controller.signal.aborted) update(() => ({ result: "plain" })); });
    return () => controller.abort();
  }, [lines, lang, enabled]);

  const current = enabled && highlighted.for === lines && highlighted.lang === lang;
  const status = !enabled ? "plain" : current && highlighted.result ? highlighted.result : "highlighting";

  const copy = useCallback(() => {
    void navigator.clipboard?.writeText(content).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  }, [content]);

  const gutter = `${String(lines.length).length + 3}ch`;
  const virtual = !forceStatic && lines.length > VIRTUALIZE_LINES;
  const tokens = current ? highlighted.tokens : [];
  const renderRow = (i: number) => (
    <Row index={i} text={lines[i]!} tokens={tokens[i]} lineNumbers={lineNumbers} gutter={gutter} wrap={wrap} />
  );

  return (
    <div className={cn("flex h-full min-h-0 flex-col", className)} data-lang={lang} data-highlight={status}>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/40 px-4 py-1.5">
        {leading}
        <span className="text-xs text-muted-foreground">
          {langLabel ?? lang} · {lines.length.toLocaleString()} {lines.length === 1 ? "line" : "lines"}
        </span>
        {status === "highlighting" && <Loader2 aria-label="Highlighting" className="h-3 w-3 animate-spin text-muted-foreground" />}
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant={wrap ? "secondary" : "ghost"} size="icon" className="h-7 w-7"
            aria-pressed={wrap} title={wrap ? "Don't wrap lines" : "Wrap lines"} aria-label="Wrap lines"
            onClick={() => setWrap((w) => !w)}
          >
            <WrapText className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant={lineNumbers ? "secondary" : "ghost"} size="icon" className="h-7 w-7"
            aria-pressed={lineNumbers} title={lineNumbers ? "Hide line numbers" : "Show line numbers"} aria-label="Line numbers"
            onClick={() => setLineNumbers((n) => !n)}
          >
            <Hash className="h-3.5 w-3.5" />
          </Button>
          <Button variant="ghost" size="icon" className="h-7 w-7" title="Copy" aria-label="Copy" onClick={copy}>
            {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
          </Button>
        </div>
      </div>
      {notice}
      {large && !forced && lang !== "text" && (
        <div role="status" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/40 bg-muted/30 px-4 py-1.5 text-xs text-muted-foreground">
          <span>Large file: shown without syntax highlighting.</span>
          <Button variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={() => setForced(true)}>Highlight anyway</Button>
        </div>
      )}
      {lines.length === 1 && lines[0] === "" ? (
        <p role="status" className="p-6 text-sm text-muted-foreground">This file is empty.</p>
      ) : virtual ? (
        <Virtuoso
          className="min-h-0 flex-1 bg-card font-mono text-xs leading-relaxed sm:text-sm"
          style={{ color: "var(--code-foreground)" }}
          totalCount={lines.length}
          itemContent={renderRow}
          increaseViewportBy={400}
        />
      ) : (
        <pre
          aria-label="File source"
          className="min-h-0 flex-1 overflow-auto bg-card py-2 font-mono text-xs leading-relaxed sm:text-sm"
          style={{ color: "var(--code-foreground)" }}
        >
          <code className={cn("block", !wrap && "min-w-max")}>{lines.map((_, i) => <Row key={i} {...{ index: i, text: lines[i]!, tokens: tokens[i], lineNumbers, gutter, wrap }} />)}</code>
        </pre>
      )}
    </div>
  );
}
