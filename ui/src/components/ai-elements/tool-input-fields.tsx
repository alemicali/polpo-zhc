/**
 * A tool call's input as people read it: one row per argument, its name in words ("File path",
 * "Limit") and its value (paths and patterns in monospace, long text and nested data in a block,
 * links clickable, yes/no for flags). Every argument is listed: nothing is hidden, nothing raw.
 */
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** "file_path", "filePath", "max-results" → "File path", "Max results". */
function humanKey(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  if (!words) return key;
  return (words.charAt(0).toUpperCase() + words.slice(1)).replace(/\b(id|url|sql|api|ui|http)\b/gi, (w) => w.toUpperCase());
}

/** Arguments whose value is a path, pattern, command or identifier: monospace. */
const CODE_KEY = /path|file|dir|folder|glob|pattern|regex|command|cmd|selector|sql|query_sql|id$|ids$|cwd|url|href|ref|branch|model|key$/i;

const isUrl = (v: string) => /^https?:\/\/\S+$/i.test(v);

function looksLikeCode(key: string, value: string): boolean {
  if (CODE_KEY.test(key)) return true;
  // "src/app.ts", "*.md", "a|b": not a sentence
  return !/\s/.test(value) && /[/\\*|.$^{}[\]]/.test(value);
}

const BLOCK = "max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-control bg-background/60 px-2 py-1.5 font-mono text-caption text-foreground";

function Value({ name, value }: { name: string; value: unknown }): ReactNode {
  if (value === null || value === undefined || value === "") return <span className="text-muted-foreground/60">—</span>;
  if (typeof value === "boolean") return <span>{value ? "Yes" : "No"}</span>;
  if (typeof value === "number") return <span className="tabular-nums">{value}</span>;
  if (typeof value === "string") {
    if (value.length > 140 || value.includes("\n")) return <pre className={BLOCK}>{value}</pre>;
    if (isUrl(value)) {
      return (
        <a href={value} target="_blank" rel="noreferrer noopener" className="break-all font-mono text-caption underline decoration-border underline-offset-2 hover:decoration-foreground">
          {value}
        </a>
      );
    }
    return <span className={cn("break-words", looksLikeCode(name, value) && "font-mono text-caption")}>{value}</span>;
  }
  if (Array.isArray(value) && value.length > 0 && value.length <= 12 && value.every((v) => ["string", "number", "boolean"].includes(typeof v) && String(v).length <= 60)) {
    return (
      <span className="flex flex-wrap gap-1">
        {value.map((v, i) => (
          <span key={i} className="rounded-badge bg-muted px-1.5 text-caption">{String(v)}</span>
        ))}
      </span>
    );
  }
  return <pre className={BLOCK}>{JSON.stringify(value, null, 2)}</pre>;
}

export function ToolInputFields({ args }: { args: Record<string, unknown> }) {
  const entries = Object.entries(args);
  if (entries.length === 0) return null;
  return (
    <dl className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-1 text-caption sm:grid-cols-[minmax(4.5rem,max-content)_minmax(0,1fr)]" data-testid="tool-input-fields">
      {entries.map(([key, value]) => (
        <div key={key} className="contents">
          <dt className="pt-px text-muted-foreground" title={key}>{humanKey(key)}</dt>
          <dd className="mb-1 min-w-0 text-foreground sm:mb-0"><Value name={key} value={value} /></dd>
        </div>
      ))}
    </dl>
  );
}
