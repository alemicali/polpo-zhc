/**
 * Operator control of a remote computer (Daytona, E2B) — thin client for the operator routes under
 * /api/v1/computers/:id: files, screenshot and input (computer use), SSH through the tailnet,
 * operator terminals.
 *
 * Same envelope ({ ok, data } / { ok: false, error, code }) and auth (session cookie, API key) as
 * computers-api.ts; errors are ComputerRequestError with the server's code (MACHINE_OFF, CONFLICT,
 * NOT_HELD, NO_DISPLAY, SSH_UNAVAILABLE, FORBIDDEN…).
 */
import { apiUrl, config } from "@/lib/config";
import { ComputerRequestError } from "@/lib/computers-api";
import type { ComputerDirListing, ComputerFilePreview, ComputerInput, ComputerSshStatus, ComputerTerminalSession } from "@polpo-ai/react";

export type { ComputerDirListing, ComputerFileEntry, ComputerFilePreview, ComputerInput, ComputerSshStatus, ComputerTerminalSession } from "@polpo-ai/react";

/** The largest file the dashboard uploads (the server refuses more). */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const at = (id: string) => `/computers/${encodeURIComponent(id)}`;

function authHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  if (config.apiKey) headers.set("authorization", `Bearer ${config.apiKey}`);
  return headers;
}

async function errorOf(response: Response, fallback: string): Promise<ComputerRequestError> {
  const body = await response.json().catch(() => null) as { error?: unknown; code?: unknown; details?: unknown } | null;
  const message = typeof body?.error === "string" ? body.error : (body?.error as { message?: string } | undefined)?.message;
  return new ComputerRequestError(message || `${fallback} (${response.status})`, typeof body?.code === "string" ? body.code : undefined, body?.details);
}

async function send(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(apiUrl(`/api/v1${path}`), { ...init, headers: authHeaders(init?.headers), credentials: "include" });
  } catch {
    throw new Error("Impossibile raggiungere il server Polpo");
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && typeof init.body === "string") headers.set("content-type", "application/json");
  const response = await send(path, { ...init, headers });
  const body = await response.clone().json().catch(() => null) as { ok?: boolean; data?: unknown } | null;
  if (!response.ok || !body?.ok) throw await errorOf(response, "Richiesta non riuscita");
  return body.data as T;
}

const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

/** An absolute URL the browser can open directly (download links): the API key rides as a query param when there is one. */
function directUrl(path: string): string {
  const url = new URL(apiUrl(`/api/v1${path}`), window.location.origin);
  if (config.apiKey) url.searchParams.set("api_key", config.apiKey);
  return url.toString();
}

export const computerOperatorApi = {
  /** A directory (no path: the VM user's home); sizes: what is under each entry. 409 MACHINE_OFF when it is not running. */
  list: (id: string, o: { path?: string; sizes?: boolean } = {}) => {
    const q = new URLSearchParams();
    if (o.path) q.set("path", o.path);
    if (o.sizes) q.set("sizes", "1");
    const qs = q.toString();
    return request<ComputerDirListing>(`${at(id)}/files${qs ? `?${qs}` : ""}`);
  },
  /** A text file's beginning (binary files: binary true, download them). */
  preview: (id: string, path: string) => request<ComputerFilePreview>(`${at(id)}/files/content?path=${encodeURIComponent(path)}`),
  /** The URL a file downloads from (an <a download> link). */
  downloadUrl: (id: string, path: string) => directUrl(`${at(id)}/files/download?path=${encodeURIComponent(path)}`),
  /** Upload a file to its full path (at most 25 MB); 409 CONFLICT when it exists and overwrite is not set. */
  upload: (id: string, path: string, data: Blob, o: { overwrite?: boolean } = {}) =>
    request<{ path: string; size: number; replaced: boolean }>(`${at(id)}/files?path=${encodeURIComponent(path)}${o.overwrite ? "&overwrite=1" : ""}`, {
      method: "PUT", body: data, headers: { "content-type": "application/octet-stream" },
    }),
  /** Delete a file or a directory (recursive: with what is in it). 409 CONFLICT: a directory not empty; 403: a system directory. */
  remove: (id: string, path: string, o: { recursive?: boolean } = {}) =>
    request<{ deleted: string; type: string }>(`${at(id)}/files?path=${encodeURIComponent(path)}`, json("DELETE", { confirm: true, ...(o.recursive ? { recursive: true } : {}) })),
  mkdir: (id: string, path: string) => request<{ path: string; created: boolean }>(`${at(id)}/files/mkdir`, json("POST", { path })),
  move: (id: string, from: string, to: string, o: { overwrite?: boolean } = {}) =>
    request<{ from: string; to: string }>(`${at(id)}/files/move`, json("POST", { from, to, ...(o.overwrite ? { overwrite: true } : {}) })),

  /** A PNG of the desktop (Daytona v2; 409 NO_DISPLAY when the live view is not running). */
  screenshot: async (id: string): Promise<Blob> => {
    const response = await send(`${at(id)}/screenshot`);
    if (!response.ok) throw await errorOf(response, "Cattura non riuscita");
    return response.blob();
  },
  /** Click, type, keys, scroll: only while this person holds control (409 NOT_HELD). */
  input: (id: string, input: ComputerInput) => request<{ done: string; x?: number; y?: number }>(`${at(id)}/input`, json("POST", input)),
  openBrowser: (id: string, url: string) => request<{ url: string }>(`${at(id)}/browser/open`, json("POST", { url })),

  ssh: (id: string) => request<ComputerSshStatus>(`${at(id)}/ssh`),
  /** 409 SSH_UNAVAILABLE when Tailscale is not set up on the instance. */
  setSsh: (id: string, o: { enabled: boolean; allowed?: string[] }) => request<ComputerSshStatus>(`${at(id)}/ssh`, json("PUT", o)),

  terminals: (id: string) => request<{ sessions: ComputerTerminalSession[]; path: string }>(`${at(id)}/terminal`),
  closeTerminal: (id: string, session: string) => request<{ closed: string }>(`${at(id)}/terminal/${encodeURIComponent(session)}`, json("DELETE")),
};

/** The WebSocket path of a computer's operator terminal (TerminalSession wsPath). */
export const computerTerminalWsPath = (id: string) => `/api/v1${at(id)}/terminal/ws`;

/** The server's error code (MACHINE_OFF, CONFLICT…), if any. */
export const errorCode = (e: unknown): string | undefined => (e instanceof ComputerRequestError ? e.code : (e as { code?: string } | null)?.code);
