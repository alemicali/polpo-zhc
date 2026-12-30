import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { InvalidCursorError, invalidCursorBody, pageQuery, paginate, parseLimit, wantsPage } from "@polpo-ai/server";
import { resolve, relative, extname, basename, dirname, isAbsolute, join, sep } from "node:path";
import { buffer as streamBuffer } from "node:stream/consumers";
import { Readable } from "node:stream";
import { HEIC_MAX_BYTES, heicAsWebp, isHeicPath } from "../../media/heic.js";
import type { DirectVolume } from "../../storage/direct.js";

/** Paths in API responses always use "/", whatever the server OS (the UI builds mentions and URLs from them). */
const toApiPath = (p: string): string => (sep === "/" ? p : p.split(sep).join("/"));
import { POLPO_DIR_NAME } from "../../core/constants.js";
import type { FileSystem } from "@polpo-ai/core";
import { uploadExclusionReason } from "../upload-exclusions.js";

// ── MIME type map ────────────────────────────────────────────────────────────
const EXT_MIME: Record<string, string> = {
  // Text / code
  ".txt": "text/plain", ".md": "text/markdown", ".markdown": "text/markdown",
  ".mmd": "text/vnd.mermaid", ".mermaid": "text/vnd.mermaid",
  ".html": "text/html", ".htm": "text/html", ".css": "text/css",
  ".js": "text/javascript", ".mjs": "text/javascript", ".jsx": "text/javascript",
  ".ts": "text/typescript", ".tsx": "text/typescript",
  ".json": "application/json", ".jsonl": "application/x-ndjson",
  ".yaml": "text/yaml", ".yml": "text/yaml", ".toml": "text/plain",
  ".xml": "application/xml", ".csv": "text/csv", ".tsv": "text/tab-separated-values",
  ".sh": "text/x-shellscript", ".bash": "text/x-shellscript",
  ".py": "text/x-python", ".rb": "text/x-ruby", ".go": "text/x-go",
  ".rs": "text/x-rust", ".java": "text/x-java", ".c": "text/x-c", ".cpp": "text/x-c++",
  ".h": "text/x-c", ".hpp": "text/x-c++",
  ".sql": "text/x-sql", ".graphql": "text/plain", ".env": "text/plain",
  ".log": "text/plain", ".ini": "text/plain", ".cfg": "text/plain",
  // Images
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
  ".ico": "image/x-icon", ".bmp": "image/bmp", ".avif": "image/avif",
  // iPhone photos: view=1 or thumb=1 give them as WebP, which every browser shows
  ".heic": "image/heic", ".heif": "image/heif",
  // Audio
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
  ".flac": "audio/flac", ".m4a": "audio/mp4", ".aac": "audio/aac",
  // Video
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
  // Documents
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  // Archives
  ".zip": "application/zip", ".tar": "application/x-tar", ".gz": "application/gzip",
  ".tgz": "application/gzip", ".bz2": "application/x-bzip2",
};

function guessMime(filePath: string): string {
  return EXT_MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function isPreviewable(mime: string): boolean {
  return (
    mime.startsWith("text/") ||
    mime.startsWith("image/") ||
    mime.startsWith("audio/") ||
    mime.startsWith("video/") ||
    mime === "application/json" ||
    mime === "application/pdf" ||
    mime === "application/xml" ||
    mime === "application/x-ndjson"
  );
}

// ── Security: path sandboxing ────────────────────────────────────────────────

async function resolveSandboxed(requestPath: string, allowedRoots: string[], fs: FileSystem): Promise<string | null> {
  if (requestPath.includes("..")) return null;

  for (const root of allowedRoots) {
    const resolved = requestPath.startsWith("/")
      ? requestPath
      : resolve(root, requestPath);
    const rel = relative(root, resolved);
    if (!rel.startsWith("..") && !rel.startsWith("/")) {
      if (await fs.exists(resolved)) return resolved;
    }
  }
  return null;
}

function normalizeUploadPath(requestPath: string | undefined, fallbackName: string): string | null {
  const normalized = (requestPath || fallbackName).replace(/\\/g, "/");
  if (
    normalized.length === 0 ||
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:($|\/)/.test(normalized)
  ) return null;

  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  return segments.join("/");
}

// ── Buckets browsed directly (not mounted here) ─────────────────────────────

/** The HTTP answer for a failure of direct browsing (its status), or a 502 for anything else. */
function directFailure(c: any, error: unknown): Response {
  const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 502;
  const message = error instanceof Error ? error.message : String(error);
  return c.json({ ok: false, error: status === 502 && !/bucket|rclone/i.test(message) ? `The bucket could not be reached: ${message}` : message }, status);
}

/** "bytes=a-b" | "bytes=a-" | "bytes=-n" (one range) → inclusive offsets; "invalid" when unsatisfiable. */
export function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | "invalid" | undefined {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  let start: number;
  let end: number;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (suffix === 0) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  }
  if (start >= size || end < start) return "invalid";
  return { start, end };
}

const joinKey = (...parts: string[]) => parts.filter(Boolean).join("/");

// ── Route definitions ────────────────────────────────────────────────────────

const errorSchema = z.object({ ok: z.literal(false), error: z.string() });

const listRootsRoute = createRoute({
  method: "get",
  path: "/roots",
  tags: ["Files"],
  summary: "List file roots",
  description: "Returns the filesystem roots that the file browser can navigate: the project working directory and the .polpo configuration directory.",
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } },
      description: "Array of root directories with name, path, and description",
    },
  },
});

const listFilesRoute = createRoute({
  method: "get",
  path: "/list",
  tags: ["Files"],
  summary: "List directory contents",
  description: "List files and subdirectories at the given path. Path is sandboxed to the .polpo/ directory and the project working directory.",
  request: {
    query: z.object({
      path: z.string().optional().openapi({ description: "Directory path to list. Defaults to the project root.", example: ".polpo/output" }),
      ...pageQuery,
    }),
  },
  responses: {
    200: { content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } }, description: "Directory listing `{ path, entries }`. With `limit`/`cursor`: `{ path, entries, nextCursor, hasMore }` (folders first, then by name)." },
    400: { content: { "application/json": { schema: errorSchema } }, description: "Invalid or disallowed path, or a `cursor` this listing did not return (INVALID_CURSOR)" },
    404: { content: { "application/json": { schema: errorSchema } }, description: "Path not found" },
  },
});

const previewFileRoute = createRoute({
  method: "get",
  path: "/preview",
  tags: ["Files"],
  summary: "Preview file",
  description: "Returns structured preview metadata for a file.",
  request: {
    query: z.object({
      path: z.string().openapi({ description: "Absolute or relative file path" }),
      maxLines: z.string().optional().openapi({ description: "Maximum lines to return for text files (default: 500)" }),
    }),
  },
  responses: {
    200: { content: { "application/json": { schema: z.object({ ok: z.boolean(), data: z.any() }) } }, description: "File preview data" },
    400: { content: { "application/json": { schema: errorSchema } }, description: "Invalid or disallowed path" },
    404: { content: { "application/json": { schema: errorSchema } }, description: "File not found" },
  },
});

// ── Dependencies ─────────────────────────────────────────────────────────────

export interface FileRouteDeps {
  polpoDir: string;
  workDir: string;
  agentWorkDir: string;
  fs: FileSystem;
  emit: (event: string, data: any) => void;
  /**
   * Volumes, shown as extra roots: local folders, and buckets (under <polpoDir>/mounts/<slug>:
   * through the mount when mounted here, else browsed directly; "off" when Browse in Files is off).
   */
  storageRoots?: () => Promise<Array<{ id?: string; slug: string; name: string; path: string; readOnly: boolean; kind?: "local" | "bucket"; mounted?: boolean; browsing?: "mounted" | "direct" | "off"; reason?: string }>>;
  /** A bucket browsed directly (rclone remote commands, no mount): the volume a host path falls in, or null. */
  directVolume?: (absPath: string) => Promise<DirectVolume | null>;
  /**
   * Task outputs moved to a bucket (settings.outputs): a path of the output directory that is no
   * longer on disk is answered from the bucket. Absent: only the disk (the default).
   */
  outputs?: MovedOutputs;
}

/** What the files API needs of the outputs storage (src/outputs/outputs-storage.ts). */
export interface MovedOutputs {
  locate(absPath: string): Promise<{ path: string; size: number } | null>;
  open(file: { path: string; size: number }, range?: { start: number; end: number }): Promise<{ body: Readable; size: number }>;
  signedUrl(file: { path: string; size: number }, expiresSeconds?: number): Promise<string>;
  listMoved(absDir: string): Promise<Array<{ name: string; type: "file" | "directory"; size?: number; movedAt?: string }>>;
  /** Drop the index entries at or under a path and delete their objects (throws when one cannot be deleted). */
  forget(absPath: string): Promise<number>;
  /** Throws (status 409) for a path that is only in the bucket: it cannot be renamed or moved. */
  assertRenamable(absPath: string): Promise<void>;
}

/** The answer for a moved output the files API cannot change (409 refusal, or the bucket's error). */
function movedFailure(c: any, error: unknown): Response {
  if ((error as { status?: unknown })?.status === 409) return c.json({ ok: false, error: (error as Error).message }, 409);
  return c.json({ ok: false, error: `The bucket copy of this task output could not be deleted, so nothing was changed: ${error instanceof Error ? error.message : String(error)}` }, 502);
}

/** Signed URLs of moved outputs (?redirect=1) last this long. */
export const MOVED_OUTPUT_URL_SECONDS = 300;

// ── Route factory ────────────────────────────────────────────────────────────

export function fileRoutes(getDeps: () => FileRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono();

  function getAllowedRoots(): string[] {
    const deps = getDeps();
    const roots = [deps.workDir, deps.polpoDir];
    if (!roots.includes(deps.agentWorkDir)) roots.push(deps.agentWorkDir);
    return roots;
  }

  /**
   * Where a new file or folder with a relative path goes: the agents' workspace, unless the path
   * starts in a folder of the project ("workspace/…", ".polpo/…"). Files shows the workspace and
   * agents reach only it: in the project folder above it a file would be seen by nobody.
   */
  async function homeOfNew(relativePath: string): Promise<string> {
    const { workDir, agentWorkDir, fs } = getDeps();
    if (agentWorkDir === workDir) return workDir;
    const [first, ...rest] = relativePath.split("/");
    if (rest.length === 0) return agentWorkDir;
    const info = await fs.stat(resolve(workDir, first!)).catch(() => null);
    return info?.isDirectory ? workDir : agentWorkDir;
  }

  /** A task output that is in the bucket now, not on disk (same sandboxing as resolveSandboxed), or null. */
  async function movedFor(requestPath: string): Promise<{ path: string; size: number } | null> {
    const outputs = getDeps().outputs;
    if (!outputs || requestPath.includes("..") || requestPath.includes("\0")) return null;
    for (const root of getAllowedRoots()) {
      const resolved = requestPath.startsWith("/") ? resolve(requestPath) : resolve(root, requestPath);
      const rel = relative(root, resolved);
      if (rel.startsWith("..") || isAbsolute(rel)) continue;
      const file = await outputs.locate(resolved);
      if (file) return file;
    }
    return null;
  }

  /**
   * An iPhone photo (HEIC) as WebP for the viewer (?view=1) or a tile (?thumb=1): most browsers do
   * not show HEIC. Undefined: not asked, not a HEIC, or it cannot be decoded (the original is served).
   */
  async function heicView(c: any, file: { name: string; key: string; size: number }, source: () => Promise<Uint8Array>): Promise<Response | undefined> {
    const thumb = !!c.req.query("thumb");
    if ((!thumb && !c.req.query("view")) || c.req.query("download") || !isHeicPath(file.name) || file.size > HEIC_MAX_BYTES) return undefined;
    try {
      const bytes = await heicAsWebp({ key: `${file.key}\0${file.size}`, thumb, cacheDir: join(getDeps().polpoDir, "cache", "heic"), source });
      return new Response(new Uint8Array(bytes) as any, {
        status: 200,
        headers: { "Content-Type": "image/webp", "Content-Length": String(bytes.byteLength), "Cache-Control": "private, max-age=300", "Content-Disposition": `inline; filename="${basename(file.name)}.webp"` },
      });
    } catch (err) {
      console.warn(`[files] ${basename(file.name)}: could not convert the HEIC photo (${err instanceof Error ? err.message : String(err)})`);
      return undefined;
    }
  }

  /** Stream a moved output (Range supported), or redirect to a short-lived signed URL (?redirect=1). */
  async function serveMoved(c: any, file: { path: string; size: number }, download: string | undefined): Promise<Response> {
    const outputs = getDeps().outputs!;
    try {
      if (c.req.query("redirect")) {
        const url = await outputs.signedUrl(file, MOVED_OUTPUT_URL_SECONDS);
        return new Response(null, { status: 302, headers: { Location: url, "Cache-Control": "no-store" } });
      }
      const mime = guessMime(file.path);
      const fileName = basename(file.path);
      const shown = await heicView(c, { name: fileName, key: file.path, size: file.size }, async () => streamBuffer((await outputs.open(file)).body));
      if (shown) return shown;
      const range = parseByteRange(c.req.header("range"), file.size);
      if (range === "invalid") {
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${file.size}`, "Accept-Ranges": "bytes" } });
      }
      const object = await outputs.open(file, range ? { start: range.start, end: range.end } : undefined);
      const headers: Record<string, string> = {
        "Content-Type": mime,
        "Content-Length": String(range ? range.end - range.start + 1 : file.size),
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=60",
        "Content-Disposition": `${download || !isPreviewable(mime) ? "attachment" : "inline"}; filename="${fileName}"`,
      };
      if (range) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${file.size}`;
      return new Response(Readable.toWeb(object.body) as any, { status: range ? 206 : 200, headers });
    } catch (error) {
      return directFailure(c, error);
    }
  }

  /** The bucket browsed directly that a request path falls in (same sandboxing as resolveSandboxed), or null. */
  async function directFor(requestPath: string): Promise<DirectVolume | null> {
    const deps = getDeps();
    if (!deps.directVolume || requestPath.includes("..") || requestPath.includes("\0")) return null;
    for (const root of getAllowedRoots()) {
      const resolved = requestPath.startsWith("/") ? resolve(requestPath) : resolve(root, requestPath);
      const rel = relative(root, resolved);
      if (rel.startsWith("..") || isAbsolute(rel)) continue;
      const volume = await deps.directVolume(resolved);
      if (volume) return volume;
    }
    return null;
  }

  /** A path as the volume roots show it: relative to the first root that contains it (the project). */
  function displayPathOf(absPath: string, fallback: string): string {
    for (const root of getAllowedRoots()) {
      const rel = toApiPath(relative(root, absPath));
      if (!rel.startsWith("..") && !isAbsolute(rel)) return rel || ".";
    }
    return fallback;
  }

  /** A directory listing, or a page of it when the request has `limit`/`cursor`. */
  function listing(c: any, path: string, entries: Array<{ name: string; type: string }>) {
    const query = c.req.valid("query");
    if (!wantsPage(query)) return c.json({ ok: true, data: { path, entries } }, 200);
    try {
      const page = paginate(entries, { limit: parseLimit(query.limit, 100, 500), cursor: query.cursor, order: "asc", key: (e) => [e.type === "directory" ? 0 : 1, e.name] });
      return c.json({ ok: true, data: { path, entries: page.items, nextCursor: page.nextCursor, hasMore: page.hasMore } }, 200);
    } catch (err) {
      if (err instanceof InvalidCursorError) return c.json(invalidCursorBody(err), 400);
      throw err;
    }
  }

  // ── GET /roots — available root directories ──
  app.openapi(listRootsRoute, (async (c: any) => {
    const deps = getDeps();
    const { workDir, polpoDir, agentWorkDir, fs } = deps;

    const SKIP = new Set(["node_modules", ".git", ".next", "dist", "__pycache__", ".cache"]);
    // Mounted buckets and their caches are never walked for stats (remote listings are slow and billed).
    const noStats = new Set([resolve(polpoDir, "mounts"), resolve(polpoDir, "cache", "storage")]);
    async function dirStats(dir: string, depth = 0): Promise<{ files: number; bytes: number }> {
      if (depth > 8 || noStats.has(resolve(dir))) return { files: 0, bytes: 0 };
      let files = 0, bytes = 0;
      try {
        const entries = fs.readdirWithTypes
          ? await fs.readdirWithTypes(dir)
          : (await fs.readdir(dir)).map((n) => ({ name: n, isDirectory: false, isFile: true }));
        for (const e of entries) {
          if (SKIP.has(e.name)) continue;
          const full = resolve(dir, e.name);
          if (e.isDirectory) {
            const sub = await dirStats(full, depth + 1);
            files += sub.files;
            bytes += sub.bytes;
          } else if (e.isFile) {
            files++;
            try { bytes += (await fs.stat(full)).size; } catch { /* skip */ }
          }
        }
      } catch { /* unreadable dir */ }
      return { files, bytes };
    }

    const agentWorkRel = relative(workDir, agentWorkDir);
    const hasCustomWorkspace = agentWorkDir !== workDir;
    const wsDir = hasCustomWorkspace ? agentWorkDir : workDir;
    const wsStats = await dirStats(wsDir);

    const roots: any[] = [
      {
        id: "workspace",
        name: hasCustomWorkspace ? basename(agentWorkDir) : basename(workDir),
        path: hasCustomWorkspace ? agentWorkRel : ".",
        absolutePath: wsDir,
        description: "Agent workspace",
        icon: "folder-open",
        totalFiles: wsStats.files,
        totalSize: wsStats.bytes,
      },
    ];

    const polpoStats = await dirStats(polpoDir);
    roots.push({
      id: "polpo",
      name: POLPO_DIR_NAME,
      path: POLPO_DIR_NAME,
      absolutePath: polpoDir,
      description: "Polpo configuration & data",
      icon: "folder-cog",
      totalFiles: polpoStats.files,
      totalSize: polpoStats.bytes,
    });

    for (const storage of await deps.storageRoots?.().catch(() => []) ?? []) {
      const rel = toApiPath(relative(workDir, storage.path));
      const local = storage.kind === "local";
      // buckets: through the mount, or browsed directly (rclone remote commands) when not mounted here
      const browsing = local ? "mounted" : storage.browsing ?? (storage.mounted === false ? "off" : "mounted");
      const how = local ? "Folder on this server" : browsing === "direct" ? "Bucket · browsed directly" : browsing === "off" ? "Bucket · not browsed on this server" : "Bucket";
      roots.push({
        id: `storage:${storage.slug}`,
        name: storage.name,
        path: rel.startsWith("..") ? toApiPath(storage.path) : rel,
        absolutePath: storage.path,
        description: `${how}${storage.readOnly ? " · read-only" : ""}`,
        icon: local ? "folder" : "cloud",
        kind: "volume",
        volumeKind: local ? "local" : "bucket",
        volumeId: storage.id,
        browsable: browsing !== "off",
        ...(local ? {} : { browsing, ...(browsing === "direct" && storage.reason ? { browsingReason: storage.reason } : {}) }),
        readOnly: storage.readOnly,
      });
    }

    return c.json({ ok: true, data: { roots } }, 200);
  }) as any);

  // ── GET /list — directory listing ──
  app.openapi(listFilesRoute, (async (c: any) => {
    const deps = getDeps();
    const { fs } = deps;
    const { path: reqPath = "." } = c.req.valid("query");
    const roots = getAllowedRoots();

    const direct = await directFor(reqPath);
    if (direct) {
      try {
        const info = await direct.stat(direct.key);
        if (!info) return c.json({ ok: false, error: "Path not found" }, 404);
        if (info.type !== "directory") return c.json({ ok: false, error: "Path is not a directory" }, 400);
        const items = await direct.list(direct.key);
        const entries = items
          .filter((d) => !(d.name.startsWith(".") && d.name !== ".agent"))
          .map((d) => ({
            name: d.name,
            type: d.type,
            ...(d.type === "file" ? { size: d.size ?? 0, mimeType: guessMime(d.name) } : {}),
            ...(d.modifiedAt ? { modifiedAt: d.modifiedAt } : {}),
          }))
          .sort((a, b) => (a.type !== b.type ? (a.type === "directory" ? -1 : 1) : a.name.localeCompare(b.name)));
        return listing(c, displayPathOf(resolve(direct.root, direct.key), reqPath), entries);
      } catch (error) {
        return directFailure(c, error);
      }
    }

    const resolved = await resolveSandboxed(reqPath, roots, fs);
    if (!resolved) return c.json({ ok: false, error: "Invalid or disallowed path" }, 400);

    let s;
    try { s = await fs.stat(resolved); } catch { return c.json({ ok: false, error: "Path not found" }, 404); }
    if (!s.isDirectory) return c.json({ ok: false, error: "Path is not a directory" }, 400);

    const rawEntries = fs.readdirWithTypes
      ? await fs.readdirWithTypes(resolved)
      : (await fs.readdir(resolved)).map((n) => ({ name: n, isDirectory: false, isFile: true }));

    const entries = [];
    for (const d of rawEntries) {
      if (d.name.startsWith(".") && d.name !== ".agent") continue;
      const fullPath = resolve(resolved, d.name);
      const isDir = d.isDirectory;
      let fileStat;
      try { fileStat = await fs.stat(fullPath); } catch { /* skip */ }
      entries.push({
        name: d.name,
        type: isDir ? "directory" : "file",
        ...(fileStat ? {
          ...(isDir ? {} : { size: fileStat.size, mimeType: guessMime(d.name) }),
          modifiedAt: fileStat.modifiedAt?.toISOString(),
        } : {}),
      });
    }

    // task outputs moved to a bucket: still listed where they were (inBucket marks them)
    if (deps.outputs) {
      const present = new Set(entries.map((e) => e.name));
      for (const m of await deps.outputs.listMoved(resolved).catch(() => [])) {
        if (present.has(m.name)) continue;
        present.add(m.name);
        entries.push({
          name: m.name,
          type: m.type,
          ...(m.type === "file" ? { size: m.size ?? 0, mimeType: guessMime(m.name), inBucket: true } : {}),
          ...(m.movedAt ? { modifiedAt: m.movedAt } : {}),
        } as (typeof entries)[number]);
      }
    }

    entries.sort((a: any, b: any) => {
      if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    const displayPath = roots.reduce((p: string, root: string) => {
      const rel = toApiPath(relative(root, resolved));
      return !rel.startsWith("..") ? rel || "." : p;
    }, reqPath);

    return listing(c, displayPath, entries);
  }) as any);

  // ── GET /read — stream file content (binary response) ──
  app.get("/read", async (c) => {
    const deps = getDeps();
    const { fs } = deps;
    const reqPath = c.req.query("path");
    const download = c.req.query("download");
    if (!reqPath) return c.json({ ok: false, error: "Missing path parameter" }, 400);

    const direct = await directFor(reqPath);
    if (direct) {
      try {
        const info = await direct.stat(direct.key);
        if (!info) return c.json({ ok: false, error: "File not found" }, 404);
        if (info.type === "directory") return c.json({ ok: false, error: "Path is a directory" }, 400);
        const mime = guessMime(direct.key);
        const fileName = basename(direct.key);
        const disposition = `${download || !isPreviewable(mime) ? "attachment" : "inline"}; filename="${fileName}"`;
        const shown = await heicView(c, { name: fileName, key: `${reqPath}\0${info.modifiedAt ?? ""}`, size: info.size }, async () => streamBuffer(await direct.open(direct.key, {})));
        if (shown) return shown;
        // thumb=1: a small cached webp for image tiles (the original when one cannot be made)
        if (c.req.query("thumb") && !download && mime.startsWith("image/") && mime !== "image/svg+xml") {
          const thumb = await direct.thumbnail(direct.key).catch(() => null);
          if (thumb) {
            return new Response(new Uint8Array(thumb) as any, {
              status: 200,
              headers: { "Content-Type": "image/webp", "Content-Length": String(thumb.byteLength), "Cache-Control": "private, max-age=300", "Content-Disposition": `inline; filename="${fileName}.webp"` },
            });
          }
        }
        const range = parseByteRange(c.req.header("range"), info.size);
        if (range === "invalid") {
          return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${info.size}`, "Accept-Ranges": "bytes" } });
        }
        const stream = await direct.open(direct.key, range ? { offset: range.start, count: range.end - range.start + 1 } : {});
        const headers: Record<string, string> = {
          "Content-Type": mime,
          "Content-Length": String(range ? range.end - range.start + 1 : info.size),
          "Accept-Ranges": "bytes",
          "Cache-Control": "private, max-age=60",
          "Content-Disposition": disposition,
        };
        if (range) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${info.size}`;
        return new Response(Readable.toWeb(stream) as any, { status: range ? 206 : 200, headers });
      } catch (error) {
        return directFailure(c, error);
      }
    }

    const roots = getAllowedRoots();
    const resolved = await resolveSandboxed(reqPath, roots, fs);
    if (!resolved) {
      // a task output moved to the bucket (settings.outputs)
      const moved = await movedFor(reqPath);
      if (moved) return serveMoved(c, moved, download);
      return c.json({ ok: false, error: "Invalid or disallowed path" }, 400);
    }

    let s;
    try { s = await fs.stat(resolved); } catch { return c.json({ ok: false, error: "File not found" }, 404); }
    if (s.isDirectory) return c.json({ ok: false, error: "Path is a directory" }, 400);

    const mime = guessMime(resolved);
    const fileName = basename(resolved);

    const shown = await heicView(c, { name: fileName, key: `${resolved}\0${s.modifiedAt?.getTime() ?? ""}`, size: s.size },
      async () => (fs.readFileBuffer ? fs.readFileBuffer(resolved) : new TextEncoder().encode(await fs.readFile(resolved))));
    if (shown) return shown;

    // Read via buffer abstraction (works with Node, Sandbox, etc.)
    const buffer = fs.readFileBuffer
      ? await fs.readFileBuffer(resolved)
      : new TextEncoder().encode(await fs.readFile(resolved));

    const headers: Record<string, string> = {
      "Content-Type": mime,
      "Content-Length": String(buffer.byteLength),
      "Cache-Control": "private, max-age=60",
    };

    if (download) {
      headers["Content-Disposition"] = `attachment; filename="${fileName}"`;
    } else if (isPreviewable(mime)) {
      headers["Content-Disposition"] = `inline; filename="${fileName}"`;
    } else {
      headers["Content-Disposition"] = `attachment; filename="${fileName}"`;
    }

    return new Response(new Uint8Array(buffer) as any, { status: 200, headers });
  });

  // ── GET /preview — structured preview data ──
  app.openapi(previewFileRoute, (async (c: any) => {
    const deps = getDeps();
    const { fs } = deps;
    const { path: reqPath, maxLines: maxLinesStr } = c.req.valid("query");
    if (!reqPath) return c.json({ ok: false, error: "Missing path parameter" }, 400);

    const roots = getAllowedRoots();
    const maxLines = maxLinesStr ? parseInt(maxLinesStr, 10) : 500;

    // A bucket browsed directly: size from its listing, text read with a byte cap
    const direct = await directFor(reqPath);
    let resolved: string | null = null;
    let moved: { path: string; size: number } | null = null;
    let s: { size: number };
    try {
      if (direct) {
        const info = await direct.stat(direct.key);
        if (!info) return c.json({ ok: false, error: "File not found" }, 404);
        if (info.type === "directory") return c.json({ ok: false, error: "Path is a directory" }, 400);
        s = { size: info.size };
      } else if (!(resolved = await resolveSandboxed(reqPath, roots, fs)) && (moved = await movedFor(reqPath))) {
        // a task output moved to the bucket (settings.outputs)
        s = { size: moved.size };
      } else {
        if (!resolved) return c.json({ ok: false, error: "Invalid or disallowed path" }, 400);
        let local;
        try { local = await fs.stat(resolved); } catch { return c.json({ ok: false, error: "File not found" }, 404); }
        if (local.isDirectory) return c.json({ ok: false, error: "Path is a directory" }, 400);
        s = { size: local.size };
      }
    } catch (error) {
      return directFailure(c, error);
    }

    const filePathForType = direct ? direct.key : moved ? moved.path : resolved!;
    const mime = guessMime(filePathForType);
    const fileName = basename(filePathForType);
    const fileUrl = `/api/v1/files/read?path=${encodeURIComponent(reqPath)}`;

    let type: "text" | "image" | "pdf" | "audio" | "video" | "binary";
    if (mime.startsWith("text/") || mime === "application/json" || mime === "application/xml" || mime === "application/x-ndjson") {
      type = "text";
    } else if (mime.startsWith("image/")) {
      type = "image";
    } else if (mime === "application/pdf") {
      type = "pdf";
    } else if (mime.startsWith("audio/")) {
      type = "audio";
    } else if (mime.startsWith("video/")) {
      type = "video";
    } else {
      type = "binary";
    }

    const result: Record<string, unknown> = {
      path: reqPath,
      name: fileName,
      mimeType: mime,
      size: s.size,
      previewable: type !== "binary",
      type,
      url: fileUrl,
      ...(moved ? { inBucket: true } : {}),
    };

    if (type === "text" && direct) {
      const MAX_SIZE = 512 * 1024;
      try {
        const raw = (await direct.readBuffer(direct.key, Math.min(s.size, MAX_SIZE))).toString("utf8");
        const lines = raw.split("\n");
        const truncated = s.size > MAX_SIZE || lines.length > maxLines;
        result.content = lines.length > maxLines ? lines.slice(0, maxLines).join("\n") : raw;
        result.truncated = truncated;
      } catch (error) {
        return directFailure(c, error);
      }
    } else if (type === "text" && moved) {
      const MAX_SIZE = 512 * 1024;
      try {
        const chunks: Buffer[] = [];
        if (s.size > 0) {
          const object = await getDeps().outputs!.open(moved, { start: 0, end: Math.min(s.size, MAX_SIZE) - 1 });
          for await (const chunk of object.body) chunks.push(chunk as Buffer);
        }
        const raw = Buffer.concat(chunks).toString("utf8");
        const lines = raw.split("\n");
        result.content = lines.length > maxLines ? lines.slice(0, maxLines).join("\n") : raw;
        result.truncated = s.size > MAX_SIZE || lines.length > maxLines;
      } catch (error) {
        return directFailure(c, error);
      }
    } else if (type === "text" && resolved) {
      const MAX_SIZE = 512 * 1024;
      if (s.size <= MAX_SIZE) {
        const raw = await fs.readFile(resolved);
        const lines = raw.split("\n");
        const truncated = lines.length > maxLines;
        result.content = truncated ? lines.slice(0, maxLines).join("\n") : raw;
        result.truncated = truncated;
      } else {
        // For large files, read via buffer and decode partial
        const buffer = fs.readFileBuffer
          ? await fs.readFileBuffer(resolved)
          : new TextEncoder().encode(await fs.readFile(resolved));
        const partial = new TextDecoder().decode(buffer.slice(0, MAX_SIZE));
        result.content = partial;
        result.truncated = true;
      }
    }

    return c.json({ ok: true, data: result }, 200);
  }) as any);

  // ── POST /upload — upload file(s) ──
  app.post("/upload", async (c) => {
    const deps = getDeps();
    const { fs } = deps;
    const body = await c.req.parseBody({ all: true });
    const destPath = (body.path as string | undefined) ?? ".";
    const roots = getAllowedRoots();
    const direct = await directFor(destPath);
    // no destination: each file goes where homeOfNew says
    const anywhere = !direct && (destPath === "" || destPath === "." || destPath === "./");
    let resolvedDir: string;
    if (direct) {
      if (direct.readOnly) return c.json({ ok: false, error: `${direct.name} is read-only` }, 403);
      try {
        const info = await direct.stat(direct.key);
        if (info?.type !== "directory") return c.json({ ok: false, error: "Destination is not a directory" }, 400);
      } catch (error) {
        return directFailure(c, error);
      }
      resolvedDir = resolve(direct.root, direct.key);
    } else {
      const local = await resolveSandboxed(destPath, roots, fs);
      if (!local) return c.json({ ok: false, error: "Invalid or disallowed path" }, 400);
      const dirStat = await fs.stat(local).catch(() => null);
      if (!dirStat?.isDirectory) return c.json({ ok: false, error: "Destination is not a directory" }, 400);
      resolvedDir = local;
    }

    const rawFiles = body.file;
    const files: globalThis.File[] = Array.isArray(rawFiles)
      ? rawFiles.filter((f): f is globalThis.File => f instanceof globalThis.File)
      : rawFiles instanceof globalThis.File ? [rawFiles] : [];

    if (files.length === 0) return c.json({ ok: false, error: "No files provided" }, 400);

    const rawRelativePaths = body.relativePath;
    const relativePaths = (Array.isArray(rawRelativePaths) ? rawRelativePaths : [rawRelativePaths])
      .filter((value): value is string => typeof value === "string");
    const seenPaths = new Set<string>();
    const candidates: { file: globalThis.File; filePath: string; relativePath: string }[] = [];
    const excluded: { path: string; reason: string }[] = [];

    for (const [index, file] of files.entries()) {
      const fallbackName = basename(file.name.replace(/\\/g, "/"));
      const relativePath = normalizeUploadPath(relativePaths[index], fallbackName);
      if (!relativePath || seenPaths.has(relativePath)) {
        return c.json({ ok: false, error: "Invalid or duplicate relative upload path" }, 400);
      }

      const base = anywhere ? await homeOfNew(relativePath) : resolvedDir;
      const filePath = resolve(base, relativePath);
      const rel = relative(base, filePath);
      if (rel.startsWith("..") || isAbsolute(rel) || rel === "") {
        return c.json({ ok: false, error: "Invalid relative upload path" }, 400);
      }
      seenPaths.add(relativePath);
      const exclusionReason = uploadExclusionReason(relativePath);
      if (exclusionReason) {
        excluded.push({ path: relativePath, reason: exclusionReason });
        continue;
      }
      candidates.push({ file, filePath, relativePath });
    }

    const uploaded: { name: string; path: string; size: number; absolutePath: string }[] = [];
    for (const { file, filePath, relativePath } of candidates) {
      const data = new Uint8Array(await file.arrayBuffer());
      if (direct) {
        try {
          await direct.write(joinKey(direct.key, relativePath), data);
        } catch (error) {
          if (uploaded.length === 0) return directFailure(c, error);
          break;
        }
        uploaded.push({ name: file.name, path: relativePath, size: data.byteLength, absolutePath: filePath });
        continue;
      }
      await fs.mkdir(dirname(filePath));
      if (fs.writeFileBuffer) {
        await fs.writeFileBuffer(filePath, data);
      } else {
        await fs.writeFile(filePath, new TextDecoder().decode(data));
      }
      uploaded.push({ name: file.name, path: relativePath, size: data.byteLength, absolutePath: filePath });
    }

    for (const u of uploaded) {
      const uploadedPath = u.absolutePath;
      deps.emit("file:changed", { path: uploadedPath, dir: dirname(uploadedPath), action: "created", source: "server" });
    }

    return c.json({
      ok: true,
      data: {
        uploaded,
        count: uploaded.length,
        excluded: {
          count: excluded.length,
          reasons: [...new Set(excluded.map((entry) => entry.reason))],
        },
      },
    }, 200);
  });

  // ── POST /mkdir — create a directory ──
  app.post("/mkdir", async (c) => {
    const deps = getDeps();
    const { fs } = deps;
    const body = await c.req.json<{ path: string }>().catch(() => null);
    if (!body?.path) return c.json({ ok: false, error: "Missing path" }, 400);

    const direct = await directFor(body.path);
    if (direct) {
      try {
        if (!direct.key || await direct.stat(direct.key)) return c.json({ ok: false, error: "Directory already exists" }, 400);
        await direct.mkdir(direct.key);
      } catch (error) {
        return directFailure(c, error);
      }
      const newDir = resolve(direct.root, direct.key);
      deps.emit("file:changed", { path: newDir, dir: dirname(newDir), action: "created", source: "server" });
      return c.json({ ok: true, data: { path: body.path } }, 200);
    }

    const roots = getAllowedRoots();
    const parent = dirname(body.path);
    const resolvedParent = parent === "." ? await homeOfNew(basename(body.path)) : await resolveSandboxed(parent, roots, fs);
    if (!resolvedParent || basename(body.path) === "..") return c.json({ ok: false, error: "Invalid or disallowed path" }, 400);

    const newDir = resolve(resolvedParent, basename(body.path));
    if (await fs.exists(newDir) || (parent === "." && await fs.exists(resolve(deps.workDir, basename(body.path))))) return c.json({ ok: false, error: "Directory already exists" }, 400);

    await fs.mkdir(newDir);
    deps.emit("file:changed", { path: newDir, dir: resolvedParent, action: "created", source: "server" });
    return c.json({ ok: true, data: { path: body.path } }, 200);
  });

  // ── POST /rename — rename a file or directory ──
  app.post("/rename", async (c) => {
    const deps = getDeps();
    const { fs } = deps;
    const body = await c.req.json<{ path: string; newName: string }>().catch(() => null);
    if (!body?.path || !body?.newName) return c.json({ ok: false, error: "Missing path or newName" }, 400);
    if (body.newName.includes("/") || body.newName.includes("..")) {
      return c.json({ ok: false, error: "Invalid new name" }, 400);
    }

    const direct = await directFor(body.path);
    if (direct) {
      if (!direct.key) return c.json({ ok: false, error: "Cannot rename a root directory" }, 400);
      const target = joinKey(direct.key.split("/").slice(0, -1).join("/"), body.newName);
      try {
        if (!(await direct.stat(direct.key))) return c.json({ ok: false, error: "Path not found" }, 404);
        if (await direct.stat(target)) return c.json({ ok: false, error: "A file with that name already exists" }, 400);
        await direct.move(direct.key, target);
      } catch (error) {
        return directFailure(c, error);
      }
      const oldPath = resolve(direct.root, direct.key);
      deps.emit("file:changed", { path: oldPath, dir: dirname(oldPath), action: "renamed", source: "server" });
      return c.json({ ok: true, data: { oldPath: body.path, newName: body.newName } }, 200);
    }

    const roots = getAllowedRoots();
    const resolved = await resolveSandboxed(body.path, roots, fs);
    if (!resolved) {
      // a task output only in the bucket: refused (the index must never point at the wrong file)
      const moved = await movedFor(body.path);
      if (moved) { try { await deps.outputs!.assertRenamable(moved.path); } catch (error) { return movedFailure(c, error); } }
      return c.json({ ok: false, error: "Invalid or disallowed path" }, 400);
    }
    if (!(await fs.exists(resolved))) return c.json({ ok: false, error: "Path not found" }, 404);

    const newPath = resolve(dirname(resolved), body.newName);
    if (await fs.exists(newPath)) return c.json({ ok: false, error: "A file with that name already exists" }, 400);

    // the local file is the truth now: a bucket copy at the old path (a restored output) is dropped first
    if (deps.outputs) { try { await deps.outputs.forget(resolved); } catch (error) { return movedFailure(c, error); } }
    await fs.rename(resolved, newPath);
    deps.emit("file:changed", { path: resolved, dir: dirname(resolved), action: "renamed", source: "server" });
    return c.json({ ok: true, data: { oldPath: body.path, newName: body.newName } }, 200);
  });

  // ── POST /move — move a file or directory into another directory (same volume) ──
  app.post("/move", async (c) => {
    const deps = getDeps();
    const { fs } = deps;
    const body = await c.req.json<{ path: string; to: string }>().catch(() => null);
    if (!body?.path || !body?.to) return c.json({ ok: false, error: "Missing path or to (the destination folder)" }, 400);

    const source = await directFor(body.path);
    const dest = await directFor(body.to);
    if (source || dest) {
      if (!source || !dest || source.slug !== dest.slug) return c.json({ ok: false, error: "A bucket's files can be moved only within the same bucket" }, 400);
      if (!source.key) return c.json({ ok: false, error: "Cannot move a root directory" }, 400);
      const target = joinKey(dest.key, basename(source.key));
      if (target === source.key) return c.json({ ok: false, error: "It is already in that folder" }, 400);
      if (dest.key === source.key || dest.key.startsWith(`${source.key}/`)) return c.json({ ok: false, error: "Cannot move a folder into itself" }, 400);
      try {
        if (!(await source.stat(source.key))) return c.json({ ok: false, error: "Path not found" }, 404);
        if ((await dest.stat(dest.key))?.type !== "directory") return c.json({ ok: false, error: "Destination is not a directory" }, 400);
        if (await dest.stat(target)) return c.json({ ok: false, error: "A file with that name already exists in the destination" }, 400);
        await source.move(source.key, target);
      } catch (error) {
        return directFailure(c, error);
      }
      const from = resolve(source.root, source.key);
      const to = resolve(dest.root, target);
      deps.emit("file:changed", { path: from, dir: dirname(from), action: "deleted", source: "server" });
      deps.emit("file:changed", { path: to, dir: dirname(to), action: "created", source: "server" });
      return c.json({ ok: true, data: { path: body.path, to: body.to, newPath: displayPathOf(to, to) } }, 200);
    }

    const roots = getAllowedRoots();
    const resolved = await resolveSandboxed(body.path, roots, fs);
    const destDir = await resolveSandboxed(body.to, roots, fs);
    if (!resolved) {
      const moved = await movedFor(body.path);
      if (moved) { try { await deps.outputs!.assertRenamable(moved.path); } catch (error) { return movedFailure(c, error); } }
    }
    if (!resolved || !destDir) return c.json({ ok: false, error: "Invalid or disallowed path" }, 400);
    if (roots.includes(resolved)) return c.json({ ok: false, error: "Cannot move a root directory" }, 400);
    if (!(await fs.stat(destDir).catch(() => null))?.isDirectory) return c.json({ ok: false, error: "Destination is not a directory" }, 400);
    const newPath = resolve(destDir, basename(resolved));
    if (newPath === resolved) return c.json({ ok: false, error: "It is already in that folder" }, 400);
    if (destDir === resolved || destDir.startsWith(`${resolved}${sep}`)) return c.json({ ok: false, error: "Cannot move a folder into itself" }, 400);
    if (await fs.exists(newPath)) return c.json({ ok: false, error: "A file with that name already exists in the destination" }, 400);
    if (deps.outputs) { try { await deps.outputs.forget(resolved); } catch (error) { return movedFailure(c, error); } }
    try {
      await fs.rename(resolved, newPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return c.json({ ok: false, error: code === "EXDEV" ? "Cannot move between different volumes: copy it instead" : `Could not move: ${(error as Error).message}` }, 400);
    }
    deps.emit("file:changed", { path: resolved, dir: dirname(resolved), action: "deleted", source: "server" });
    deps.emit("file:changed", { path: newPath, dir: destDir, action: "created", source: "server" });
    return c.json({ ok: true, data: { path: body.path, to: body.to, newPath: displayPathOf(newPath, newPath) } }, 200);
  });

  // ── GET /delete-info — inspect a path before destructive deletion ──
  app.get("/delete-info", async (c) => {
    const deps = getDeps();
    const { fs } = deps;
    const reqPath = c.req.query("path");
    if (!reqPath) return c.json({ ok: false, error: "Missing path" }, 400);

    const direct = await directFor(reqPath);
    if (direct) {
      if (!direct.key) return c.json({ ok: false, error: "Cannot delete a root directory" }, 400);
      try {
        const info = await direct.stat(direct.key);
        if (!info) return c.json({ ok: false, error: "Path not found" }, 404);
        const count = info.type === "directory" ? (await direct.list(direct.key)).length : 0;
        return c.json({
          ok: true,
          data: { path: reqPath, type: info.type, ...(info.type === "directory" ? { empty: count === 0, entryCount: count } : {}) },
        });
      } catch (error) {
        return directFailure(c, error);
      }
    }

    const roots = getAllowedRoots();
    const resolved = await resolveSandboxed(reqPath, roots, fs);
    if (!resolved) {
      const moved = await movedFor(reqPath);
      if (moved) return c.json({ ok: true, data: { path: reqPath, type: "file", inBucket: true } });
      return c.json({ ok: false, error: "Invalid or disallowed path" }, 400);
    }
    if (!(await fs.exists(resolved))) return c.json({ ok: false, error: "Path not found" }, 404);
    for (const root of roots) {
      if (resolved === root) return c.json({ ok: false, error: "Cannot delete a root directory" }, 400);
    }

    const s = await fs.stat(resolved);
    const entries = s.isDirectory ? await fs.readdir(resolved) : [];
    return c.json({
      ok: true,
      data: {
        path: reqPath,
        type: s.isDirectory ? "directory" : "file",
        ...(s.isDirectory ? { empty: entries.length === 0, entryCount: entries.length } : {}),
      },
    });
  });

  // ── POST /delete — delete a file or explicitly recurse into a directory ──
  app.post("/delete", async (c) => {
    const deps = getDeps();
    const { fs } = deps;
    const body = await c.req.json<{ path: string; recursive?: boolean }>().catch(() => null);
    if (!body?.path) return c.json({ ok: false, error: "Missing path" }, 400);

    const direct = await directFor(body.path);
    if (direct) {
      if (!direct.key) return c.json({ ok: false, error: "Cannot delete a root directory" }, 400);
      try {
        const info = await direct.stat(direct.key);
        if (!info) return c.json({ ok: false, error: "Path not found" }, 404);
        if (info.type === "directory") {
          const count = (await direct.list(direct.key)).length;
          if (count > 0 && body.recursive !== true) {
            return c.json({
              ok: false,
              error: "Directory is not empty; recursive confirmation is required",
              data: { path: body.path, type: "directory", empty: false, entryCount: count },
            }, 409);
          }
        }
        await direct.remove(direct.key, { type: info.type, recursive: body.recursive === true });
      } catch (error) {
        return directFailure(c, error);
      }
      const removed = resolve(direct.root, direct.key);
      deps.emit("file:changed", { path: removed, dir: dirname(removed), action: "deleted", source: "server" });
      return c.json({ ok: true, data: { path: body.path } }, 200);
    }

    const roots = getAllowedRoots();
    const resolved = await resolveSandboxed(body.path, roots, fs);
    if (!resolved) {
      // a task output only in the bucket: its object and its index entry go
      const moved = await movedFor(body.path);
      if (moved) {
        try { await deps.outputs!.forget(moved.path); } catch (error) { return movedFailure(c, error); }
        deps.emit("file:changed", { path: moved.path, dir: dirname(moved.path), action: "deleted", source: "server" });
        return c.json({ ok: true, data: { path: body.path } }, 200);
      }
      return c.json({ ok: false, error: "Invalid or disallowed path" }, 400);
    }
    if (!(await fs.exists(resolved))) return c.json({ ok: false, error: "Path not found" }, 404);

    for (const root of roots) {
      if (resolved === root) return c.json({ ok: false, error: "Cannot delete a root directory" }, 400);
    }

    const s = await fs.stat(resolved);
    if (s.isDirectory) {
      const entries = await fs.readdir(resolved);
      if (entries.length > 0 && body.recursive !== true) {
        return c.json({
          ok: false,
          error: "Directory is not empty; recursive confirmation is required",
          data: { path: body.path, type: "directory", empty: false, entryCount: entries.length },
        }, 409);
      }
    }

    // bucket copies at or under it (moved or restored outputs) go first, so the index never outlives the file
    if (deps.outputs) { try { await deps.outputs.forget(resolved); } catch (error) { return movedFailure(c, error); } }
    await fs.remove(resolved);
    deps.emit("file:changed", { path: resolved, dir: dirname(resolved), action: "deleted", source: "server" });
    return c.json({ ok: true, data: { path: body.path } }, 200);
  });

  // ── GET /search — recursive flat filesystem listing ──
  app.get("/search", async (c) => {
    const deps = getDeps();
    const { fs } = deps;
    const query = (c.req.query("q") ?? "").toLowerCase();
    const agentDir = deps.agentWorkDir;
    const defaultRoot = agentDir !== deps.workDir ? relative(deps.workDir, agentDir) : ".";
    const root = c.req.query("root") ?? defaultRoot;
    const limitParam = c.req.query("limit");
    const limit = limitParam ? Math.min(Number(limitParam), 500) : 200;

    // Inside a bucket browsed directly: a recursive remote listing (searching from a project folder never descends into buckets)
    const direct = await directFor(root);
    if (direct) {
      try {
        const files = await direct.search(direct.key, query, limit);
        return c.json({ ok: true, data: { files, total: files.length } }, 200);
      } catch (error) {
        return directFailure(c, error);
      }
    }

    const roots = getAllowedRoots();
    const resolved = await resolveSandboxed(root, roots, fs);
    if (!resolved) return c.json({ ok: false, error: "Invalid or disallowed path" }, 400);

    const SKIP = new Set(["node_modules", ".git", ".next", "dist", "__pycache__", ".cache", POLPO_DIR_NAME]);
    const results: { name: string; path: string; type: "file" | "directory" }[] = [];
    // Searching from a project folder never descends into mounted buckets (only from inside one).
    const mountsDir = resolve(deps.polpoDir, "mounts");
    const startsInMount = resolved === mountsDir || resolved.startsWith(`${mountsDir}${sep}`);

    async function walk(dir: string, depth: number) {
      if (depth > 10 || results.length >= limit) return;
      if (!startsInMount && resolve(dir) === mountsDir) return;
      try {
        const entries = fs.readdirWithTypes
          ? await fs.readdirWithTypes(dir)
          : (await fs.readdir(dir)).map((n) => ({ name: n, isDirectory: false, isFile: true }));
        for (const e of entries) {
          if (results.length >= limit) return;
          if (SKIP.has(e.name)) continue;
          const relPath = toApiPath(relative(resolved!, resolve(dir, e.name)));
          if (e.isFile) {
            if (!query || e.name.toLowerCase().includes(query) || relPath.toLowerCase().includes(query)) {
              results.push({ name: e.name, path: relPath, type: "file" });
            }
          } else if (e.isDirectory) {
            if (!query || e.name.toLowerCase().includes(query) || relPath.toLowerCase().includes(query)) {
              results.push({ name: e.name, path: relPath, type: "directory" });
            }
            if (results.length >= limit) return;
            await walk(resolve(dir, e.name), depth + 1);
          }
        }
      } catch { /* unreadable dir */ }
    }

    await walk(resolved, 0);
    return c.json({ ok: true, data: { files: results, total: results.length } }, 200);
  });

  return app;
}
