import { config } from "@/lib/config";
import { isKnownTextFile } from "./code-viewer/code-language";

// File preview helpers and state types, shared by the preview dialog and the
// useFilePreview hook. Kept out of the component module so Fast Refresh works.

// ── Helpers ──

/** iPhone photos: most browsers do not show them as they are. */
export const isHeicFile = (path?: string): boolean => /\.hei[cf]$/i.test(path ?? "");

/** Build a URL to the files API endpoint for reading a file */
export function fileReadUrl(path: string, download?: boolean): string {
  const base = config.baseUrl || "";
  const params = new URLSearchParams({ path });
  if (download) params.set("download", "1");
  // iPhone photos (HEIC): the server gives a version every browser shows
  else if (isHeicFile(path)) params.set("view", "1");
  return `${base}/api/v1/files/read?${params.toString()}`;
}

/** Build a URL to the files API preview endpoint (maxLines: the server's line cap, 500 by default). */
export function filePreviewUrl(path: string, maxLines?: number): string {
  const base = config.baseUrl || "";
  const lines = maxLines ? `&maxLines=${maxLines}` : "";
  return `${base}/api/v1/files/preview?path=${encodeURIComponent(path)}${lines}`;
}

/** Lines the viewer asks the preview endpoint for: the server's 512 KB cap is the real limit. */
export const PREVIEW_MAX_LINES = 100_000;

/** SVG files: shown as an image next to their highlighted source. */
export function isSvgFile(mime?: string, path?: string): boolean {
  return mime === "image/svg+xml" || /\.svg$/i.test(path ?? "");
}

/** Determine the preview category from a MIME type */
export function previewCategory(mime?: string, path?: string): "image" | "audio" | "video" | "pdf" | "code" | "text" | "mermaid" | "binary" {
  if (/\.(mmd|mermaid)$/i.test(path ?? "") || /^(text\/(vnd\.|x-)?mermaid|application\/mermaid)(;|$)/i.test(mime ?? "")) return "mermaid";
  // No MIME, or the server's catch-all for extensions it does not know (.toml, Dockerfile, .prisma…):
  // a text format known by its name is still code.
  if ((!mime || mime === "application/octet-stream") && isKnownTextFile(path)) return "code";
  if (!mime) return "binary";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if (mime === "application/pdf") return "pdf";
  if (
    mime.startsWith("text/x-") ||
    mime === "text/typescript" ||
    mime === "text/javascript" ||
    mime === "text/css" ||
    mime === "text/html" ||
    mime === "application/json" ||
    mime === "application/x-ndjson" ||
    mime === "application/xml"
  ) return "code";
  if (mime.startsWith("text/")) return "text";
  return "binary";
}

/** Guess MIME type from file extension */
export function mimeFromPath(path: string): string | undefined {
  const ext = path.split(".").pop()?.toLowerCase();
  if (!ext) return undefined;
  const map: Record<string, string> = {
    ts: "text/typescript", tsx: "text/typescript",
    js: "text/javascript", jsx: "text/javascript", mjs: "text/javascript",
    css: "text/css", html: "text/html", htm: "text/html",
    json: "application/json", jsonl: "application/json", xml: "application/xml",
    py: "text/x-python", rb: "text/x-ruby", go: "text/x-go",
    rs: "text/x-rust", java: "text/x-java", c: "text/x-c",
    cpp: "text/x-c++", h: "text/x-c", hpp: "text/x-c++",
    sql: "text/x-sql", sh: "text/x-shellscript", bash: "text/x-shellscript",
    yaml: "text/yaml", yml: "text/yaml",
    md: "text/markdown", mdx: "text/markdown",
    mmd: "text/vnd.mermaid", mermaid: "text/vnd.mermaid",
    txt: "text/plain", csv: "text/csv", log: "text/plain",
    svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg",
    jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
    ico: "image/x-icon", bmp: "image/bmp", avif: "image/avif", heic: "image/heic", heif: "image/heif",
    mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg",
    mp4: "video/mp4", webm: "video/webm",
    pdf: "application/pdf",
    zip: "application/zip", gz: "application/gzip",
    wasm: "application/wasm",
    toml: "text/plain", env: "text/plain", gitignore: "text/plain",
    dockerfile: "text/plain", makefile: "text/plain",
  };
  return map[ext];
}

// ── Preview state ──

export interface FilePreviewItem {
  label: string;
  path?: string;
  url?: string;
  mimeType?: string;
  size?: number;
  text?: string;
  data?: unknown;
  type?: string;
}

export interface FilePreviewState {
  item: FilePreviewItem;
  content?: string;
  /** The server sent only the beginning of the file. */
  truncated?: boolean;
  loading: boolean;
  error?: string;
}
