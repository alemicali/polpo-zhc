/**
 * HTTP/Fetch tools for agent network access.
 *
 * Provides structured HTTP capabilities so agents can:
 * - Fetch web pages and API endpoints
 * - Make REST API calls (GET, POST, PUT, DELETE, PATCH)
 * - Download files from URLs
 *
 * Uses Node.js native fetch (available since Node 18).
 * Enforces output size limits and timeout controls.
 */

import { resolve } from "node:path";
import type { FileSystem } from "@polpo-ai/core/filesystem";
import { Type } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { resolveAllowedPaths, assertPathAllowed } from "./path-sandbox.js";
import { assertUrlAllowed } from "./ssrf-guard.js";
import { offloadToolOutput, resolveToolOutputDir } from "./tool-output.js";
import { toolFs, writeBytes } from "./tool-fs.js";

/** Text bodies above this are saved in full to a file; the model gets head + tail + path. */
const MAX_RESPONSE_BYTES = 30_000;
const DEFAULT_TIMEOUT = 30_000;

// ─── Tool: http_fetch (public internet only: an agent endpoint's user turn) ───

/**
 * http_fetch for a turn run for an app's user: same parameters, but only public addresses (checked
 * on the connection itself and on every redirect), no proxies, nothing written to disk.
 */
export function createPublicHttpFetchTool(): AgentTool<typeof HttpFetchSchema> {
  return {
    name: "http_fetch",
    label: "HTTP Fetch",
    description: "Make an HTTP request to a public URL (GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS) with optional headers and body. " +
      "Returns status code, response headers and body (text up to 30,000 characters). Private and internal addresses are not reachable.",
    parameters: HttpFetchSchema,
    async execute(_id, params, signal) {
      try {
        const { publicFetch } = await import("./public-fetch.js");
        const res = await publicFetch(params.url, {
          method: params.method ?? "GET", ...(params.headers ? { headers: params.headers } : {}),
          ...(params.body !== undefined ? { body: params.body } : {}),
          timeoutMs: Math.min(Math.max(params.timeout ?? DEFAULT_TIMEOUT, 1000), 60_000),
          ...(signal ? { signal } : {}), maxBytes: 2_000_000,
        });
        const contentType = String(res.headers["content-type"] ?? "");
        const isText = /text|json|xml|javascript|html|css|svg/.test(contentType);
        let body = isText ? res.body.toString("utf8") : `[Binary response: ${res.body.length} bytes, content-type: ${contentType}]`;
        if (isText && body.length > MAX_RESPONSE_BYTES) body = body.slice(0, MAX_RESPONSE_BYTES) + `\n… [truncated: ${body.length} characters in all]`;
        const keep = ["content-type", "content-length", "location", "cache-control", "x-ratelimit-remaining", "retry-after"];
        const headers = Object.fromEntries(Object.entries(res.headers).filter(([k]) => keep.includes(k)));
        return {
          content: [{ type: "text", text: [`Status: ${res.status} ${res.statusText}`, `Headers: ${JSON.stringify(headers)}`, "", body].join("\n") }],
          details: { status: res.status, url: res.url, ...(res.truncated ? { truncated: true } : {}) },
        };
      } catch (err: any) {
        return { content: [{ type: "text", text: `Error: ${err?.message ?? String(err)}` }], details: { error: "fetch_failed" } };
      }
    },
  };
}

// ─── Tool: http_fetch ───

const HttpFetchSchema = Type.Object({
  url: Type.String({ description: "URL to fetch (must be http:// or https://)" }),
  method: Type.Optional(Type.Union([
    Type.Literal("GET"),
    Type.Literal("POST"),
    Type.Literal("PUT"),
    Type.Literal("DELETE"),
    Type.Literal("PATCH"),
    Type.Literal("HEAD"),
    Type.Literal("OPTIONS"),
  ], { description: "HTTP method (default: GET)" })),
  headers: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Request headers as key-value pairs" })),
  body: Type.Optional(Type.String({ description: "Request body (for POST/PUT/PATCH). Use JSON string for JSON APIs." })),
  timeout: Type.Optional(Type.Number({ description: "Timeout in milliseconds (default: 30000)" })),
});

function createHttpFetchTool(toolOutputDir: string, fs?: FileSystem): AgentTool<typeof HttpFetchSchema> {
  return {
    name: "http_fetch",
    label: "HTTP Fetch",
    description: "Make an HTTP request to a URL. Supports all HTTP methods, custom headers, and request bodies. " +
      "Returns status code, response headers, and body. Use for API calls, fetching web pages, or checking endpoints.",
    parameters: HttpFetchSchema,
    async execute(_id, params, signal) {
      const url = params.url;
      if (!url.startsWith("http://") && !url.startsWith("https://")) {
        return {
          content: [{ type: "text", text: "Error: URL must start with http:// or https://" }],
          details: { error: "invalid_url" },
        };
      }

      try {
        assertUrlAllowed(url);
      } catch (err: any) {
        return {
          content: [{ type: "text", text: `Error: ${err.message}` }],
          details: { error: "ssrf_blocked" },
        };
      }

      const method = params.method ?? "GET";
      const timeout = params.timeout ?? DEFAULT_TIMEOUT;

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);

        // Combine external signal with timeout
        if (signal) {
          signal.addEventListener("abort", () => controller.abort(), { once: true });
        }

        const response = await fetch(url, {
          method,
          headers: params.headers,
          body: params.body,
          signal: controller.signal,
          redirect: "follow",
        });

        clearTimeout(timer);

        const contentType = response.headers.get("content-type") ?? "";
        const isText = contentType.includes("text") || contentType.includes("json") ||
          contentType.includes("xml") || contentType.includes("javascript") ||
          contentType.includes("html") || contentType.includes("css") ||
          contentType.includes("svg");

        let body: string;
        let offloaded: { path?: string; totalBytes: number; totalLines: number } | undefined;
        if (isText) {
          const text = await response.text();
          const off = await offloadToolOutput(text, { tool: "http_fetch", dir: toolOutputDir, maxChars: MAX_RESPONSE_BYTES, fs });
          body = off.text;
          if (off.offloaded) offloaded = { path: off.path, totalBytes: off.totalBytes, totalLines: off.totalLines };
        } else {
          const buffer = await response.arrayBuffer();
          body = `[Binary response: ${buffer.byteLength} bytes, content-type: ${contentType}]`;
        }

        // Extract relevant response headers
        const responseHeaders: Record<string, string> = {};
        for (const [key, value] of response.headers.entries()) {
          if (["content-type", "content-length", "location", "set-cookie",
               "cache-control", "x-ratelimit-remaining", "retry-after"].includes(key.toLowerCase())) {
            responseHeaders[key] = value;
          }
        }

        const resultText = [
          `Status: ${response.status} ${response.statusText}`,
          `Headers: ${JSON.stringify(responseHeaders)}`,
          ``,
          body,
        ].join("\n");

        return {
          content: [{ type: "text", text: resultText }],
          details: {
            url,
            method,
            status: response.status,
            statusText: response.statusText,
            headers: responseHeaders,
            bodyLength: body.length,
            ...(offloaded ? { outputPath: offloaded.path, outputBytes: offloaded.totalBytes, outputLines: offloaded.totalLines } : {}),
          },
        };
      } catch (err: any) {
        const message = err.name === "AbortError" ? "Request timed out" : err.message;
        return {
          content: [{ type: "text", text: `HTTP error: ${message}` }],
          details: { url, method, error: message },
        };
      }
    },
  };
}

// ─── Tool: http_download ───

const HttpDownloadSchema = Type.Object({
  url: Type.String({ description: "URL to download from" }),
  path: Type.String({ description: "Local file path to save the downloaded content" }),
  headers: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Optional request headers" })),
});

function createHttpDownloadTool(cwd: string, sandbox: string[], fs: FileSystem): AgentTool<typeof HttpDownloadSchema> {
  return {
    name: "http_download",
    label: "HTTP Download",
    description: "Download a file from a URL and save it locally. Use for downloading assets, binaries, or data files.",
    parameters: HttpDownloadSchema,
    async execute(_id, params, signal) {
      const url = params.url;
      if (!url.startsWith("http://") && !url.startsWith("https://")) {
        return {
          content: [{ type: "text", text: "Error: URL must start with http:// or https://" }],
          details: { error: "invalid_url" },
        };
      }

      try {
        assertUrlAllowed(url);
      } catch (err: any) {
        return {
          content: [{ type: "text", text: `Error: ${err.message}` }],
          details: { error: "ssrf_blocked" },
        };
      }

      const filePath = resolve(cwd, params.path);
      assertPathAllowed(filePath, sandbox, "http_download");

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 120_000); // 2 min for downloads

        if (signal) {
          signal.addEventListener("abort", () => controller.abort(), { once: true });
        }

        const response = await fetch(url, {
          headers: params.headers,
          signal: controller.signal,
          redirect: "follow",
        });

        clearTimeout(timer);

        if (!response.ok) {
          return {
            content: [{ type: "text", text: `Download failed: ${response.status} ${response.statusText}` }],
            details: { url, status: response.status, error: "http_error" },
          };
        }

        const buffer = Buffer.from(await response.arrayBuffer());
        await writeBytes(fs, filePath, buffer);

        return {
          content: [{ type: "text", text: `Downloaded ${buffer.byteLength} bytes to ${filePath}` }],
          details: { url, path: filePath, bytes: buffer.byteLength },
        };
      } catch (err: any) {
        const message = err.name === "AbortError" ? "Download timed out" : err.message;
        return {
          content: [{ type: "text", text: `Download error: ${message}` }],
          details: { url, error: message },
        };
      }
    },
  };
}

// ─── Factory ───

export type HttpToolName = "http_fetch" | "http_download";

export const ALL_HTTP_TOOL_NAMES: HttpToolName[] = ["http_fetch", "http_download"];

/**
 * Create HTTP tools for network access.
 *
 * @param cwd - Working directory for resolving download paths
 * @param allowedPaths - Sandbox paths for download destination validation
 * @param allowedTools - Optional filter
 * @param toolOutputDir - Where large response bodies are saved (default: resolveToolOutputDir())
 * @param fs - Where downloads are saved (default: this machine's disk)
 */
export function createHttpTools(
  cwd: string,
  allowedPaths?: string[],
  allowedTools?: string[],
  toolOutputDir: string = resolveToolOutputDir(),
  fs?: FileSystem,
): AgentTool<any>[] {
  const sandbox = resolveAllowedPaths(cwd, allowedPaths);

  const factories: Record<HttpToolName, () => AgentTool<any>> = {
    http_fetch: () => createHttpFetchTool(toolOutputDir, fs),
    http_download: () => createHttpDownloadTool(cwd, sandbox, toolFs(fs)),
  };

  const names = allowedTools
    ? ALL_HTTP_TOOL_NAMES.filter(n => allowedTools.some(a => a.toLowerCase() === n))
    : ALL_HTTP_TOOL_NAMES;

  return names.map(n => factories[n]());
}
