/**
 * The supporting material of an approval: the task's outcomes, grouped by kind and shown inline —
 * images as thumbnails (click: the preview dialog as a lightbox), SVG drawn through <img> (scripts
 * in an SVG never run there), CSV as a small sortable table with download, markdown rendered, PDF
 * and other files as chips with size and type. Files are read through the files API only.
 */
import { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, Download, Eye, File, FileJson, FileSpreadsheet, FileText, Globe, Image as ImageIcon, Link2, Loader2 } from "lucide-react";
import type { ApprovalAttachment } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { MessageResponse } from "@/components/ai-elements/message";
import { JsonBlock } from "@/components/json-block";
import { FilePreviewDialog } from "@/components/shared/file-preview";
import { fileReadUrl, filePreviewUrl, type FilePreviewItem } from "@/components/shared/file-preview-utils";
import { useFilePreview } from "@/components/shared/use-file-preview";
import { attachmentGroups, formatBytes, parseCsv, sortRows } from "@/lib/approvals";
import { cn } from "@/lib/utils";

/** Rows of a CSV shown before "Show more"; at most CSV_MAX_ROWS in all. */
const CSV_PREVIEW_ROWS = 8;
const CSV_MAX_ROWS = 50;
/** A CSV larger than this is not fetched for the preview: download only. */
const CSV_MAX_BYTES = 5 * 1024 * 1024;

function previewItem(a: ApprovalAttachment): FilePreviewItem {
  return {
    label: a.label,
    path: a.path,
    url: a.url,
    mimeType: a.mimeType ?? (a.kind === "svg" ? "image/svg+xml" : a.kind === "csv" ? "text/csv" : a.kind === "markdown" ? "text/markdown" : a.kind === "pdf" ? "application/pdf" : undefined),
    size: a.size,
    text: a.text,
    data: a.data,
    type: a.kind === "json" ? "json" : undefined,
  };
}

function KindIcon({ kind, className }: { kind: ApprovalAttachment["kind"]; className?: string }) {
  switch (kind) {
    case "image": case "svg": return <ImageIcon className={className} aria-hidden />;
    case "csv": return <FileSpreadsheet className={className} aria-hidden />;
    case "markdown": case "text": case "pdf": return <FileText className={className} aria-hidden />;
    case "json": return <FileJson className={className} aria-hidden />;
    case "html": return <Globe className={className} aria-hidden />;
    case "url": return <Link2 className={className} aria-hidden />;
    default: return <File className={className} aria-hidden />;
  }
}

function typeLabel(a: ApprovalAttachment): string {
  const ext = a.fileName?.includes(".") ? a.fileName.split(".").pop()!.toUpperCase() : undefined;
  return ext ?? a.kind.toUpperCase();
}

/** A file as a chip: icon, label, type and size, preview and download. */
function FileChip({ a, onPreview }: { a: ApprovalAttachment; onPreview?: () => void }) {
  const size = formatBytes(a.size);
  const download = a.path ? fileReadUrl(a.path, true) : undefined;
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-control border border-border/50 bg-muted/20 px-2.5 py-1.5" data-testid="approval-file-chip">
      <KindIcon kind={a.kind} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      {onPreview ? (
        <button type="button" className="min-w-0 truncate text-left text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-xs" onClick={onPreview} title={`Preview ${a.label}`}>
          {a.label}
        </button>
      ) : a.url ? (
        <a href={a.url} target="_blank" rel="noopener noreferrer" className="min-w-0 truncate text-xs font-medium text-primary hover:underline">{a.label}</a>
      ) : (
        <span className="min-w-0 truncate text-xs font-medium">{a.label}</span>
      )}
      <span className="shrink-0 text-micro text-muted-foreground">{typeLabel(a)}{size ? ` · ${size}` : ""}</span>
      {download && (
        <Button variant="ghost" size="icon" className="ml-auto h-6 w-6 shrink-0" asChild>
          <a href={download} download aria-label={`Download ${a.label}`} title="Download">
            <Download className="h-3 w-3" />
          </a>
        </Button>
      )}
    </div>
  );
}

/** A picture (raster or SVG) as a thumbnail: click or Enter opens it large. */
function Thumbnail({ a, onOpen, className }: { a: ApprovalAttachment; onOpen: () => void; className?: string }) {
  const src = a.path ? fileReadUrl(a.path) : a.url;
  const [broken, setBroken] = useState(false);
  if (!src || broken) return <FileChip a={a} onPreview={onOpen} />;
  return (
    <figure className={cn("group min-w-0", className)}>
      <button
        type="button"
        onClick={onOpen}
        className="block w-full overflow-hidden rounded-control border border-border/50 bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Open ${a.label}`}
        title={a.label}
      >
        <img
          src={src}
          alt={a.label}
          loading="lazy"
          className={cn("h-32 w-full object-contain transition-opacity group-hover:opacity-90", a.kind === "svg" && "p-2")}
          onError={() => setBroken(true)}
        />
      </button>
      <figcaption className="mt-1 flex items-center gap-1.5 text-micro text-muted-foreground">
        <span className="min-w-0 truncate">{a.label}</span>
        {a.path && (
          <a href={fileReadUrl(a.path, true)} download className="ml-auto shrink-0 hover:text-foreground" aria-label={`Download ${a.label}`} title="Download">
            <Download className="h-3 w-3" />
          </a>
        )}
      </figcaption>
    </figure>
  );
}

/** Text of a file through the files API (read endpoint for CSV, preview endpoint for markdown). */
function useFileText(a: ApprovalAttachment, mode: "read" | "preview", enabled = true): { text?: string; error?: string; loading: boolean } {
  // The answer is kept with the url it answers: a new url is loading until its own answer arrives.
  const url = enabled && a.path ? (mode === "read" ? fileReadUrl(a.path) : filePreviewUrl(a.path)) : undefined;
  const [state, setState] = useState<{ url?: string; text?: string; error?: string }>({});
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    fetch(url, { signal: controller.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        if (mode === "read") return r.text();
        const json = await r.json() as { ok?: boolean; data?: { content?: string }; error?: string };
        if (json.ok && typeof json.data?.content === "string") return json.data.content;
        throw new Error(json.error || "Preview not available");
      })
      .then((text) => setState({ url, text }))
      .catch((e: unknown) => { if (!controller.signal.aborted) setState({ url, error: e instanceof Error ? e.message : "Could not load" }); });
    return () => controller.abort();
  }, [url, mode]);
  if (!url) return { loading: false };
  if (state.url !== url) return { loading: true };
  return { text: state.text, error: state.error, loading: false };
}

/** A CSV as a small sortable table (first rows), with download and "Show more". */
export function CsvPreview({ a, onOpen }: { a: ApprovalAttachment; onOpen: () => void }) {
  const tooBig = (a.size ?? 0) > CSV_MAX_BYTES;
  const { text, error, loading } = useFileText(a, "read", !tooBig);
  const parsed = useMemo(() => (text != null ? parseCsv(text, CSV_MAX_ROWS) : undefined), [text]);
  const [sort, setSort] = useState<{ col: number; dir: "asc" | "desc" } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const rows = useMemo(() => {
    if (!parsed) return [];
    return sort ? sortRows(parsed.rows, sort.col, sort.dir) : parsed.rows;
  }, [parsed, sort]);
  const shown = expanded ? rows : rows.slice(0, CSV_PREVIEW_ROWS);

  return (
    <div className="min-w-0 overflow-hidden rounded-control border border-border/50" data-testid="approval-csv">
      <div className="flex items-center gap-2 bg-muted/20 px-2.5 py-1.5">
        <FileSpreadsheet className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <button type="button" onClick={onOpen} className="min-w-0 truncate text-left text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-xs">{a.label}</button>
        <span className="shrink-0 text-micro text-muted-foreground">
          CSV{formatBytes(a.size) ? ` · ${formatBytes(a.size)}` : ""}{parsed ? ` · ${parsed.rows.length}${parsed.truncated ? "+" : ""} rows` : ""}
        </span>
        {a.path && (
          <Button variant="ghost" size="icon" className="ml-auto h-6 w-6 shrink-0" asChild>
            <a href={fileReadUrl(a.path, true)} download aria-label={`Download ${a.label}`} title="Download">
              <Download className="h-3 w-3" />
            </a>
          </Button>
        )}
      </div>
      {tooBig ? (
        <p className="px-2.5 py-2 text-micro text-muted-foreground">Too large to preview: download it.</p>
      ) : loading ? (
        <div className="flex items-center gap-2 px-2.5 py-2 text-micro text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" /> Loading…</div>
      ) : error || !parsed ? (
        <p className="px-2.5 py-2 text-micro text-muted-foreground">Preview not available{error ? ` (${error})` : ""}.</p>
      ) : (
        <>
          <div className="max-h-72 overflow-auto">
            <table className="w-full border-collapse text-micro">
              <thead className="sticky top-0 bg-card">
                <tr>
                  {parsed.header.map((h, i) => {
                    const active = sort?.col === i;
                    return (
                      <th key={i} scope="col" aria-sort={active ? (sort!.dir === "asc" ? "ascending" : "descending") : "none"} className="border-b border-border/50 px-2 py-1 text-left font-semibold whitespace-nowrap">
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-xs"
                          onClick={() => setSort((s) => (s?.col === i ? { col: i, dir: s.dir === "asc" ? "desc" : "asc" } : { col: i, dir: "asc" }))}
                        >
                          {h || `#${i + 1}`}
                          {active && (sort!.dir === "asc" ? <ArrowUp className="h-2.5 w-2.5" /> : <ArrowDown className="h-2.5 w-2.5" />)}
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {shown.map((r, ri) => (
                  <tr key={ri} className="odd:bg-muted/10">
                    {parsed.header.map((_, ci) => (
                      <td key={ci} className="max-w-64 truncate border-b border-border/20 px-2 py-1 align-top" title={r[ci]}>{r[ci]}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rows.length > CSV_PREVIEW_ROWS && (
            <button type="button" className="w-full border-t border-border/30 px-2.5 py-1 text-left text-micro text-muted-foreground hover:text-foreground" onClick={() => setExpanded((e) => !e)}>
              {expanded ? "Show fewer rows" : `Show ${rows.length - CSV_PREVIEW_ROWS} more rows${parsed.truncated ? " (download for all)" : ""}`}
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** A markdown file (or a text outcome) rendered, folded past a few lines. */
function MarkdownBlock({ a, onOpen }: { a: ApprovalAttachment; onOpen: () => void }) {
  const { text, error, loading } = useFileText(a, "preview", a.text == null && !!a.path);
  const body = a.text ?? text;
  return (
    <Collapsible className="min-w-0 overflow-hidden rounded-control border border-border/50" data-testid="approval-markdown">
      <div className="flex items-center gap-2 bg-muted/20 px-2.5 py-1.5">
        <KindIcon kind={a.kind} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate text-xs font-medium">{a.label}</span>
        <span className="shrink-0 text-micro text-muted-foreground">{a.kind === "text" ? "Note" : typeLabel(a)}{formatBytes(a.size) ? ` · ${formatBytes(a.size)}` : ""}</span>
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {a.path && (
            <Button variant="ghost" size="icon" className="h-6 w-6" onClick={onOpen} aria-label={`Open ${a.label}`} title="Open">
              <Eye className="h-3 w-3" />
            </Button>
          )}
          {a.path && (
            <Button variant="ghost" size="icon" className="h-6 w-6" asChild>
              <a href={fileReadUrl(a.path, true)} download aria-label={`Download ${a.label}`} title="Download"><Download className="h-3 w-3" /></a>
            </Button>
          )}
          <CollapsibleTrigger asChild>
            <Button variant="ghost" size="icon" className="group h-6 w-6" aria-label={`Show all of ${a.label}`}>
              <ChevronDown className="h-3 w-3 transition-transform group-data-[state=open]:rotate-180" />
            </Button>
          </CollapsibleTrigger>
        </div>
      </div>
      <div className="px-3 py-2">
        {loading ? (
          <div className="flex items-center gap-2 text-micro text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" /> Loading…</div>
        ) : body ? (
          <>
            <CollapsibleContent forceMount className="data-[state=closed]:max-h-40 data-[state=closed]:overflow-hidden data-[state=closed]:[mask-image:linear-gradient(to_bottom,var(--foreground)_60%,transparent)]">
              <MessageResponse mode="static" className="text-sm">{body}</MessageResponse>
            </CollapsibleContent>
          </>
        ) : (
          <p className="text-micro text-muted-foreground">Preview not available{error ? ` (${error})` : ""}.</p>
        )}
      </div>
    </Collapsible>
  );
}

export function ApprovalAttachments({ attachments }: { attachments: readonly ApprovalAttachment[] }) {
  const { previewState, openPreview, closePreview } = useFilePreview();
  const groups = useMemo(() => attachmentGroups(attachments), [attachments]);
  if (!groups.length) return null;
  const open = (a: ApprovalAttachment) => { void openPreview(previewItem(a)); };

  return (
    <div className="space-y-3">
      {groups.map((g) => (
        <section key={g.kind} aria-label={g.label} data-kind={g.kind} className="space-y-1.5">
          <h4 className="flex items-center gap-1.5 text-label text-muted-foreground">
            {g.label}
            <Badge variant="secondary" className="text-micro px-1.5 py-0">{g.items.length}</Badge>
          </h4>
          {g.kind === "image" || g.kind === "svg" ? (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {g.items.map((a) => <Thumbnail key={a.id} a={a} onOpen={() => open(a)} />)}
            </div>
          ) : g.kind === "csv" ? (
            <div className="space-y-2">{g.items.map((a) => <CsvPreview key={a.id} a={a} onOpen={() => open(a)} />)}</div>
          ) : g.kind === "markdown" || g.kind === "text" ? (
            <div className="space-y-2">{g.items.map((a) => <MarkdownBlock key={a.id} a={a} onOpen={() => open(a)} />)}</div>
          ) : g.kind === "json" && hasInlineData(g.items) ? (
            <div className="space-y-2">
              {g.items.map((a) => a.data !== undefined ? (
                <Collapsible key={a.id} className="rounded-control border border-border/50">
                  <CollapsibleTrigger className="group flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs font-medium">
                    <FileJson className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 truncate">{a.label}</span>
                    <ChevronDown className="ml-auto h-3 w-3 transition-transform group-data-[state=open]:rotate-180" />
                  </CollapsibleTrigger>
                  <CollapsibleContent className="px-2.5 pb-2"><JsonBlock data={a.data} /></CollapsibleContent>
                </Collapsible>
              ) : <FileChip key={a.id} a={a} onPreview={() => open(a)} />)}
            </div>
          ) : (
            <div className="grid gap-1.5 sm:grid-cols-2">
              {g.items.map((a) => (
                <FileChip key={a.id} a={a} onPreview={a.kind === "url" ? undefined : a.kind === "file" && !a.mimeType?.startsWith("text/") ? undefined : () => open(a)} />
              ))}
            </div>
          )}
        </section>
      ))}
      <FilePreviewDialog preview={previewState} onClose={closePreview} />
    </div>
  );
}

function hasInlineData(items: readonly ApprovalAttachment[]): boolean {
  return items.some((a) => a.data !== undefined);
}
