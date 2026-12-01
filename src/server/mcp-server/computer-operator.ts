/**
 * Operator control of a remote computer (Daytona, E2B), the REST routes of
 * routes/computer-operator.ts as tools: its files (list, read, write, delete, mkdir, move), a
 * screenshot of its desktop, input and a browser window there (only while the person holds it:
 * polpo_computer_takeover first), SSH through the tailnet (on, off, the command and the policy rule)
 * and the operator terminals open on it (list, close; the shell itself is interactive: the
 * dashboard's Terminal tab, or `ssh` once SSH is on). Everything needs polpo:computers (or
 * polpo:admin); every change lands in the computer's activity.
 */
import { z } from "zod";
import { DESTRUCTIVE, READ, UPDATE, apiError, apiGet, apiSend, enc, fail, formatBytes, looseObject, ok, qs, unwrap, type McpDeps, type Register } from "./kit.js";
import type { RemoteDirListing, RemoteFilePreview } from "../../sandbox/computer-operator.js";
import type { ComputerSshStatus } from "../../sandbox/computer-ssh.js";
import type { ComputerTerminalSession } from "../computer-terminal-ws.js";

const notFound = (id: string) => fail(`There is no computer "${id}". List them with polpo_computers_list.`);
const offHint = (id: string) => `Start it with polpo_computer_control { id: "${id}", action: "start" }, then try again.`;

/** "drwxr-xr-x  4.0 KB  2026-11-30 10:00  name/" */
function listingText(l: RemoteDirListing): string {
  const head = [`${l.path}${l.disk ? ` — disk ${l.disk.mount}: ${formatBytes(l.disk.usedBytes)} used of ${formatBytes(l.disk.sizeBytes)} (${l.disk.usedPercent}%), ${formatBytes(l.disk.availBytes)} free` : ""}`];
  const rows = [...l.entries]
    .sort((a, b) => (a.type === "dir" ? 0 : 1) - (b.type === "dir" ? 0 : 1) || a.name.localeCompare(b.name))
    .map((e) => `${e.type === "dir" ? "d" : e.type === "link" ? "l" : "-"} ${e.mode.padStart(4)} ${formatBytes(e.totalSize ?? e.size).padStart(9)} ${e.mtime.slice(0, 16).replace("T", " ")}  ${e.name}${e.type === "dir" ? "/" : ""}`
      + `${e.target ? ` -> ${e.target}` : ""}${e.mount ? " [mount]" : ""}${e.volume ? " [volume]" : ""}`);
  const tail = [
    ...(l.truncated ? ["(more entries than listed)"] : []),
    ...(l.sizes === "partial" ? ["(sizes: du did not finish in time for every entry)"] : []),
    ...(l.mounts.length ? [`Mounts: ${l.mounts.join(", ")}`] : []),
  ];
  return [...head, ...(rows.length ? rows : ["(empty)"]), ...tail].join("\n");
}

function sshText(s: ComputerSshStatus): string {
  const state = s.state === "on" ? `on — connect from a tailnet device with: ${s.command ?? `ssh <user>@${s.node}`}`
    : s.state === "machine-off" ? `${s.enabled ? "enabled" : "off"} (the machine is not running${s.enabled ? ": applied when it starts" : ""})`
      : s.state === "unavailable" ? `unavailable: ${s.error ?? ""}` : s.state === "error" ? `error: ${s.error ?? ""}` : "off";
  const rule = s.policyRule ? `Tailnet policy rule (add it to the "ssh" list of your tailnet policy; Polpo cannot write it): ${JSON.stringify(s.policyRule)}` : "";
  return [`SSH through the tailnet on ${s.computerId}: ${state}`, s.node ? `Node: ${s.node}${s.tailnetIp ? ` (${s.tailnetIp})` : ""}` : "", s.allowed.length ? `Allowed: ${s.allowed.join(", ")}` : "", s.note ?? "", rule].filter(Boolean).join("\n");
}

export function registerComputerOperatorTools(tool: Register, deps: McpDeps): void {
  tool("computers", "polpo_computer_files", {
    title: "Browse a computer's files",
    description: "Look at the files of a remote computer's machine (it must be running: never started for this). action list (default): a directory "
      + "(path absolute; default the VM user's home) with type, size, date, permissions, mount points and volumes (/volumes/*), and the disk it is on "
      + "(size, used, free: a full disk shows here); sizes: true also adds up each entry (du, same disk, up to 25 s). action read: a text file's first 256 KB "
      + "(binary files are only described: download them from the dashboard, Computers → the computer → File). Paths must be absolute and normalized (no \"..\").",
    inputSchema: {
      id: z.string().min(1).describe("The computer's id (polpo_computers_list)"),
      action: z.enum(["list", "read"]).optional().describe("list (default) or read"),
      path: z.string().max(4096).optional().describe("Absolute path; list defaults to the home directory"),
      sizes: z.boolean().optional().describe("list: also compute each entry's total size (slower)"),
    },
    outputSchema: { listing: looseObject.optional(), file: looseObject.optional() },
    annotations: READ,
    scope: "polpo:computers",
  }, async ({ id, action = "list", path, sizes }) => {
    if (action === "read") {
      if (!path) return fail("Say which file to read (path).");
      const r = await apiGet(deps, `/computers/${enc(id)}/files/content${qs({ path })}`);
      if (!r.ok) return r.status === 404 && r.code === "NOT_FOUND" && /computer/.test(r.error) ? notFound(id) : apiError(r, `Reading ${path} on ${id}`, r.code === "MACHINE_OFF" ? offHint(id) : undefined);
      const f = r.data as RemoteFilePreview;
      const head = `${f.path} — ${formatBytes(f.size)}, changed ${f.mtime}${f.truncated ? ` (first ${formatBytes(f.text ? new TextEncoder().encode(f.text).byteLength : 0)} shown)` : ""}`;
      return ok(f.binary ? `${head}\nBinary file (${f.mime}): not shown as text; download it from the dashboard (Computers → ${id} → File).` : `${head}\n\n${f.text ?? ""}`, { file: f as unknown as Record<string, unknown> });
    }
    const r = await apiGet(deps, `/computers/${enc(id)}/files${qs({ path, sizes: sizes ? 1 : undefined })}`);
    if (!r.ok) return r.status === 404 && /There is no computer/.test(r.error) ? notFound(id) : apiError(r, `Listing ${path ?? "the home directory"} on ${id}`, r.code === "MACHINE_OFF" ? offHint(id) : undefined);
    const l = r.data as RemoteDirListing;
    return ok(listingText(l), { listing: l as unknown as Record<string, unknown> });
  });

  tool("computers", "polpo_computer_file_manage", {
    title: "Change a computer's files",
    description: "Change files on a remote computer's running machine: write (a text file from content, or content_base64 for bytes; up to 25 MB; "
      + "an existing file only with overwrite), mkdir, move (from path to to; an existing destination only with overwrite) or delete (needs confirm: true; "
      + "a non-empty directory also recursive: true; system directories like /, /etc, /usr, /volumes are never deleted). Every change lands in the computer's "
      + "activity. Ask the person before deleting or overwriting anything an agent may be using.",
    inputSchema: {
      id: z.string().min(1).describe("The computer's id"),
      action: z.enum(["write", "mkdir", "move", "delete"]).describe("What to do"),
      path: z.string().min(1).max(4096).describe("Absolute path (move: the source)"),
      to: z.string().max(4096).optional().describe("move: the new absolute path"),
      content: z.string().optional().describe("write: the text"),
      content_base64: z.string().optional().describe("write: the bytes, base64"),
      overwrite: z.boolean().optional().describe("write/move: replace an existing file"),
      recursive: z.boolean().optional().describe("delete: a directory with everything in it"),
      confirm: z.boolean().optional().describe("delete: true once the person agreed (it cannot be undone)"),
    },
    outputSchema: { result: looseObject },
    annotations: DESTRUCTIVE,
  }, async ({ id, action, path, to, content, content_base64, overwrite, recursive, confirm }) => {
    const hint = (r: { code?: string }) => (r.code === "MACHINE_OFF" ? offHint(id) : r.code === "CONFLICT" ? "Ask the person, then call again with overwrite (or recursive) as needed." : undefined);
    if (action === "write") {
      if (content === undefined && content_base64 === undefined) return fail("Give content (text) or content_base64 (bytes).");
      const bytes = content_base64 !== undefined ? new Uint8Array(Buffer.from(content_base64, "base64")) : new TextEncoder().encode(content);
      const res = await deps.api("PUT", `/api/v1/computers/${enc(id)}/files${qs({ path, overwrite: overwrite ? 1 : undefined })}`, bytes, { "Content-Type": "application/octet-stream" });
      const r = unwrap(res);
      if (!r.ok) return apiError(r, `Writing ${path} on ${id}`, hint(r));
      const d = r.data as { path: string; size: number; replaced: boolean };
      return ok(`${d.replaced ? "Replaced" : "Wrote"} ${d.path} on ${id} (${formatBytes(d.size)}).`, { result: d });
    }
    if (action === "mkdir") {
      const r = await apiSend(deps, "POST", `/computers/${enc(id)}/files/mkdir`, { path });
      if (!r.ok) return apiError(r, `Creating ${path} on ${id}`, hint(r));
      const d = r.data as { path: string; created: boolean };
      return ok(d.created ? `Created ${d.path} on ${id}.` : `${d.path} already exists on ${id}.`, { result: d });
    }
    if (action === "move") {
      if (!to) return fail("Give the new path (to).");
      const r = await apiSend(deps, "POST", `/computers/${enc(id)}/files/move`, { from: path, to, ...(overwrite ? { overwrite: true } : {}) });
      if (!r.ok) return apiError(r, `Moving ${path} on ${id}`, hint(r));
      return ok(`Moved ${path} to ${to} on ${id}.`, { result: r.data as Record<string, unknown> });
    }
    if (confirm !== true) return fail(`Deleting ${path} on ${id} cannot be undone: ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "DELETE", `/computers/${enc(id)}/files${qs({ path })}`, { confirm: true, ...(recursive ? { recursive: true } : {}) });
    if (!r.ok) return apiError(r, `Deleting ${path} on ${id}`, hint(r));
    return ok(`Deleted ${path} on ${id}.`, { result: r.data as Record<string, unknown> });
  });

  tool("computers", "polpo_computer_screenshot", {
    title: "Screenshot of a computer's desktop",
    description: "A PNG of a remote computer's desktop (Daytona v2: the display its agents' headed browsers and the live view use). The machine must be running "
      + "and its desktop up (polpo_computer_desktop action start). Read-only: it never moves the mouse or takes control.",
    inputSchema: { id: z.string().min(1).describe("The computer's id") },
    outputSchema: { computerId: z.string(), mimeType: z.string(), bytes: z.number() },
    annotations: READ,
    scope: "polpo:computers",
  }, async ({ id }) => {
    const res = await deps.api("GET", `/api/v1/computers/${enc(id)}/screenshot`);
    if (res.status >= 400) {
      const r = unwrap(res);
      if (r.ok) return fail(`Screenshot of ${id}: HTTP ${res.status}`);
      return r.status === 404 ? notFound(id) : apiError(r, `Screenshot of ${id}`, r.code === "NO_DISPLAY" ? `Start the live view: polpo_computer_desktop { id: "${id}", action: "start" }.` : r.code === "MACHINE_OFF" ? offHint(id) : undefined);
    }
    const bytes = res.bytes ?? new Uint8Array();
    return { content: [{ type: "image" as const, data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" }, { type: "text" as const, text: `Desktop of ${id} (${formatBytes(bytes.byteLength)} PNG).` }], structuredContent: { computerId: id, mimeType: "image/png", bytes: bytes.byteLength } };
  });

  tool("computers", "polpo_computer_input", {
    title: "Use a computer's desktop",
    description: "Act on a remote computer's desktop as the person holding it: click, double_click, right_click or move at x,y; type text; key (xdotool names "
      + "joined with +, e.g. \"ctrl+l\", \"Return\"); scroll (direction, amount); open_url: a Chrome window on its desktop with url (the operator's own profile, "
      + "never an agent's). Only while the person holds the computer: call polpo_computer_takeover first (the agent's browser waits) and "
      + "polpo_computer_release afterwards; refused with NOT_HELD otherwise, so it never fights the agent. Take a polpo_computer_screenshot to see the screen.",
    inputSchema: {
      id: z.string().min(1).describe("The computer's id"),
      action: z.enum(["click", "double_click", "right_click", "move", "type", "key", "scroll", "open_url"]).describe("What to do"),
      x: z.number().int().min(0).optional().describe("Pixel column (from the left)"),
      y: z.number().int().min(0).optional().describe("Pixel row (from the top)"),
      text: z.string().max(2000).optional().describe("type: the text (never a password the person did not give you for this)"),
      keys: z.string().max(200).optional().describe("key: e.g. \"ctrl+l\", \"Return\", \"alt+Tab\""),
      direction: z.enum(["up", "down", "left", "right"]).optional().describe("scroll direction (default down)"),
      amount: z.number().int().min(1).max(50).optional().describe("scroll: wheel clicks (default 3)"),
      url: z.string().max(4000).optional().describe("open_url: an http(s) URL"),
    },
    outputSchema: { result: looseObject },
    annotations: UPDATE,
  }, async ({ id, action, url, ...rest }) => {
    const r = action === "open_url"
      ? await apiSend(deps, "POST", `/computers/${enc(id)}/browser/open`, { url })
      : await apiSend(deps, "POST", `/computers/${enc(id)}/input`, { action, ...rest });
    if (!r.ok) {
      if (r.status === 404 && /There is no computer/.test(r.error)) return notFound(id);
      return apiError(r, `${action} on ${id}`, r.code === "NOT_HELD" ? `Take control first: polpo_computer_takeover { id: "${id}" } (then give it back with polpo_computer_release).` : r.code === "NO_DISPLAY" ? `Start the live view: polpo_computer_desktop { id: "${id}", action: "start" }.` : undefined);
    }
    return ok(action === "open_url" ? `Opened ${(r.data as { url: string }).url} on ${id}'s desktop.` : `Done: ${action}${rest.x !== undefined ? ` at ${rest.x},${rest.y}` : ""} on ${id}.`, { result: r.data as Record<string, unknown> });
  });

  tool("computers", "polpo_computer_ssh", {
    title: "SSH into a computer through the tailnet",
    description: "Tailscale SSH on a remote computer (off by default): status (default) says whether it is on, the node name, the command to type on one of the "
      + "person's tailnet devices (ssh <user>@<node>) and the rule their tailnet policy needs (Polpo cannot write the policy: the person adds it). "
      + "enable turns it on (saved; applied now when the machine runs, else when it starts: the VM joins the tailnet with --ssh), with allowed: the tailnet "
      + "users (emails), group:x, tag:x or autogroup:x the rule should let in. disable turns it off. No public port, no key stored by Polpo. Needs settings.tailscale.",
    inputSchema: {
      id: z.string().min(1).describe("The computer's id"),
      action: z.enum(["status", "enable", "disable"]).optional().describe("status (default), enable or disable"),
      allowed: z.array(z.string().min(1)).max(50).optional().describe("enable: who may connect, e.g. [\"you@example.com\"]"),
    },
    outputSchema: { ssh: looseObject },
    annotations: UPDATE,
  }, async ({ id, action = "status", allowed }) => {
    const r = action === "status"
      ? await apiGet(deps, `/computers/${enc(id)}/ssh`)
      : await apiSend(deps, "PUT", `/computers/${enc(id)}/ssh`, { enabled: action === "enable", ...(allowed ? { allowed } : {}) });
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `SSH of ${id}`);
    const s = r.data as ComputerSshStatus;
    return ok(sshText(s), { ssh: s as unknown as Record<string, unknown> });
  });

  tool("computers", "polpo_computer_terminals", {
    title: "Operator terminals on a computer",
    description: "The interactive shells people opened on a remote computer (dashboard: Computers → the computer → Terminale): who opened each and since when. "
      + "action close ends one (session id): its shell is killed. Typing into a shell happens in the dashboard (or over SSH), never through this tool.",
    inputSchema: {
      id: z.string().min(1).describe("The computer's id"),
      action: z.enum(["list", "close"]).optional().describe("list (default) or close"),
      session: z.string().min(1).max(80).optional().describe("close: the session id"),
    },
    outputSchema: { sessions: z.array(looseObject).optional(), closed: z.string().optional() },
    annotations: UPDATE,
  }, async ({ id, action = "list", session }) => {
    if (action === "close") {
      if (!session) return fail("Say which session to close (session).");
      const r = await apiSend(deps, "DELETE", `/computers/${enc(id)}/terminal/${enc(session)}`);
      if (!r.ok) return apiError(r, `Closing terminal ${session} on ${id}`);
      return ok(`Closed terminal ${session} on ${id}.`, { closed: session });
    }
    const r = await apiGet(deps, `/computers/${enc(id)}/terminal`);
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Terminals on ${id}`);
    const sessions = (r.data as { sessions: ComputerTerminalSession[] }).sessions;
    return ok(sessions.length
      ? sessions.map((s) => `- ${s.sessionId}: opened by ${s.openedBy} at ${s.startedAt}, ${s.clients} connected`).join("\n")
      : `No terminal is open on ${id}.`, { sessions: sessions as unknown as Record<string, unknown>[] });
  });
}
