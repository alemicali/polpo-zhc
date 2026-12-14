/**
 * File store of agent endpoints, one folder per endpoint under `.polpo/endpoints/<id>/`:
 *
 *   endpoint.json        the definition (keys as hashes only; the token signing secret is in the vault)
 *   runs/index.json      the runs' summaries, newest first (the newest `limits.runRetention` kept)
 *   runs/<id>.json       one run: input (capped), reply, output, steps, files
 *   sessions.json        the users' conversations: key|user|session → its chat session, runs, cost
 *   usage.json           spend per key per UTC day and month (the budgets)
 *   idempotency.json     Idempotency-Key hashes → the run they started, for a day
 *   users/<hash>/files/  files the runs produced for a user (task mode: copied from the task's outputs)
 *
 * Like the triggers: per-instance files whatever the instance's store, bounded, written through a
 * temporary file and a rename. Users' conversations themselves are chat sessions (the instance's
 * session store), scoped `endpoint:<id>:…` so they never mix with the instance's chats.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentEndpoint, EndpointRun, EndpointRunPage, EndpointRunSummary, EndpointSession,
} from "./types.js";

const ID = /^[a-z0-9][a-z0-9-]{0,80}$/;
export const isEndpointId = (id: string): boolean => ID.test(id);
const RUN_ID = /^run_[A-Za-z0-9]{8,40}$/;
export const isRunId = (id: string): boolean => RUN_ID.test(id);

function readJson<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, "utf-8")) as T; } catch { return undefined; }
}

function writeJson(path: string, value: unknown, pretty = false): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value));
  renameSync(tmp, path);
}

/** A user's folder name: never the app's id itself (any characters, any length). */
export const userDirName = (endpointId: string, keyId: string, user: string): string =>
  createHash("sha256").update(`${endpointId}\0${keyId}\0${user}`).digest("hex").slice(0, 32);

export const sessionKey = (keyId: string, user: string, session: string): string => `${keyId}|${user}|${session}`;

export function summarizeRun(run: EndpointRun): EndpointRunSummary {
  const { input: _i, text, output: _o, steps: _s, files, ...rest } = run;
  return { ...rest, ...(text ? { preview: text.slice(0, 200) } : {}), files: files.length };
}

export interface EndpointUsage {
  day: string;
  month: string;
  /** keyId → spend. */
  keys: Record<string, { dayUsd: number; monthUsd: number; dayRuns: number }>;
}

export class FileEndpointStore {
  constructor(private readonly polpoDir: () => string) {}

  root(): string { return join(this.polpoDir(), "endpoints"); }
  dir(id: string): string {
    if (!isEndpointId(id)) throw new Error(`Invalid endpoint id "${id}"`);
    return join(this.root(), id);
  }
  private runsDir(id: string): string { return join(this.dir(id), "runs"); }

  // ── Definitions ──

  list(): AgentEndpoint[] {
    const root = this.root();
    if (!existsSync(root)) return [];
    return readdirSync(root)
      .filter(isEndpointId)
      .map((id) => readJson<AgentEndpoint>(join(root, id, "endpoint.json")))
      .filter((e): e is AgentEndpoint => !!e)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  get(id: string): AgentEndpoint | undefined {
    if (!isEndpointId(id)) return undefined;
    return readJson<AgentEndpoint>(join(this.dir(id), "endpoint.json"));
  }

  save(endpoint: AgentEndpoint): void {
    writeJson(join(this.dir(endpoint.id), "endpoint.json"), endpoint, true);
  }

  remove(id: string): boolean {
    if (!isEndpointId(id) || !existsSync(this.dir(id))) return false;
    rmSync(this.dir(id), { recursive: true, force: true });
    return true;
  }

  // ── Runs ──

  private index(id: string): EndpointRunSummary[] {
    return readJson<EndpointRunSummary[]>(join(this.runsDir(id), "index.json")) ?? [];
  }

  /** Save a run and its summary (newest first); runs over the retention are deleted. */
  saveRun(run: EndpointRun, retention: number): void {
    const dir = this.runsDir(run.endpointId);
    writeJson(join(dir, `${run.id}.json`), run);
    const summary = summarizeRun(run);
    const index = this.index(run.endpointId);
    const at = index.findIndex((r) => r.id === run.id);
    if (at >= 0) index[at] = summary;
    else index.unshift(summary);
    const dropped = index.length > retention ? index.splice(retention) : [];
    writeJson(join(dir, "index.json"), index);
    for (const d of dropped) rmSync(join(dir, `${d.id}.json`), { force: true });
  }

  getRun(id: string, runId: string): EndpointRun | undefined {
    if (!isEndpointId(id) || !isRunId(runId)) return undefined;
    return readJson<EndpointRun>(join(this.runsDir(id), `${runId}.json`));
  }

  /** Newest first, filtered; the cursor is the last run id of the previous page. */
  runs(id: string, o: { keyId?: string; user?: string; session?: string; statuses?: string[]; limit?: number; cursor?: string; test?: boolean } = {}): EndpointRunPage {
    let all = this.index(id);
    if (o.keyId !== undefined) all = all.filter((r) => r.keyId === o.keyId);
    if (o.user !== undefined) all = all.filter((r) => r.user === o.user);
    if (o.session !== undefined) all = all.filter((r) => r.session === o.session);
    if (o.statuses?.length) all = all.filter((r) => o.statuses!.includes(r.status));
    if (o.test !== undefined) all = all.filter((r) => !!r.test === o.test);
    let start = 0;
    if (o.cursor) {
      const at = all.findIndex((r) => r.id === o.cursor);
      start = at >= 0 ? at + 1 : all.length;
    }
    const limit = Math.min(Math.max(o.limit ?? 50, 1), 200);
    const page = all.slice(start, start + limit);
    const hasMore = start + limit < all.length;
    return { runs: page, hasMore, ...(hasMore && page.length ? { nextCursor: page[page.length - 1]!.id } : {}) };
  }

  allRunSummaries(id: string): EndpointRunSummary[] { return this.index(id); }

  /** Delete runs (a user erased): their files and summaries. */
  deleteRuns(id: string, runIds: string[]): void {
    if (!runIds.length) return;
    const drop = new Set(runIds);
    const dir = this.runsDir(id);
    writeJson(join(dir, "index.json"), this.index(id).filter((r) => !drop.has(r.id)));
    for (const r of drop) if (isRunId(r)) rmSync(join(dir, `${r}.json`), { force: true });
  }

  // ── Sessions (users' conversations) ──

  sessions(id: string): Record<string, EndpointSession> {
    return readJson<Record<string, EndpointSession>>(join(this.dir(id), "sessions.json")) ?? {};
  }

  saveSessions(id: string, sessions: Record<string, EndpointSession>): void {
    writeJson(join(this.dir(id), "sessions.json"), sessions);
  }

  // ── Usage ──

  usage(id: string): EndpointUsage | undefined {
    return readJson<EndpointUsage>(join(this.dir(id), "usage.json"));
  }

  saveUsage(id: string, usage: EndpointUsage): void {
    writeJson(join(this.dir(id), "usage.json"), usage);
  }

  // ── Idempotency ──

  idempotency(id: string): Record<string, { runId: string; until: string }> {
    return readJson<Record<string, { runId: string; until: string }>>(join(this.dir(id), "idempotency.json")) ?? {};
  }

  saveIdempotency(id: string, map: Record<string, { runId: string; until: string }>): void {
    writeJson(join(this.dir(id), "idempotency.json"), map);
  }

  // ── Users' files ──

  userFilesDir(id: string, keyId: string, user: string): string {
    return join(this.dir(id), "users", userDirName(id, keyId, user), "files");
  }

  removeUserFiles(id: string, keyId: string, user: string): void {
    rmSync(join(this.dir(id), "users", userDirName(id, keyId, user)), { recursive: true, force: true });
  }
}
