/**
 * The computer card (MCP App, widgets/computer-card): a remote computer's live view status, who
 * holds its desktop (the agent, or a person since when) and its agents' takeover requests, with
 * Take control / Give back. Built from the REST shapes (GET /computers/:id and /desktop); the text
 * form is what hosts without apps (and the model) read. Never carries a VNC password (it never
 * leaves the server: the server answers the VM's VNC authentication itself).
 */
import { describeTakeoverWait } from "../sandbox/computer-control.js";
import type { CardAppearance } from "./mcp-server/card-appearance.js";
import type { DiskCleanTarget, DiskReport } from "../sandbox/computer-disk.js";

/** The card's disk section (polpo_computer_show disk: true): usage of /, the biggest directories, what a clean frees. */
export interface ComputerCardDisk {
  /** The root filesystem. */
  root?: { sizeBytes: number; usedBytes: number; availBytes: number; usedPercent: number };
  top: Array<{ path: string; bytes: number }>;
  reclaimable: Partial<Record<DiskCleanTarget, { files: number; bytes: number }>>;
  /** Space held by files deleted but still open. */
  deletedOpenBytes: number;
  /** Why there is no report (its machine is not running, the report failed). */
  error?: string;
}

/** The card's disk section from the disk report (or why there is none). */
export function cardDisk(report: DiskReport | undefined, error?: string): ComputerCardDisk {
  if (!report) return { top: [], reclaimable: {}, deletedOpenBytes: 0, ...(error ? { error } : {}) };
  const root = report.filesystems.find((f) => f.path === "/") ?? report.filesystems[0];
  return {
    ...(root ? { root: { sizeBytes: root.sizeBytes, usedBytes: root.usedBytes, availBytes: root.availBytes, usedPercent: root.usedPercent } } : {}),
    top: report.top.slice(0, 8),
    reclaimable: report.reclaimable,
    deletedOpenBytes: report.deletedOpen.reduce((s, x) => s + x.bytes, 0),
  };
}

const sizeText = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;

export interface ComputerCardRequest {
  id: string;
  agent: string;
  reason: string;
  url?: string;
  whatToDo?: string;
  status: string;
  expiresAt: string;
  createdAt: string;
  takenBy?: string;
  note?: string;
  taskId?: string;
  /** soft (optional help) or hard (blocking: its task pauses when the wait ends). */
  level?: "soft" | "hard";
  /** A hard request nobody took in time: its task is paused until a person completes it. */
  parkedAt?: string;
}

export interface ComputerCard {
  kind: "computer";
  key: { createdAt: number; seq: number };
  generatedAt: string;
  computer: { id: string; name: string; kind: string; status: string };
  /** Task runs and live harness sessions on it now (all agents) against its maxConcurrentRuns (max absent: no cap). */
  concurrency?: ComputerCardConcurrency;
  desktop: { state: string; startedAt?: string; note?: string; error?: string };
  control: { holder: "agent" | "person"; person?: string; since?: string; lastNote?: string };
  /** Open requests first, then the recent ones. */
  requests: ComputerCardRequest[];
  /** The computer's page in the dashboard (where the live view is). */
  link?: string;
  /** Its disk (polpo_computer_show disk: true). */
  disk?: ComputerCardDisk;
  /** Its egress proxy: mode (browser / full), failure policy, last state seen (active, blocked, direct-fallback, paused, off), exit address. */
  egress?: ComputerCardEgress;
  /** Its machine cannot start any more: why, since when; Recreate from image (polpo_computer_control recover, confirmed in the card). */
  broken?: { at: string; reason: string; snapshotName?: string };
  appearance?: CardAppearance;
}

export interface ComputerCardEgress {
  proxy: string;
  mode: string;
  failurePolicy: string;
  state?: string;
  exitIp?: string;
  /** Full mode: destinations that go out directly, not through the proxy (egressDirect). */
  direct?: string[];
  checkedAt?: string;
  error?: string;
}

export interface ComputerCardConcurrency {
  running: number;
  max?: number;
  agents: Array<{ name: string; running: number }>;
}

export interface ComputerCardInput {
  computer: { id: string; name?: string; kind: string; status: string; concurrency?: { running?: number; max?: number; agents?: Array<{ name: string; running: number }> }; egressStatus?: ComputerCardEgress; broken?: { at: string; reason: string; snapshotName?: string } };
  desktop: { state: string; startedAt?: string; note?: string; error?: string };
  control: { holder: "agent" | "person"; person?: string; since?: string; lastNote?: string; requests?: ComputerCardRequest[] };
  key: { createdAt: number; seq: number };
  link?: string;
  disk?: ComputerCardDisk;
  /** Recent (closed) requests shown at most. */
  recent?: number;
}

const OPEN = new Set(["pending", "in_control"]);

export function buildComputerCard(i: ComputerCardInput): ComputerCard {
  const all = i.control.requests ?? [];
  const open = all.filter((r) => OPEN.has(r.status));
  const closed = all.filter((r) => !OPEN.has(r.status)).slice(0, i.recent ?? 5);
  const pick = (r: ComputerCardRequest): ComputerCardRequest => ({
    id: r.id, agent: r.agent, reason: r.reason, status: r.status, expiresAt: r.expiresAt, createdAt: r.createdAt,
    ...(r.url ? { url: r.url } : {}), ...(r.whatToDo ? { whatToDo: r.whatToDo } : {}), ...(r.takenBy ? { takenBy: r.takenBy } : {}),
    ...(r.note ? { note: r.note } : {}), ...(r.taskId ? { taskId: r.taskId } : {}),
    level: r.level === "hard" ? "hard" : "soft", ...(r.parkedAt ? { parkedAt: r.parkedAt } : {}),
  });
  return {
    kind: "computer",
    key: i.key,
    generatedAt: new Date().toISOString(),
    computer: { id: i.computer.id, name: i.computer.name || i.computer.id, kind: i.computer.kind, status: i.computer.status },
    ...(i.computer.concurrency ? {
      concurrency: {
        running: i.computer.concurrency.running ?? 0, ...(i.computer.concurrency.max ? { max: i.computer.concurrency.max } : {}),
        agents: (i.computer.concurrency.agents ?? []).map((a) => ({ name: a.name, running: a.running })),
      },
    } : {}),
    desktop: {
      state: i.desktop.state,
      ...(i.desktop.startedAt ? { startedAt: i.desktop.startedAt } : {}), ...(i.desktop.note ? { note: i.desktop.note } : {}), ...(i.desktop.error ? { error: i.desktop.error } : {}),
    },
    control: {
      holder: i.control.holder,
      ...(i.control.person ? { person: i.control.person } : {}), ...(i.control.since ? { since: i.control.since } : {}), ...(i.control.lastNote ? { lastNote: i.control.lastNote } : {}),
    },
    requests: [...open, ...closed].map(pick),
    ...(i.link ? { link: i.link } : {}),
    ...(i.disk ? { disk: i.disk } : {}),
    ...(i.computer.egressStatus ? { egress: { ...i.computer.egressStatus } } : {}),
    ...(i.computer.broken ? { broken: { at: i.computer.broken.at, reason: i.computer.broken.reason, ...(i.computer.broken.snapshotName ? { snapshotName: i.computer.broken.snapshotName } : {}) } } : {}),
  };
}

export function computerCardText(c: ComputerCard): string {
  const lines = [
    `Computer ${c.computer.name} [${c.computer.id}] (${c.computer.kind}): ${c.computer.status}.`,
    ...(c.broken ? [`Broken since ${c.broken.at}: ${c.broken.reason}. Its tasks are paused until it is recovered: polpo_computer_control action recover `
      + "(with the person's go-ahead: its machine is recreated from its image, the broken snapshot discarded; its local disk and memory state are lost, its volumes kept)."] : []),
    ...(c.concurrency ? [`Parallel runs: ${c.concurrency.max ? `${c.concurrency.running}/${c.concurrency.max}${c.concurrency.running >= c.concurrency.max ? " (full: new tasks wait)" : ""}` : `${c.concurrency.running} (no cap)`}`
      + `${c.concurrency.agents.length ? ` [${c.concurrency.agents.map((a) => `${a.name} ${a.running}`).join(", ")}]` : ""}.`] : []),
    `Live view: ${c.desktop.state === "running" ? `running${c.desktop.startedAt ? ` since ${c.desktop.startedAt}` : ""}` : c.desktop.state === "machine-off" ? "off (its machine is not running)" : c.desktop.state}.`,
    c.control.holder === "person"
      ? `${c.control.person ?? "A person"} has control since ${c.control.since ?? "?"}: the agent's browser waits.`
      : `The agent has control.${c.control.lastNote ? ` Last note from a person: ${c.control.lastNote}` : ""}`,
  ];
  if (c.egress) {
    const e = c.egress;
    lines.push(`Egress ${e.proxy}: ${e.mode === "full" ? "all traffic" : "browser only"}, failure policy ${e.failurePolicy}`
      + `${e.state ? `, ${e.state}` : ""}${e.exitIp ? ` (exit ${e.exitIp})` : ""}${e.checkedAt ? `, checked ${e.checkedAt}` : ""}${e.error ? `: ${e.error}` : ""}.`
      + `${e.direct?.length ? ` Directly, not through the proxy: ${e.direct.join(", ")}.` : ""}`);
  }
  const open = c.requests.filter((r) => OPEN.has(r.status));
  if (open.length) {
    lines.push("Waiting for a person:");
    for (const r of open) lines.push(`- ${r.agent}: ${r.reason}${r.url ? ` (page ${r.url})` : ""}${r.whatToDo ? `; to do: ${r.whatToDo}` : ""}; ${describeTakeoverWait(r)}${r.status === "in_control" ? ` (${r.takenBy ?? "a person"} has control)` : ""}`);
  }
  if (c.disk) {
    const d = c.disk;
    if (d.error) lines.push(`Disk: ${d.error}`);
    else {
      if (d.root) lines.push(`Disk /: ${d.root.usedPercent}% used, ${sizeText(d.root.availBytes)} free of ${sizeText(d.root.sizeBytes)}.`);
      if (d.top.length) lines.push(`Biggest: ${d.top.slice(0, 5).map((t) => `${t.path} ${sizeText(t.bytes)}`).join(", ")}.`);
      const free = Object.entries(d.reclaimable).filter(([, r]) => r && r.bytes > 0).map(([t, r]) => `${t} ${sizeText(r!.bytes)}`);
      lines.push(free.length ? `Temporary files to clean (polpo_computer_disk_clean): ${free.join(", ")}.` : "Nothing temporary to clean.");
      if (d.deletedOpenBytes > 0) lines.push(`${sizeText(d.deletedOpenBytes)} held by deleted files still open (restart the process to free it).`);
    }
  }
  if (c.link) lines.push(`Live view: ${c.link}`);
  return lines.join("\n");
}
