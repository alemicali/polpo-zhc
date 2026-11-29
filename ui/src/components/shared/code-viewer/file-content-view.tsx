import { useMemo, useState, type ReactNode } from "react";
import { MessageResponse } from "@/components/ai-elements/message";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CodeViewer } from "./code-viewer";
import { detectLanguage, type DetectedLanguage } from "./code-language";
import { guessCsvDelimiter, parseDelimited } from "./csv";

const TABLE_MAX_ROWS = 2000;
/** Markdown above this size opens on Source (rendering would be slow). */
const MARKDOWN_RENDER_MAX = 512 * 1024;

export interface FileContentViewProps {
  content: string;
  /** File path or name, for the language. */
  path?: string;
  mimeType?: string;
  /** Force a language (e.g. "json" for inline JSON data). */
  lang?: string;
  /** Render as Markdown when no language is detected (an agent's inline text output). */
  fallbackMarkdown?: boolean;
  /** URL of the raw file, for the HTML / SVG preview. */
  rawUrl?: string;
  /** The server sent only the beginning of the file. */
  truncated?: boolean;
  title?: string;
}

function ModeSwitch({ rendered }: { rendered: string }) {
  return (
    <TabsList aria-label="View" className="h-7">
      <TabsTrigger value="rendered" className="px-2 text-xs">{rendered}</TabsTrigger>
      <TabsTrigger value="source" className="px-2 text-xs">Source</TabsTrigger>
    </TabsList>
  );
}

function RenderedBar({ rendered, children }: { rendered: string; children?: ReactNode }) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/40 px-4 py-1.5">
      <ModeSwitch rendered={rendered} />
      {children && <span className="text-xs text-muted-foreground">{children}</span>}
    </div>
  );
}

function CsvTable({ content, delimiter }: { content: string; delimiter: "," | "\t" | ";" }) {
  const { rows, truncated } = useMemo(() => parseDelimited(content, delimiter, TABLE_MAX_ROWS + 1), [content, delimiter]);
  const [header, ...body] = rows;
  const shown = body.slice(0, TABLE_MAX_ROWS);
  const more = truncated || body.length > TABLE_MAX_ROWS;
  if (!header) return <p role="status" className="p-6 text-sm text-muted-foreground">This file is empty.</p>;
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <table aria-label="Table preview" className="w-max min-w-full border-collapse text-xs">
        <thead className="sticky top-0 bg-muted">
          <tr>
            <th className="border-b border-border/60 px-2 py-1.5 text-right font-normal text-muted-foreground">#</th>
            {header.map((h, i) => <th key={i} className="border-b border-border/60 px-3 py-1.5 text-left font-semibold whitespace-nowrap">{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {shown.map((r, i) => (
            <tr key={i} className="border-b border-border/30 hover:bg-muted/40">
              <td className="px-2 py-1 text-right text-muted-foreground/70 tabular-nums">{i + 1}</td>
              {header.map((_, j) => <td key={j} className="max-w-96 truncate px-3 py-1 align-top" title={r[j]}>{r[j] ?? ""}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {more && <p role="status" className="p-3 text-xs text-muted-foreground">Showing the first {TABLE_MAX_ROWS.toLocaleString()} rows. Open Source or download the file for the rest.</p>}
    </div>
  );
}

function svgDataUrl(content: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`;
}

/** What the viewer shows for a detected language: the rendered tab's name, or none (source only). */
function renderedLabel(kind: DetectedLanguage["kind"]): string | null {
  switch (kind) {
    case "markdown": return "Rendered";
    case "csv": case "tsv": return "Table";
    case "svg": case "html": return "Preview";
    default: return null;
  }
}

/**
 * A text file's content: highlighted source for code, and a rendered view with a Source switch for
 * Markdown (rendered), CSV / TSV (table), SVG (image) and HTML (sandboxed page).
 */
export function FileContentView({ content, path, mimeType, lang: forcedLang, fallbackMarkdown, rawUrl, truncated, title }: FileContentViewProps) {
  const detected = useMemo<DetectedLanguage>(() => {
    if (forcedLang) return { lang: forcedLang, kind: "code", label: forcedLang.toUpperCase() };
    const d = detectLanguage({ path, mime: mimeType, content });
    return d.lang === "text" && fallbackMarkdown ? { lang: "markdown", kind: "markdown", label: "Markdown" } : d;
  }, [path, mimeType, content, forcedLang, fallbackMarkdown]);
  const rendered = renderedLabel(detected.kind);
  const tooBigToRender = detected.kind === "markdown" && content.length > MARKDOWN_RENDER_MAX;
  const [mode, setMode] = useState<"rendered" | "source">(rendered && !tooBigToRender ? "rendered" : "source");

  const notice = truncated ? (
    <div role="status" className="shrink-0 border-b border-border/40 bg-warning/10 px-4 py-1.5 text-xs text-muted-foreground">
      Only the beginning of this file is shown. Download it for the full content.
    </div>
  ) : null;

  const source = (
    <CodeViewer
      content={content}
      lang={detected.lang}
      langLabel={detected.label}
      leading={rendered ? <ModeSwitch rendered={rendered} /> : undefined}
      notice={notice}
    />
  );
  if (!rendered) return source;

  return (
    <Tabs value={mode} onValueChange={(v) => setMode(v as "rendered" | "source")} className="flex h-full min-h-0 flex-col gap-0" data-kind={detected.kind}>
      <TabsContent value="rendered" className="m-0 flex min-h-0 flex-1 flex-col">
        {detected.kind === "markdown" && (
          <>
            <RenderedBar rendered={rendered}>{detected.label}</RenderedBar>
            {notice}
            <div className="min-h-0 flex-1 overflow-auto p-6">
              <MessageResponse mode="static" className="text-sm">{content}</MessageResponse>
            </div>
          </>
        )}
        {(detected.kind === "csv" || detected.kind === "tsv") && (
          <>
            <RenderedBar rendered={rendered}>{detected.label}</RenderedBar>
            {notice}
            <CsvTable content={content} delimiter={detected.kind === "tsv" ? "\t" : guessCsvDelimiter(content)} />
          </>
        )}
        {detected.kind === "svg" && (
          <>
            <RenderedBar rendered={rendered}>SVG</RenderedBar>
            <div className="flex min-h-0 flex-1 items-center justify-center bg-muted/20 p-4">
              <img src={rawUrl ?? svgDataUrl(content)} alt={title ?? "SVG preview"} className="max-h-full max-w-full object-contain" />
            </div>
          </>
        )}
        {detected.kind === "html" && (
          <>
            <RenderedBar rendered={rendered}>HTML</RenderedBar>
            {rawUrl ? (
              <iframe src={rawUrl} className="min-h-0 w-full flex-1 border-0" title={title ?? "HTML preview"} sandbox="allow-same-origin allow-scripts allow-popups allow-forms" />
            ) : (
              <iframe srcDoc={content} className="min-h-0 w-full flex-1 border-0" title={title ?? "HTML preview"} sandbox="" />
            )}
          </>
        )}
      </TabsContent>
      <TabsContent value="source" className="m-0 flex min-h-0 flex-1 flex-col">
        {source}
      </TabsContent>
    </Tabs>
  );
}
