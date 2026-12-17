/**
 * Computers: persistent machines agents work on (a Daytona or E2B machine that keeps its files,
 * installed tools and browser profile between chats and tasks). List with live status, create or
 * change, start/stop/restart/reset, delete; a computer's live view (polpo_computer_desktop: status,
 * start, stop, the agents waiting for a person) and take control (polpo_computer_takeover,
 * polpo_computer_release); never a VNC password (it never leaves the server). Changes need polpo:computers (or polpo:admin) (they cost money and change
 * where agents run); reset and delete need confirm: true. Its disk without SSH: polpo_computer_disk (what fills it),
 * polpo_computer_disk_clean (safe targets only, confirm: true) and polpo_computer_exec (one command; polpo:admin, confirm: true).
 */
import { describeTakeoverWait } from "../../sandbox/computer-control.js";
import { z } from "zod";
import { sshAddress, type ComputerConfig } from "@polpo-ai/core";
import { describeComputerEgress, type ComputerEgressStatus } from "../../sandbox/computers.js";
import type { ComputerDetailView, EgressOverview } from "../routes/computers.js";
import { DISK_CLEAN_TARGETS, type DiskCleanResult, type DiskReport } from "../../sandbox/computer-disk.js";

type ComputerDetail = ComputerDetailView & { status: string };
import { DESTRUCTIVE, READ, UPDATE, apiError, apiGet, apiSend, confirmParam, enc, fail, looseObject, ok, type McpDeps, type Register } from "./kit.js";
import { setupHandoff } from "./setup.js";

type Computer = {
  id: string; name: string; kind: string; status: string; builtin?: boolean; snapshot?: string; image?: string; template?: string;
  lastUsedAt?: string; uptimeMinutes?: number; lastError?: string; agents?: Array<{ name: string; isDefault: boolean }>;
  lifecycle?: { idleStopMinutes?: number; autoArchiveDays?: number }; desktop?: { size?: string }; note?: string;
  connection?: ComputerConfig["connection"];
  maxConcurrentRuns?: number; concurrency?: { running: number; max?: number; agents?: Array<{ name: string; running: number }>; full?: boolean };
  lastSnapshot?: { at: string; diskBytes?: number; memoryBytes?: number }; notice?: string; warning?: string;
  broken?: { at: string; reason: string; snapshotName?: string };
  imageRef?: { image: string; version?: string };
  egress?: string; egressMode?: "browser" | "full"; egressFailurePolicy?: string; egressDirect?: string[];
  egressStatus?: { proxy: string; mode: string; failurePolicy: string; state?: string; exitIp?: string; checkedAt?: string; error?: string };
  registryImage?: { image: string; name?: string; requested: string; version?: string; providerName?: string; target?: string; build?: { status: string }; production?: string; newer?: string; warning?: string };
  persistLogins?: boolean;
  logins?: ComputerLogins;
};

/** Its sign-ins kept across a recreation (GET /computers/:id/logins; never their contents). */
type ComputerLogins = {
  enabled: boolean; at?: string; bytes?: number; entries?: number; tier?: "full" | "essential"; sources?: string[]; profiles?: string[];
  restoredAt?: string; lastError?: string; lastErrorAt?: string; note?: string;
};

/** "kept: copy of 2026-12-06T10:00:00Z (412 KB, 37 files; browser profiles nina)" */
export function loginsLine(l: ComputerLogins | undefined): string {
  if (!l) return "";
  if (!l.enabled) return "not kept across a recreation (persistLogins false): a new machine starts signed out";
  const copy = l.at
    ? `copy of ${l.at} (${l.bytes !== undefined ? `${Math.max(1, Math.round(l.bytes / 1024))} KB, ` : ""}${l.entries ?? 0} files${l.tier === "essential" ? ", without IndexedDB / Session Storage (over the size cap)" : ""}`
      + `${l.profiles?.length ? `; browser profiles ${l.profiles.join(", ")}` : ""}${l.sources?.length ? `; from ${l.sources.join(", ")}` : ""})`
    : "no copy yet (taken while it runs)";
  return `kept across a recreation: ${copy}${l.restoredAt ? `; last put back ${l.restoredAt}` : ""}${l.lastError ? `; last failure ${l.lastErrorAt ?? ""}: ${l.lastError}` : ""}`;
}

/** "image python-data 1.2.0 (newer 1.3.0 published)" */
function registryLine(c: Computer): string {
  const r = c.registryImage;
  if (!r) return c.imageRef ? `image ${c.imageRef.image} ${c.imageRef.version ?? "latest"}` : "";
  return `image ${r.image} ${r.version ?? r.requested}${r.requested === "latest" ? " (latest)" : ""}${r.build ? ` [${r.build.status} on its provider]` : ""}${r.newer ? ` (newer ${r.newer} published)` : ""}`;
}

/** A provider webhook delivery, as the event log keeps it (sandbox/computer-webhook-events.ts). */
type WebhookEvent = {
  id: string; receivedAt: string; outcome: string; reason?: string; httpStatus: number; signature: string; eventType?: string;
  deliveryId?: string; sandboxId?: string; snapshotName?: string; computerId?: string; providerState?: { from?: string; to?: string };
  statusChange?: { from?: string; to?: string; error?: string; appliedAt?: string }; action?: string; processingMs: number; bytes: number;
  payload?: unknown; payloadTruncated?: boolean;
};

/** "2026-11-23T10:00:00Z accepted sandbox.state.updated sandbox abc (started → stopped) → computer nina: running → stopped" */
function eventLine(e: WebhookEvent): string {
  const states = e.providerState ? [e.providerState.from, e.providerState.to].filter(Boolean).join(" → ") : "";
  const status = e.statusChange?.to && e.statusChange.to !== e.statusChange.from ? `: ${e.statusChange.from ?? "?"} → ${e.statusChange.to}` : "";
  return [
    e.receivedAt, e.outcome, e.eventType ?? "(no type)",
    e.sandboxId ? `sandbox ${e.sandboxId}` : e.snapshotName ? `snapshot ${e.snapshotName}` : "",
    states ? `(${states})` : "",
    e.computerId ? `→ computer ${e.computerId}${status}` : "",
    e.reason ? `— ${e.reason}` : "",
  ].filter(Boolean).join(" ");
}

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB`;

/** "snapshot 2026-11-21T22:18:55Z (0.2 GB memory + 1.4 GB disk)" */
function snapshotLine(s: NonNullable<Computer["lastSnapshot"]>): string {
  const sizes = [s.memoryBytes !== undefined ? `${gb(s.memoryBytes)} memory` : "", s.diskBytes !== undefined ? `${gb(s.diskBytes)} disk` : ""].filter(Boolean).join(" + ");
  return `last snapshot ${s.at}${sizes ? ` (${sizes})` : ""}`;
}

const computerItem = z.object({ id: z.string(), name: z.string(), kind: z.string(), status: z.string() }).passthrough();

/** "runs 2/2 (full: nina 2)", "runs 1 (no cap)" */
export function concurrencyLine(c: Pick<Computer, "concurrency" | "maxConcurrentRuns">): string {
  const k = c.concurrency;
  const max = k?.max ?? c.maxConcurrentRuns;
  const running = k?.running ?? 0;
  const who = (k?.agents ?? []).map((a) => `${a.name} ${a.running}`).join(", ");
  return `runs ${max ? `${running}/${max}${running >= max ? " (full: new tasks wait)" : ""}` : `${running} (no cap)`}${who ? ` [${who}]` : ""}`;
}

/** "egress home: all traffic, policy block, active (exit 93.1.2.3)" */
export function egressLine(c: Pick<Computer, "egress" | "egressStatus" | "egressDirect">): string {
  const e = c.egressStatus;
  const direct = c.egressDirect?.length ? `direct: ${c.egressDirect.join(", ")}` : "";
  if (!e) return c.egress ? `egress ${c.egress}${direct ? ` (${direct})` : ""}` : "";
  return `egress ${e.proxy}: ${e.mode === "full" ? "all traffic" : "browser only"}, policy ${e.failurePolicy}`
    + `${direct ? `, ${direct}${e.mode === "full" ? "" : " (used in full mode only)"}` : ""}`
    + `${e.state ? `, ${e.state}` : ""}${e.exitIp ? ` (exit ${e.exitIp})` : ""}${e.error ? ` — ${e.error}` : ""}`;
}

const line = (c: Computer) => {
  const image = c.connection ? sshAddress(c) ?? "" : c.imageRef ? registryLine(c) : c.snapshot ? `snapshot ${c.snapshot}` : c.image ? `image ${c.image}` : c.template ? `template ${c.template}` : "";
  const users = (c.agents ?? []).map((a) => `${a.name}${a.isDefault ? " (default)" : ""}`).join(", ");
  return `- ${c.id}${c.builtin ? " (this server)" : ` "${c.name}"`} [${c.kind}${image ? `, ${image}` : ""}]: ${c.status}${c.status === "hibernated" ? " (resumes in a few seconds on its next use)" : c.status === "deleted" ? " (deleted at the provider: its next use makes a new machine from the image)" : c.status === "unreachable" ? " (the SSH machine does not answer: checked again on its next use)" : ""}`
    + `${c.lastUsedAt ? `, last used ${c.lastUsedAt}` : ""}${c.uptimeMinutes ? `, ${c.uptimeMinutes} min running so far` : ""}`
    + `${c.lastSnapshot ? `, ${snapshotLine(c.lastSnapshot)}` : ""}${c.notice ? `, note: ${c.notice}` : ""}`
    + `${c.broken ? `, BROKEN since ${c.broken.at} (${c.broken.reason}): its tasks are paused; polpo_computer_control action recover recreates it from its image` : c.lastError ? `, error: ${c.lastError}` : ""}${c.concurrency || c.maxConcurrentRuns ? ` · ${concurrencyLine(c)}` : ""}${users ? ` · agents: ${users}` : ""}`
    + `${c.egress ? ` · ${egressLine(c)}` : ""}`;
};

type TakeoverRequest = { id: string; computerId: string; agent: string; reason: string; url?: string; whatToDo?: string; createdAt: string; expiresAt: string; status: string; takenBy?: string; note?: string; taskId?: string; level?: "soft" | "hard"; parkedAt?: string };
type ControlView = { computerId: string; holder: "agent" | "person"; person?: string; since?: string; lastNote?: string; requests: TakeoverRequest[]; open: TakeoverRequest[] };
/** What the desktop routes answer (never a password: the server answers the VM's VNC authentication itself). */
type DesktopView = { desktop: { state: string; display: string; size?: string; note?: string; error?: string; startedAt?: string; processes?: Record<string, unknown> }; control: ControlView };

function desktopLine(id: string, d: DesktopView["desktop"]): string {
  const what = d.state === "running" ? `running${d.startedAt ? ` since ${d.startedAt}` : ""} (open it in the dashboard: Computers → ${id} → Live)`
    : d.state === "machine-off" ? "off: its machine is not running (start starts it)" : d.state === "unsupported" ? "not available" : "stopped";
  const session = d.processes?.session === "xfce" ? "XFCE desktop" : d.processes?.session === "openbox" ? "openbox (XFCE could not be installed)" : "";
  const screen = [d.size, session].filter(Boolean).join(", ");
  return `Live view of ${id}: ${what}${screen ? ` [${screen}]` : ""}${d.note ? `. ${d.note}` : ""}${d.error ? `. Error: ${d.error}` : ""}`;
}

function controlLine(c: ControlView): string {
  return c.holder === "person"
    ? `${c.person ?? "A person"} has control of ${c.computerId} since ${c.since ?? "?"} (its agents' browsers wait).`
    : `The agent has control of ${c.computerId}${c.lastNote ? ` (last note from a person: ${c.lastNote})` : ""}.`;
}

function requestLines(reqs: TakeoverRequest[]): string[] {
  return reqs.map((r) => `- [${r.id}] ${r.agent} on ${r.computerId}: ${r.status}${r.takenBy ? ` (${r.takenBy})` : ""} — ${r.reason}`
    + `${r.url ? ` · page ${r.url}` : ""}${r.whatToDo ? ` · to do: ${r.whatToDo}` : ""} · ${describeTakeoverWait(r)}${r.note ? ` · note: ${r.note}` : ""}${r.taskId ? ` · task ${r.taskId}` : ""}`);
}

const notFound = (id: string) => fail(`There is no computer "${id}". List them with polpo_computers_list.`);

/** "734 MB", "2.1 GB" */
export const size = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;

/** A disk report for people and the model (polpo_computer_disk, Polpo's computer_disk). */
export function diskReportText(d: DiskReport): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const f of d.filesystems) {
    const key = `${f.filesystem}|${f.mount}`;
    if (seen.has(key)) { lines.push(`${f.path}: same filesystem as above`); continue; }
    seen.add(key);
    lines.push(`${f.path} (${f.filesystem} on ${f.mount}): ${f.usedPercent}% used, ${size(f.availBytes)} free of ${size(f.sizeBytes)}${f.availBytes < 100 * 1024 ** 2 ? " — FULL" : ""}`);
  }
  if (d.top.length) {
    lines.push("Biggest directories:");
    for (const t of d.top.slice(0, 15)) lines.push(`- ${t.path}: ${size(t.bytes)}`);
  }
  if (d.deletedOpen.length) {
    lines.push("Deleted but still open (space returns when the process closes them or restarts):");
    for (const x of d.deletedOpen.slice(0, 10)) lines.push(`- ${x.path} ${size(x.bytes)} held by ${x.command} (pid ${x.pid})`);
  }
  const ups = d.polpoTemp.filter((p) => p.path.includes(".polpo-up-") || p.path.includes(".polpo-back-"));
  if (ups.length) lines.push(`Polpo transfer leftovers in /tmp: ${ups.length} (${size(ups.reduce((s, p) => s + p.bytes, 0))})`);
  lines.push(`Could be freed (polpo_computer_disk_clean): ${Object.entries(d.reclaimable).map(([t, r]) => `${t} ${size(r.bytes)} (${r.files} files)`).join(", ")}`);
  return lines.join("\n");
}

export function registerComputerTools(tool: Register, deps: McpDeps): void {
  tool("computers", "polpo_computers_list", {
    title: "List computers",
    description: "The computers agents work on: \"host\" (this server) and persistent machines (Daytona, E2B) with their live status "
      + "(running, stopped, paused, hibernated, archived, creating, error; missing = not created yet; deleted = its machine was deleted at the provider, outside Polpo: its next use or a reset makes a new one, without its files), last use, uptime (a rough cost signal), "
      + "the last snapshot (Daytona v2: time, memory and disk size), the runs on it now against its cap (maxConcurrentRuns: task runs and live harness sessions, all agents) and the agents using each. With id, one computer.",
    inputSchema: { id: z.string().optional().describe("One computer") },
    outputSchema: { items: z.array(computerItem) },
    annotations: READ,
  }, async ({ id }) => {
    const r = await apiGet(deps, id ? `/computers/${enc(id)}` : "/computers");
    if (!r.ok) return id && r.status === 404 ? notFound(id) : apiError(r, "Listing computers");
    const items = id ? [r.data as Computer] : ((r.data as { computers?: Computer[] })?.computers ?? []);
    return ok(items.map(line).join("\n"), { items });
  });

  tool("computers", "polpo_computer_get", {
    title: "Get a computer",
    description: "One computer in full, as its page shows it: live status, the agents using it, its snapshots (Daytona v2), what a new machine "
      + "is made from (image or snapshot, region, size), when it hibernates or stops by itself, its recent activity (status changes, wakes, "
      + "rotations, errors, a machine deleted at the provider), the agent harness sessions on it (Claude Code, Codex, OpenCode: state, turns, tokens, cost), "
      + "the recent task runs on it (agent, engine, model, status, duration, cost) and what was spent on it. Read-only: never starts it.",
    inputSchema: { id: z.string().min(1).describe("The computer's id (polpo_computers_list)") },
    outputSchema: { computer: computerItem },
    annotations: READ,
  }, async ({ id }) => {
    const r = await apiGet(deps, `/computers/${enc(id)}?detail=1`);
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Reading computer ${id}`);
    const c = r.data as Computer & ComputerDetail;
    const lines = [line(c).slice(2)];
    if (c.machine) {
      const m = c.machine;
      const size = m.resources ? [m.resources.cpus ? `${m.resources.cpus} CPU` : "", m.resources.memoryMb ? `${m.resources.memoryMb} MB memory` : "", m.resources.diskMb ? `${m.resources.diskMb} MB disk` : ""].filter(Boolean).join(", ") : "";
      lines.push(`New machine from: ${m.snapshot ? `snapshot ${m.snapshot}` : m.image ? `image ${m.image}` : m.template ? `template ${m.template}` : "the provider's default"}${m.region ? `, region ${m.region}` : ""}${size ? `, ${size}` : ""}`);
    }
    if (c.registryImage) {
      const r = c.registryImage;
      lines.push(`Computer image: ${r.name ? `${r.name} ` : ""}[${r.image}] ${r.version ?? "?"}${r.requested === "latest" ? " (follows production)" : " (pinned)"}${r.providerName ? ` → ${r.providerName}` : ""}`
        + `${r.build ? `, ${r.build.status} on ${r.target}` : r.target ? `, not built on ${r.target}` : ""}${r.newer ? `; a newer version is published: ${r.newer} (point imageRef at it and reset to use it)` : ""}`);
      if (r.warning) lines.push(`Warning: ${r.warning}`);
    }
    if (c.idleStopAt) lines.push(`${c.status === "running" && c.hibernate ? "Hibernates" : "Stops"} by itself at ${c.idleStopAt} unless used`);
    if (c.connection) lines.push(`SSH machine: ${sshAddress(c)}, key from vault ${c.connection.keyRef.owner} / ${c.connection.keyRef.service}, host key ${c.connection.hostKey ? "pinned" : "remembered on first connection"}. Always on: never stopped, reset or deleted by Polpo`);
    if (c.kind === "daytona" || c.kind === "e2b" || c.kind === "ssh") lines.push(`Desktop: ${c.desktop?.size ?? "1280x800"} (XFCE)`);
    lines.push(`Parallel runs: ${concurrencyLine(c)}${c.maxConcurrentRuns ? "" : " — set maxConcurrentRuns (polpo_computer_save) to cap it"}`);
    if (c.logins) lines.push(`Sign-ins: ${loginsLine(c.logins)}`);
    if (c.snapshots?.length) lines.push(`Snapshots (${c.snapshots.length}${c.hibernate ? `, keeps ${c.hibernate.keepSnapshots}` : ""}): ${c.snapshots.map((s) => `${s.at} ${s.status}`).join("; ")}`);
    lines.push(`Spent: $${c.cost.totalUsd.toFixed(2)} (task runs $${c.cost.runsUsd.toFixed(2)}, chat harness sessions $${c.cost.chatSessionsUsd.toFixed(2)})`);
    if (c.sessions.length) {
      lines.push(`Harness sessions (${c.sessions.length}):`);
      for (const s of c.sessions.slice(0, 10)) lines.push(`- ${s.harness} · ${s.agent}${s.taskId ? ` · task ${s.taskId}` : " · chat"}: ${s.live ? "running" : s.state}, ${s.turns} turns, $${(s.costUsd ?? 0).toFixed(2)}, updated ${s.updatedAt}`);
    }
    if (c.runs.length) {
      lines.push(`Recent task runs (${c.runs.length}):`);
      for (const x of c.runs.slice(0, 10)) lines.push(`- ${x.taskTitle} (${x.taskId}) · ${x.agent ?? "?"} · ${x.engine}${x.model ? ` ${x.model}` : ""}: ${x.status}, started ${x.startedAt}${x.durationMs !== undefined ? `, ${Math.round(x.durationMs / 1000)} s` : ""}${x.costUsd !== undefined ? `, $${x.costUsd.toFixed(2)}` : ""}`);
    }
    if (c.activity.length) {
      lines.push("Recent activity:");
      for (const a of c.activity.slice(0, 10)) lines.push(`- ${a.at} ${a.kind === "status" ? `${a.from ? `${a.from} → ` : ""}${a.status}${a.message ? ` (${a.message})` : ""}` : `${a.level ?? "info"}: ${a.message}`}`);
    }
    return ok(lines.join("\n"), { computer: c });
  });

  tool("computers", "polpo_computer_webhooks", {
    title: "Computer provider webhooks",
    description: "Whether the computers' providers push their machines' state to Polpo (webhooks), so a machine deleted, stopped or paused "
      + "outside Polpo shows at once (without them, or while a provider sends nothing, a check every 5 minutes; with events arriving, every 20). action status (default): per provider "
      + "(daytona, e2b) the state (receiving / configured / not-configured), last event, the URL to give the provider. Daytona: the person "
      + "adds the endpoint in Daytona's dashboard (Webhooks → Add Endpoint) and enters its signing secret in the dashboard (setup_url; never in chat). "
      + "E2B: action register (Polpo registers the endpoint with its own secret) or unregister. Needs POLPO_PUBLIC_URL, and behind Tailscale Funnel "
      + "the /<instance>/api/v1/computers/webhooks/ path exposed. events: true (with provider): the provider's event log, newest first: every delivery "
      + "with its outcome (accepted / ignored / rejected / error), reason, sandbox, matched computer and status change; event_id: one delivery with its redacted payload.",
    inputSchema: {
      action: z.enum(["status", "register", "unregister"]).optional().describe("status (default), or register / unregister (E2B)"),
      provider: z.enum(["daytona", "e2b"]).optional().describe("One provider (register and unregister: e2b; events: required)"),
      events: z.boolean().optional().describe("true: the provider's recent deliveries (its event log) instead of the status"),
      outcome: z.array(z.enum(["accepted", "ignored", "rejected", "error"])).optional().describe("events: only these outcomes"),
      limit: z.number().int().min(1).max(200).optional().describe("events: how many (default 20)"),
      cursor: z.string().optional().describe("events: next_cursor of the previous call"),
      event_id: z.string().optional().describe("One delivery (from events) with its redacted payload and headers"),
    },
    outputSchema: {
      providers: z.array(z.object({ provider: z.string(), state: z.string() }).passthrough()).optional(),
      provider: z.string().optional(),
      events: z.array(z.object({ id: z.string(), outcome: z.string() }).passthrough()).optional(),
      counts: z.record(z.string(), z.number()).optional(),
      next_cursor: z.string().optional(),
      event: z.object({ id: z.string(), outcome: z.string() }).passthrough().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ action = "status", provider, events, outcome, limit, cursor, event_id }) => {
    if (event_id || events) {
      if (!provider) return fail("Say which provider's events: provider daytona or e2b.");
      if (event_id) {
        const r = await apiGet(deps, `/computer-webhooks/${enc(provider)}/events/${enc(event_id)}`);
        if (!r.ok) return apiError(r, "Reading the webhook delivery");
        const e = r.data as WebhookEvent;
        const lines = [eventLine(e)];
        if (e.statusChange) lines.push(`Polpo: ${e.action ?? ""}${e.statusChange.error ? ` (error: ${e.statusChange.error})` : ""}`);
        if (e.deliveryId) lines.push(`Delivery ${e.deliveryId}; signature ${e.signature}; HTTP ${e.httpStatus}; ${e.processingMs} ms; ${e.bytes} bytes`);
        if (e.payload !== undefined) lines.push(`Payload (redacted${e.payloadTruncated ? ", truncated" : ""}):\n${typeof e.payload === "string" ? e.payload : JSON.stringify(e.payload, null, 2)}`);
        return ok(lines.join("\n"), { provider, event: e });
      }
      const q = new URLSearchParams({ limit: String(limit ?? 20) });
      if (cursor) q.set("cursor", cursor);
      if (outcome?.length) q.set("outcome", outcome.join(","));
      const r = await apiGet(deps, `/computer-webhooks/${enc(provider)}/events?${q}`);
      if (!r.ok) return apiError(r, "Reading the webhook events");
      const d = r.data as { events: WebhookEvent[]; nextCursor?: string; total: number; counts: Record<string, number> };
      const label = provider === "daytona" ? "Daytona" : "E2B";
      const lines = [`${label} webhook deliveries (${d.total} kept: ${Object.entries(d.counts).map(([k, v]) => `${v} ${k}`).join(", ")})${outcome?.length ? `, showing ${outcome.join(" / ")}` : ""}:`];
      if (!d.events.length) {
        const s = await apiGet(deps, "/computer-webhooks");
        const st = s.ok ? (s.data as { providers: Array<{ provider: string; state: string; waitingNote?: string }> }).providers.find((p) => p.provider === provider) : undefined;
        lines.push(st?.state === "not-configured" ? `  none: ${label} webhooks are not configured (call without events for the setup).` : `  none.${st?.waitingNote ? ` ${st.waitingNote}` : ""}`);
      }
      for (const e of d.events) lines.push(`- ${eventLine(e)} [${e.id}]`);
      if (d.nextCursor) lines.push(`More: cursor ${d.nextCursor}`);
      return ok(lines.join("\n"), { provider, events: d.events, counts: d.counts, ...(d.nextCursor ? { next_cursor: d.nextCursor } : {}) });
    }
    if (action !== "status") {
      if (provider && provider !== "e2b") return fail("Only E2B webhooks are registered by Polpo; Daytona's endpoint is added in Daytona's dashboard (see status for the URL).");
      const r = await apiSend(deps, action === "register" ? "POST" : "DELETE", "/computer-webhooks/e2b/register");
      if (!r.ok) return apiError(r, `${action === "register" ? "Registering" : "Unregistering"} E2B's webhook`);
    }
    const r = await apiGet(deps, "/computer-webhooks");
    if (!r.ok) return apiError(r, "Reading the computer webhooks");
    const d = r.data as { providers: Array<Record<string, unknown> & { provider: string; label: string; state: string; url?: string; secretSet: boolean; lastEventAt?: string; registration: string; lastError?: string; waitingNote?: string; received: number; rejected: number; ignored: number; errors?: number;
      before?: { received: number; ignored: number; rejected: number; errors: number; until: string } }>; note: string };
    const providers = d.providers.filter((p) => !provider || p.provider === provider);
    const lines: string[] = [];
    const extra: Record<string, unknown> = {};
    for (const p of providers) {
      lines.push(`- ${p.label}: ${p.state}${p.lastEventAt ? `, last event ${p.lastEventAt}` : ""}${p.url ? `; URL ${p.url}` : "; no URL (POLPO_PUBLIC_URL is not set)"}`
        + `; event log: ${p.received} received (${p.ignored} ignored), ${p.rejected} rejected${p.errors ? `, ${p.errors} errors` : ""}${p.lastError ? `; last error: ${p.lastError}` : ""}`);
      if (p.before) {
        const b = p.before;
        const accepted = Math.max(0, b.received - b.ignored - b.errors);
        const parts = [[accepted, "accepted"], [b.ignored, "ignored"], [b.rejected, "rejected"], [b.errors, "errors"]].filter(([n]) => Number(n) > 0).map(([n, w]) => `${n} ${w}`);
        if (parts.length) lines.push(`  Before the event log (until ${b.until}): ${parts.join(", ")} — totals only, no details (not in the events list).`);
      }
      if (p.waitingNote) lines.push(`  ${p.waitingNote}`);
      if (p.provider === "daytona" && !p.secretSet) {
        const h = setupHandoff(deps, { kind: "computer-webhook", item: "daytona", field: "secret" }, "Daytona webhook signing secret (whsec_…, from Daytona's dashboard → Webhooks → the endpoint)");
        Object.assign(extra, h);
        lines.push(`  Daytona: add an endpoint with that URL in Daytona's dashboard (Webhooks → Add Endpoint; events sandbox.created, sandbox.state.updated, snapshot.removed), then ${h.next_step}`);
      }
      if (p.provider === "e2b" && p.state === "not-configured") lines.push("  E2B: call again with action register.");
    }
    lines.push("Each provider's deliveries: call with events: true and provider.");
    lines.push(d.note);
    return ok(lines.join("\n"), { providers, ...extra });
  });

  tool("computers", "polpo_computer_save", {
    title: "Create or change a computer",
    description: "Create a computer (a persistent machine for agents) or change one. kind ssh: an always-on Linux machine of your own (a VPS, a cloud VM) "
      + "reached over SSH with connection { host, port?, user?, keyRef: the vault entry holding the private key, hostKey? }: nothing is created, stopped or deleted on it. "
      + "Other kinds: its machine is created on first use or with start: true, "
      + "stops (or pauses) after lifecycle.idleStopMinutes without use (default 15) and is never deleted automatically. Image, snapshot, "
      + "template, imageRef (a computer image of the registry: polpo_computer_images_list) and size apply to a new machine (reset); so does the network, except on Daytona v2 where it applies at the next start or wake "
      + "(and v2 allowlists take host names only: IP addresses are refused). Allowlist entries are checked when saved. Make it an agent's default with polpo_agent_update defaultComputer. "
      + "Ask the person first: a running machine costs money.",
    inputSchema: {
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "lowercase letters, digits and -").describe("Slug, e.g. nina"),
      name: z.string().optional().describe("Display name"),
      kind: z.enum(["daytona", "e2b", "ssh", "host"]).optional().describe("Where it runs (needed to create; cannot change): daytona, e2b, ssh (an always-on machine of your own, reached over SSH: give connection), or host (this server, e.g. with an egress proxy)"),
      connection: z.object({
        host: z.string().min(1).describe("Host name or IP address (no user, no port)"),
        port: z.number().int().min(1).max(65535).optional().describe("SSH port (default 22)"),
        user: z.string().optional().describe("The user Polpo logs in as (default root)"),
        keyRef: z.object({ owner: z.string().min(1), service: z.string().min(1) }).describe("The vault entry holding the private key (OpenSSH or PEM, no passphrase; credential privateKey): never the key itself"),
        hostKey: z.string().optional().describe("Pin the machine's host key: a known_hosts line, \"ssh-ed25519 AAAA…\" or \"SHA256:…\". Without it the key seen first is remembered and a different one is refused"),
      }).optional().describe("kind ssh only (required there): how Polpo reaches the machine. Changing it replaces the whole object"),
      description: z.string().optional().describe("What it is for, in a line"),
      snapshot: z.string().nullable().optional().describe("Daytona snapshot (default: the instance's; its class decides container or linux-vm)"),
      image: z.string().nullable().optional().describe("Daytona Docker image instead of a snapshot (sized by resources)"),
      template: z.string().nullable().optional().describe("E2B template (default: the instance's)"),
      imageRef: z.object({
        image: z.string().min(1).describe("A computer image id (polpo_computer_images_list)"),
        version: z.string().optional().describe("A published version, e.g. 1.2.0 (default: latest = the image's production version)"),
      }).nullable().optional().describe("A computer image from the registry instead of image / snapshot / template: it resolves to that version's build on the computer's provider (Daytona v2 image, Daytona v0 snapshot, E2B template). Build it there first (polpo_computer_image_build)"),
      resources: z.object({ cpus: z.number().positive().optional(), memoryMb: z.number().positive().optional(), diskMb: z.number().positive().optional() }).nullable().optional()
        .describe("CPU, memory and disk (Daytona with an image; snapshots and E2B templates have a fixed size)"),
      lifecycle: z.object({
        idleStopMinutes: z.number().int().min(1).max(1440).optional().describe("Stop/pause after this many minutes without use (default 15)"),
        autoArchiveDays: z.number().int().min(1).max(30).optional().describe("Daytona: archive after this many days stopped"),
      }).nullable().optional().describe("When it stops and archives by itself (it is never deleted automatically)"),
      network: z.object({ mode: z.enum(["deny", "allowlist", "open", "unrestricted"]), allow: z.array(z.string()).optional() }).nullable().optional()
        .describe("Network rule; default the instance's. allow: host names (\"*.example.com\" covers subdomains); Daytona v2 takes host names only"),
      egress: z.string().nullable().optional().describe("Egress proxy name (settings.egressProxies) for its agents' browsers; a remote computer reaches it through Tailscale in its VM (needs settings.tailscale and a SOCKS5 proxy on a tailnet address)"),
      egressMode: z.enum(["browser", "full"]).nullable().optional()
        .describe("Remote computers with an egress only: \"browser\" (default) only its agents' browsers go out through the proxy; \"full\" ALL the machine's traffic "
          + "(harnesses, shell, git, npm, scripts, browser) does, transparently (TUN + tun2socks in its VM; DNS and UDP other than DNS stay direct, IPv6 is blocked). null: back to browser"),
      egressFailurePolicy: z.enum(["block", "direct", "pause"]).nullable().optional()
        .describe("Remote computers with an egress only: while the proxy does not answer, \"block\" (nothing goes out but the tailnet, DNS and the provider's control traffic), "
          + "\"direct\" (out from the provider's own address until it answers again) or \"pause\" (block, and the tasks on the computer are paused, resumed when it answers). "
          + "null: settings.egressFailurePolicy, else block in full mode and direct in browser mode. A browser profile signed in through the proxy never goes direct"),
      egressDirect: z.array(z.string()).max(50).nullable().optional()
        .describe("Remote computers in full mode: destinations that go out DIRECTLY from the provider's address instead of through the proxy, e.g. an upload API that crawls "
          + "through a slow home line: hostnames (\"sitoinchat.it\", \"api.sitoinchat.it\") or suffixes (\"*.sitoinchat.it\": the domain itself is routed, and its subdomains skip "
          + "the proxy variables; list the subdomains that matter), at most 50. Resolved in the VM and refreshed every minute; they stay reachable while the proxy is down and "
          + "the machine is blocked. Replaces the list; null or []: none. Kept but unused in browser mode"),
      volumes: z.array(z.union([z.string(), looseObject])).nullable().optional().describe("Volumes attached to runs on it (names granted to the agent)"),
      desktop: z.object({
        size: z.string().regex(/^\d{3,4}x\d{3,4}$/, "WIDTHxHEIGHT, e.g. 1600x900").optional()
          .describe("Screen size WIDTHxHEIGHT, 800x600 to 3840x2160 (default 1280x800): its virtual display and its agents' Chrome windows; a running display keeps its size until the machine restarts"),
      }).nullable().optional().describe("Its desktop (Daytona/E2B): the XFCE screen the live view shows and headed browsers open on"),
      maxConcurrentRuns: z.number().int().min(1).max(100).nullable().optional()
        .describe("Most task runs and live agent harness sessions at once on this computer, across all its agents (two agents sharing it share the cap); null: no cap (default). "
          + "A task starts only when its agent has a free slot (maxConcurrency) AND its computer does; an agent with several capped computers gets the least loaded one with room "
          + "(a task pinned to a computer waits for it). E.g. 2 for a browser-bound machine with 8 GB"),
      persistLogins: z.boolean().nullable().optional()
        .describe("Remote computers: keep its sign-ins across a recreation (default true). Polpo keeps an encrypted copy of the config directories of the CLI accounts "
          + "bound to it (Claude Code, Codex) and of its browser profiles' sign-in files (cookies, saved logins, local storage; never caches), refreshed while it runs, "
          + "and puts it back on a machine recreated from its image (recover, reset). false: no copy (the one kept is deleted); null: back to the default"),
      start: z.boolean().optional().describe("Create: start the machine now"),
    },
    outputSchema: { computer: computerItem, created: z.boolean() },
    annotations: UPDATE,
  }, async ({ id, start, ...fields }) => {
    const cur = await apiGet(deps, `/computers/${enc(id)}?live=0`);
    if (cur.ok) {
      const patch = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
      if (Object.keys(patch).length === 0) return fail("Nothing to change: give at least one field.");
      const r = await apiSend(deps, "PATCH", `/computers/${enc(id)}`, patch);
      if (!r.ok) return apiError(r, `Changing computer ${id}`);
      const c = r.data as Computer;
      return ok(`Changed computer ${id}.${c.note ? ` Note: ${c.note}.` : ""}${c.warning ? `\nWarning: ${c.warning}.` : ""}\n${line(c)}`, { computer: c, created: false });
    }
    if (cur.status !== 404) return apiError(cur, `Reading computer ${id}`);
    if (!fields.kind) return fail(`There is no computer "${id}" yet: give kind (daytona, e2b, ssh or host) to create it.`);
    const body = Object.fromEntries(Object.entries({ id, ...fields, ...(start ? { start: true } : {}) }).filter(([, v]) => v !== undefined && v !== null));
    const r = await apiSend(deps, "POST", "/computers", body);
    if (!r.ok) return apiError(r, `Creating computer ${id}`);
    const c = r.data as Computer;
    return ok(`Created computer ${id}${c.kind === "ssh" ? ` (SSH machine ${sshAddress(c)}: ${c.status === "running" ? "it answers" : "checked on its first use"})` : start ? " and started it" : " (its machine is created on first use)"}. Make it an agent's default with polpo_agent_update defaultComputer.${c.warning ? `\nWarning: ${c.warning}.` : ""}\n${line(c)}`, { computer: c, created: true });
  });

  tool("computers", "polpo_computer_control", {
    title: "Start, stop, restart, reset or recover a computer",
    description: "Start (or resume, or wake a hibernated one) a computer's machine, stop it (Daytona v0: disk kept; E2B/VM: paused, memory kept; "
      + "Daytona v2: hibernated = memory and disk snapshot, VM deleted, wakes in a few seconds), restart it, or reset it: "
      + "delete the machine (and its snapshots) and create a new one — everything on its disk is lost, so reset needs confirm: true. "
      + "Stop and restart are refused while the computer is busy (task runs in progress on it, live agent harness or chat sessions): "
      + "the refusal lists them; tell the person, and only with their go-ahead call again with force: true (it interrupts them). "
      + "Stop returns at once with status \"stopping\" (a hibernation takes minutes): check it later with polpo_computer_get; "
      + "a stop that fails later shows in its activity and error. "
      + "recover: only for a broken computer (polpo_computer_get shows broken: its machine cannot start any more, e.g. a Daytona v2 snapshot "
      + "that failed its integrity check; its tasks are paused): its machine is recreated from its image and the broken snapshot discarded. "
      + "Its local disk and memory state are lost, its volumes, settings and other snapshots are kept, and the tasks paused because it broke "
      + "resume. Needs confirm: true after the person agreed. "
      + "An SSH machine (kind ssh) is always on and yours: start only checks that it answers; stop, restart, reset and recover are refused.",
    inputSchema: {
      id: z.string().min(1).describe("The computer's id (polpo_computers_list)"),
      action: z.enum(["start", "stop", "restart", "reset", "recover"]).describe("What to do"),
      confirm: confirmParam("reset or recover it (its disk is lost)"),
      force: z.boolean().optional().describe("stop/restart: do it even though tasks or sessions run on it (they are interrupted). Only after the person agreed"),
    },
    outputSchema: { computer: computerItem },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async ({ id, action, confirm, force }) => {
    if (action === "reset" && confirm !== true) return fail(`Resetting ${id} deletes its machine and everything on its disk: ask the person, then call again with confirm: true.`);
    if (action === "recover" && confirm !== true) {
      return fail(`Recovering ${id} recreates its machine from its image and discards the broken snapshot: its local disk (files, installed tools) `
        + "and its memory state are lost; its volumes, settings and other snapshots are kept, and its paused tasks resume. Its CLI accounts' and browser profiles' "
        + "sign-ins come back from the copy Polpo keeps (polpo_computer_logins; unless persistLogins is false). Ask the person, then call again with confirm: true.");
    }
    const body = action === "reset" || action === "recover" ? { confirm: true } : force === true && (action === "stop" || action === "restart") ? { force: true } : undefined;
    const r = await apiSend(deps, "POST", `/computers/${enc(id)}/${action}`, body);
    if (!r.ok) {
      if (r.status === 404) return notFound(id);
      if (r.code === "COMPUTER_BUSY") return fail(`${r.error}. Ask the person: wait for the work to finish, or call again with force: true to ${action} it anyway.`);
      if (r.code === "NOT_BROKEN" || r.code === "NOT_SUPPORTED") return fail(`${r.error}.`);
      return apiError(r, `${action} of computer ${id}`);
    }
    const c = r.data as Computer;
    const started = action === "stop" && r.status === 202 ? "\nThe stop goes on in the background (a hibernation takes minutes): check it with polpo_computer_get." : "";
    const resumed = action === "recover" ? ((r.data as { resumedTasks?: string[] }).resumedTasks ?? []) : [];
    const recovered = action === "recover" ? `\nIts local disk and memory state from before are gone; its volumes are kept.${resumed.length ? ` Resumed tasks: ${resumed.join(", ")}.` : ""}` : "";
    return ok(`${action[0]!.toUpperCase()}${action.slice(1)}: ${line(c).slice(2)}${c.note ? `\nNote: ${c.note}.` : ""}${started}${recovered}`, { computer: c });
  });

  tool("computers", "polpo_computer_logins", {
    title: "A computer's sign-ins kept across a recreation",
    description: "A remote computer's sign-ins survive a recreation of its machine (recover, reset: they wipe its disk): Polpo keeps an encrypted copy (vault key) "
      + "of the config directories of the CLI accounts bound to it (Claude Code, Codex) and of its browser profiles' sign-in files, refreshed while it runs "
      + "(after a sign-in, after a run, before it hibernates, every few hours) and put back by itself on a machine recreated from its image. "
      + "status: what is kept (never the contents); backup: copy now (it must be running); restore: put the copy back on the running machine now "
      + "(overwrites those files: confirm: true after the person agreed); delete: drop the copy. Turn it off per computer with polpo_computer_save persistLogins: false.",
    inputSchema: {
      id: z.string().min(1).describe("The computer's id (polpo_computers_list)"),
      action: z.enum(["status", "backup", "restore", "delete"]).optional().describe("What to do (default status)"),
      confirm: confirmParam("put the copy back over its current sign-in files"),
    },
    outputSchema: { logins: looseObject },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async ({ id, action = "status", confirm }) => {
    if (action === "restore" && confirm !== true) return fail(`Putting back the sign-ins of ${id} overwrites its CLI accounts' and browser profiles' sign-in files with the copy: ask the person, then call again with confirm: true.`);
    const r = action === "status" ? await apiGet(deps, `/computers/${enc(id)}/logins`)
      : action === "delete" ? await apiSend(deps, "DELETE", `/computers/${enc(id)}/logins`)
        : await apiSend(deps, "POST", `/computers/${enc(id)}/logins/${action}`, action === "restore" ? { confirm: true } : undefined);
    if (!r.ok) {
      if (r.status === 404 && action !== "restore") return notFound(id);
      if (r.code === "NOT_RUNNING") return fail(`${r.error}. Ask the person, then start it with polpo_computer_control (action start) and call again.`);
      return apiError(r, `Sign-ins of computer ${id} (${action})`);
    }
    const l = r.data as ComputerLogins;
    const what = action === "backup" ? "Copied. " : action === "restore" ? "Put back. " : action === "delete" ? "Copy deleted. " : "";
    return ok(`${what}Sign-ins of ${id}: ${loginsLine(l)}${l.note ? `\nNote: ${l.note}.` : ""}`, { logins: l as unknown as Record<string, unknown> });
  });

  tool("computers", "polpo_computer_disk", {
    title: "A computer's disk",
    description: "What fills a remote computer's disk, without SSH: df of / and /tmp (size, used, free), the biggest directories on the root "
      + "filesystem, files deleted but still held open by a process (their space comes back when it closes them: restart it), Polpo's leftovers "
      + "in /tmp (transfer tarballs) and what each clean target would free (polpo-temp, browser-cache, apt-cache, tmp-older-than-1d). "
      + "Use it when a task fails with \"No space left on device\" or \"disco pieno\". Read-only: a stopped or hibernated computer is not "
      + "started (start it with polpo_computer_control first). Free space with polpo_computer_disk_clean.",
    inputSchema: { id: z.string().min(1).describe("The computer's id (polpo_computers_list)") },
    outputSchema: { disk: looseObject },
    annotations: READ,
  }, async ({ id }) => {
    const r = await apiGet(deps, `/computers/${enc(id)}/disk`);
    if (!r.ok) {
      if (r.status === 404) return notFound(id);
      if (r.code === "NOT_RUNNING") return fail(`${r.error}. Ask the person, then start it with polpo_computer_control (action start) and call again.`);
      return apiError(r, `Reading the disk of ${id}`);
    }
    const d = r.data as DiskReport;
    return ok(diskReportText(d), { disk: d as unknown as Record<string, unknown> });
  });

  tool("computers", "polpo_computer_disk_clean", {
    title: "Free space on a computer's disk",
    description: "Remove only what is safe to lose from a remote computer's disk and say how much space came back. targets (default all): "
      + "polpo-temp (Polpo's transfer tarballs in /tmp older than 10 minutes), browser-cache (Chrome/Chromium Cache, Code Cache, GPUCache, "
      + "Service Worker/CacheStorage — never profile data: cookies, Login Data, Local Storage, sign-ins stay), apt-cache (downloaded packages), "
      + "tmp-older-than-1d (files in /tmp not modified for a day). Files a process holds open are skipped. A stopped computer is started. "
      + "Recorded in the computer's activity. Needs confirm: true (see polpo_computer_disk first for what each target frees).",
    inputSchema: {
      id: z.string().min(1).describe("The computer's id (polpo_computers_list)"),
      targets: z.array(z.enum(DISK_CLEAN_TARGETS)).min(1).optional().describe("What to remove (default: every target)"),
      confirm: confirmParam("remove those files"),
    },
    outputSchema: { result: looseObject },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ id, targets, confirm }) => {
    const what = (targets ?? [...DISK_CLEAN_TARGETS]).join(", ");
    if (confirm !== true) return fail(`Cleaning ${id} removes ${what} (never browser profiles or sign-ins, never files in use): ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "POST", `/computers/${enc(id)}/disk/clean`, { confirm: true, ...(targets ? { targets } : {}) });
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Cleaning the disk of ${id}`);
    const d = r.data as DiskCleanResult;
    const parts = Object.entries(d.removed).map(([t, x]) => `${t}: ${x!.files} files, ${size(x!.bytes)}`);
    const after = d.after ? ` Now ${size(d.after.availBytes)} free of ${size(d.after.sizeBytes)} (${d.after.usedPercent}% used).` : "";
    return ok(`Cleaned ${id}: ${size(d.freedBytes)} freed.${after}\n${parts.map((p) => `- ${p}`).join("\n")}`, { result: d as unknown as Record<string, unknown> });
  });

  tool("computers", "polpo_computer_exec", {
    title: "Run a command on a computer",
    description: "Admins: run one shell command on a remote computer's machine through its provider (no SSH), e.g. to see what fills its disk "
      + "(du -xh -d2 /home | sort -rh | head) or restart a stuck process. Answers the exit code, stdout and stderr (64 KB each at most). "
      + "It runs as the machine's user with the machine's own environment: nothing of this server (keys, secrets) goes in, so never put a secret "
      + "in the command. timeout_ms up to 120000 (default 30000). A stopped computer is started. Who ran what and its exit code go to the computer's "
      + "activity (never the output). Not for \"host\". Needs confirm: true: show the person the exact command first.",
    inputSchema: {
      id: z.string().min(1).describe("The computer's id (polpo_computers_list)"),
      command: z.string().min(1).max(8000).describe("One shell command line (bash)"),
      timeout_ms: z.number().int().min(1000).max(120_000).optional().describe("Up to 120000 (default 30000)"),
      confirm: confirmParam("run it on the computer"),
    },
    outputSchema: { exitCode: z.number(), stdout: z.string(), stderr: z.string(), timedOut: z.boolean() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    scope: "polpo:admin",
  }, async ({ id, command, timeout_ms, confirm }) => {
    if (confirm !== true) return fail(`This runs \`${command}\` on ${id} with no undo: show the person the command, then call again with confirm: true.`);
    const r = await apiSend(deps, "POST", `/computers/${enc(id)}/exec`, { command, confirm: true, ...(timeout_ms ? { timeoutMs: timeout_ms } : {}) });
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Running the command on ${id}`);
    const x = r.data as { exitCode: number; timedOut: boolean; durationMs: number; stdout: string; stderr: string; truncated: { stdout: boolean; stderr: boolean } };
    const lines = [`Exit ${x.exitCode}${x.timedOut ? " (timed out)" : ""} in ${Math.round(x.durationMs / 100) / 10} s on ${id}.`];
    if (x.stdout) lines.push(`stdout${x.truncated.stdout ? " (cut at 64 KB)" : ""}:\n${x.stdout}`);
    if (x.stderr) lines.push(`stderr${x.truncated.stderr ? " (cut at 64 KB)" : ""}:\n${x.stderr}`);
    return ok(lines.join("\n"), { exitCode: x.exitCode, stdout: x.stdout, stderr: x.stderr, timedOut: x.timedOut });
  });

  tool("computers", "polpo_egress_status", {
    title: "Egress status",
    description: "Where agents' browsers go out to the internet: each egress proxy (settings.egressProxies, e.g. a residential line) — "
      + "whether this server reaches it and which agents (browser on this server) and host computers use it — and each remote computer "
      + "with an egress, as seen from its VM through Tailscale (tailnet up/down, node, path, proxy reachable, where its browser goes out now), "
      + "its egress mode (browser only, or full: all its traffic), the failure policy in effect (block, direct, pause) and the tunnel state "
      + "(active, blocked, direct-fallback, paused, off) with the exit address. "
      + "Read-only: a stopped or hibernated computer is not started (its egress is checked again when it wakes). With computer, one computer.",
    inputSchema: { computer: z.string().min(1).optional().describe("One computer's id (polpo_computers_list)") },
    outputSchema: {
      proxies: z.array(z.object({ name: z.string(), reachable: z.boolean(), agents: z.array(z.string()), hostComputers: z.array(z.string()) }).passthrough()),
      unknown: z.array(z.object({ agent: z.string(), proxy: z.string() }).passthrough()).describe("Agents naming a proxy that does not exist"),
      computers: z.array(z.object({ computerId: z.string() }).passthrough()),
    },
    annotations: READ,
  }, async ({ computer }) => {
    if (computer) {
      const r = await apiGet(deps, `/computers/${enc(computer)}/egress`);
      if (!r.ok) return r.status === 404 ? notFound(computer) : apiError(r, `Egress of computer ${computer}`);
      const s = r.data as ComputerEgressStatus & { egress?: null; note?: string };
      if (s.egress === null) return ok(`Computer ${computer} has no egress: its browser goes out directly.`, { proxies: [], unknown: [], computers: [s] });
      if (s.tailnet === null) return ok(`Computer ${computer} runs on this server and uses ${s.proxy} directly (no tailnet).`, { proxies: [], unknown: [], computers: [s] });
      const kind = ((await apiGet(deps, `/computers/${enc(computer)}?live=0`)) as { data?: { kind?: string } }).data?.kind ?? "remote";
      return ok(describeComputerEgress({ id: computer, kind: kind as ComputerConfig["kind"] }, s), { proxies: [], unknown: [], computers: [{ ...s, kind }] });
    }
    const r = await apiGet(deps, "/egress");
    if (!r.ok) return apiError(r, "Egress status");
    const o = r.data as EgressOverview;
    const lines = [
      ...(o.proxies.length ? o.proxies.map((p) => `- ${p.name}: ${p.reachable ? "reachable from this server" : "UNREACHABLE from this server (browsers go out directly; profiles signed in through it pause)"}`
        + `; agents: ${p.agents.join(", ") || "none"}${p.hostComputers.length ? `; host computers: ${p.hostComputers.join(", ")}` : ""}`) : ["No egress proxies (settings.egressProxies): every browser goes out directly."]),
      ...(o.unknown.length ? [`Agents naming a proxy that does not exist: ${o.unknown.map((u) => `${u.agent} (${u.proxy})`).join(", ")}`] : []),
      ...(o.computers.length ? ["Remote computers (through Tailscale in their VM):", ...o.computers.map((s) => `- ${describeComputerEgress({ id: s!.computerId, kind: s!.kind as ComputerConfig["kind"] }, s!)}`)] : []),
    ];
    return ok(lines.join("\n"), o as unknown as Record<string, unknown>);
  });

  tool("computers", "polpo_computer_desktop", {
    title: "A computer's live view",
    description: "A remote computer's desktop (Daytona v2): a full XFCE desktop (panel, menu, files, terminal, editor; the agent's language, timezone and keyboard) "
      + "where its agents' headed browsers open (agent browserHeaded), with a \"Chrome di <agent>\" launcher that reopens the agent's own Chrome; its size is the computer's desktop.size (default 1280x800), "
      + "watched live and taken control of from its page in the dashboard (Computers → the computer → Live). action status (default): whether the live view runs, "
      + "who holds the desktop (the agent, or a person since when) and its agents' open takeover requests; never starts the computer. start: start the live "
      + "view (starts or wakes the computer: it costs money while it runs; packages missing on an older image are installed once). stop: stop the live view "
      + "(the display and browser windows stay). Without id: every agent waiting for a person (request_computer_takeover: a login, 2FA, a CAPTCHA), oldest first. "
      + "An agent's takeover request starts the live view by itself, and it survives a server restart. No VNC password ever leaves the server "
      + "(it answers the VM's VNC authentication itself): the person opens the live view in the dashboard.",
    inputSchema: {
      id: z.string().min(1).optional().describe("The computer's id (polpo_computers_list); omit to list the agents waiting for a person on any computer"),
      action: z.enum(["status", "start", "stop"]).optional().describe("status (default), start or stop"),
    },
    outputSchema: { desktop: looseObject.optional(), control: looseObject.optional(), requests: z.array(looseObject).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ id, action = "status" }) => {
    if (!id) {
      if (action !== "status") return fail("Say which computer to start or stop (id).");
      const all = await apiGet(deps, "/computer-takeovers");
      if (!all.ok) return apiError(all, "Reading the takeover requests");
      const reqs = (all.data as { requests: TakeoverRequest[] }).requests;
      return ok(reqs.length ? requestLines(reqs).join("\n") : "No agent is waiting for a person.", { requests: reqs as unknown as Record<string, unknown>[] });
    }
    const r = action === "status" ? await apiGet(deps, `/computers/${enc(id)}/desktop`) : await apiSend(deps, "POST", `/computers/${enc(id)}/desktop/${action}`);
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `${action === "status" ? "Reading" : action === "start" ? "Starting" : "Stopping"} the live view of ${id}`);
    const v = r.data as DesktopView;
    const recent = v.control.requests.filter((x) => x.status !== "pending" && x.status !== "in_control").slice(0, 5);
    return ok([desktopLine(id, v.desktop), controlLine(v.control), ...requestLines(v.control.open), ...(recent.length ? ["Recent requests:", ...requestLines(recent)] : [])].join("\n"),
      { desktop: v.desktop as unknown as Record<string, unknown>, control: v.control as unknown as Record<string, unknown>, requests: v.control.requests as unknown as Record<string, unknown>[] });
  });

  tool("computers", "polpo_computer_takeover", {
    title: "Take control of a computer",
    description: "The person takes control of a remote computer's desktop: from now on their live view (dashboard → the computer → Live) is interactive and "
      + "the computer's agents' browser tools wait; an agent's open takeover request is now theirs. Use it when the person says they will do something there "
      + "(a login, 2FA, a CAPTCHA). They type in the live view, never in chat. Give it back with polpo_computer_release. force: take it from another person.",
    inputSchema: {
      id: z.string().min(1).describe("The computer's id"),
      force: z.boolean().optional().describe("Take it from another person who holds it"),
    },
    outputSchema: { control: looseObject },
    annotations: UPDATE,
  }, async ({ id, force }) => {
    const r = await apiSend(deps, "POST", `/computers/${enc(id)}/takeover`, force ? { force: true } : {});
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Taking control of ${id}`, r.status === 409 ? "Someone else has it: ask them, or call again with force: true." : undefined);
    const v = r.data as DesktopView;
    return ok(`${controlLine(v.control)}\nThe person works in the live view (dashboard → Computers → ${id} → Live); give control back with polpo_computer_release.`, { control: v.control as unknown as Record<string, unknown> });
  });

  tool("computers", "polpo_computer_release", {
    title: "Give control back to the agent",
    description: "The person gives a remote computer's desktop back to its agent, with an optional note the waiting agent reads (what was done, what to know: "
      + "never a password or a code). The agent's request_computer_takeover returns with that note and its browser goes on. force: give it back for another person.",
    inputSchema: {
      id: z.string().min(1).describe("The computer's id"),
      note: z.string().max(2000).optional().describe("For the agent: e.g. \"Signed in, 2FA done; you are on the feed\""),
      force: z.boolean().optional().describe("Give it back although another person holds it"),
    },
    outputSchema: { control: looseObject },
    annotations: UPDATE,
  }, async ({ id, note, force }) => {
    const r = await apiSend(deps, "POST", `/computers/${enc(id)}/release`, { ...(note ? { note } : {}), ...(force ? { force: true } : {}) });
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Giving control of ${id} back`);
    const v = r.data as DesktopView;
    return ok(controlLine(v.control), { control: v.control as unknown as Record<string, unknown> });
  });

  tool("computers", "polpo_computer_delete", {
    title: "Delete a computer",
    description: "Delete a computer and its machine, with everything on its disk. It cannot be undone; a computer that is an agent's default "
      + "cannot be deleted (choose another default first). An SSH machine (kind ssh) is only forgotten: nothing on it is deleted. Needs confirm: true.",
    inputSchema: { id: z.string().min(1).describe("The computer's id"), confirm: confirmParam("delete it and its disk") },
    outputSchema: { deleted: z.string() },
    annotations: DESTRUCTIVE,
  }, async ({ id, confirm }) => {
    if (confirm !== true) return fail(`Deleting ${id} deletes its machine and everything on its disk: ask the person, then call again with confirm: true.`);
    const r = await apiSend(deps, "DELETE", `/computers/${enc(id)}`, { confirm: true });
    if (!r.ok) return r.status === 404 ? notFound(id) : apiError(r, `Deleting computer ${id}`);
    return ok(`Deleted computer ${id} (its machine went with it; an SSH machine is only forgotten, nothing on it was touched).`, { deleted: id });
  });
}
