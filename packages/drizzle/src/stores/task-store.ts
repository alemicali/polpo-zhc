import { inArray, eq, desc, asc, lt, gte, isNull, and, or, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { MAX_TASKS_PAGE, withTaskStamp, type TaskStore, type TaskUpdateOptions } from "@polpo-ai/core/task-store";
import type {
  Task, TaskStatus, Mission, PolpoState, AgentProcess,
} from "@polpo-ai/core/types";
import { assertValidTransition } from "@polpo-ai/core/state-machine";
import { bucketize, bucketMatchesStatus, parseGroupParam, parseListParam, summarizeTaskFacets, type TaskFacets, type TaskListFilter } from "@polpo-ai/core/task-facets";
import { type Dialect, serializeJson, deserializeJson, affectedRows } from "../utils.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyTable = any;

/**
 * Sanitize a user-provided string for an FTS5 MATCH query.
 *
 * FTS5 query syntax treats `"`, `*`, `+`, `-`, `^`, `(`, `)`, and `:` as
 * operators. The simplest safe contract for autocomplete-style search is:
 *
 *  1. Strip everything that isn't alphanumeric, whitespace, or underscore.
 *  2. Collapse multiple spaces.
 *  3. Wrap the final token in `"..."*` so it becomes a prefix match.
 *
 * Returns an empty string when input has no usable tokens — callers should
 * treat that as "no search" (fall back to cursor pagination).
 */
function sanitizeFtsQuery(raw: string): string {
  // Replace every non-word, non-space character with a space — this removes
  // ", *, :, (, ), +, -, etc. without breaking on unicode letters.
  const cleaned = raw
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}_\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  // Split into tokens. Wrap each in double quotes for safety, append `*`
  // to the LAST token so the user gets prefix-match autocomplete behaviour.
  const tokens = cleaned.split(" ").filter(Boolean);
  if (tokens.length === 0) return "";
  return tokens
    .map((tok, i) => i === tokens.length - 1 ? `"${tok}"*` : `"${tok}"`)
    .join(" ");
}

/**
 * The same tokens as sanitizeFtsQuery(), as a PostgreSQL tsquery for the `search` column
 * (`to_tsvector('simple', title/description)`): every token must match, the last one as a prefix.
 * Tokens are letters, digits and `_` only, so they cannot carry tsquery operators.
 */
function toPgTsQuery(raw: string): string {
  const cleaned = raw
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}_\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const tokens = cleaned.split(" ").filter(Boolean);
  return tokens.map((tok, i) => i === tokens.length - 1 ? `'${tok}':*` : `'${tok}'`).join(" & ");
}

/** getTasksPage()/getTaskFacets() options as a TaskListFilter (a list option may be a string, "a,b" or a list). */
function toFilter(o: {
  q?: string | null; status?: string | readonly string[] | null; notReached?: boolean | null;
  group?: string | readonly string[] | null; assignTo?: string | readonly string[] | null;
  missionId?: string | null;
  updatedSince?: string | null; createdSince?: string | null;
  updatedBefore?: string | null; createdBefore?: string | null;
}): TaskListFilter {
  // a group may legitimately be "" (no mission) when given as a list; as a string, the whole
  // value is a group too (a mission's name may hold commas), besides its comma-separated parts
  const groups = Array.isArray(o.group) ? [...new Set(o.group as string[])] : parseGroupParam(o.group as string | null | undefined);
  return {
    q: o.q ?? null,
    status: parseListParam(o.status as string | readonly string[] | null | undefined) ?? null,
    notReached: o.notReached ?? null,
    group: groups?.length ? groups : null,
    missionId: o.missionId || null,
    assignTo: parseListParam(o.assignTo as string | readonly string[] | null | undefined) ?? null,
    updatedSince: o.updatedSince || null,
    createdSince: o.createdSince || null,
    updatedBefore: o.updatedBefore || null,
    createdBefore: o.createdBefore || null,
  };
}

/** A list's filters as raw SQLite clauses on the `t` alias (the FTS5 query is raw SQL). */
function rawSqliteFilters(f: TaskListFilter): { clauses: string[]; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const list = (col: string, values: readonly string[]) => { clauses.push(`${col} IN (${values.map(() => "?").join(", ")})`); params.push(...values); };
  if (f.status?.length) list("t.status", f.status);
  if (f.notReached !== null && f.notReached !== undefined) {
    const nr = `(CASE WHEN t.status = 'done' AND json_valid(t.result) THEN (CASE WHEN json_type(t.result, '$.skipped.node') = 'text' OR ltrim(coalesce(json_extract(t.result, '$.stdout'), '')) LIKE 'Skipped: the decision "%' THEN 1 ELSE 0 END) ELSE 0 END)`;
    clauses.push(`${nr} = ${f.notReached ? 1 : 0}`);
  }
  if (f.group?.length) {
    const named = f.group.filter(Boolean);
    const parts: string[] = [];
    if (named.length) { parts.push(`t."group" IN (${named.map(() => "?").join(", ")})`); params.push(...named); }
    if (f.group.includes("")) parts.push(`(t."group" IS NULL OR t."group" = '')`);
    clauses.push(`(${parts.join(" OR ")})`);
  }
  if (f.missionId) { clauses.push("t.mission_id = ?"); params.push(f.missionId); }
  if (f.assignTo?.length) list("t.assign_to", f.assignTo);
  if (f.updatedSince) { clauses.push("t.updated_at >= ?"); params.push(f.updatedSince); }
  if (f.createdSince) { clauses.push("t.created_at >= ?"); params.push(f.createdSince); }
  if (f.updatedBefore) { clauses.push("t.updated_at < ?"); params.push(f.updatedBefore); }
  if (f.createdBefore) { clauses.push("t.created_at < ?"); params.push(f.createdBefore); }
  return { clauses, params };
}

export interface TaskStoreSchema {
  tasks: AnyTable;
  missions: AnyTable;
  metadata: AnyTable;
  processes: AnyTable;
}

export class DrizzleTaskStore implements TaskStore {
  /**
   * Decoded tasks by id, with the updated_at they were read at. getAllTasks() runs every
   * supervisor tick and every chat turn; decoding all rows (results, outcomes) dominated its cost.
   * Now only (id, updated_at) is read each time and only changed rows are fetched. Writes through
   * this store drop their entry, so two writes within the same millisecond are never missed;
   * writes by other processes are caught by updated_at. Callers get copies.
   */
  /** Decoded tasks by id, valid while the row's version and updated_at are unchanged. */
  private cache = new Map<string, { stamp: string; task: Task }>();
  /** Last process list written: the supervisor saves it every tick, usually unchanged. */
  private lastProcesses?: string;

  constructor(
    private db: any,
    private schema: TaskStoreSchema,
    private dialect: Dialect,
  ) {}

  // ── Helpers ──────────────────────────────────────────────────────────

  private rowToTask(row: any): Task {
    const d = this.dialect;
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      assignTo: row.assignTo,
      group: row.group ?? undefined,
      missionId: row.missionId ?? undefined,
      dependsOn: deserializeJson<string[]>(row.dependsOn, [], d),
      status: row.status as TaskStatus,
      retries: row.retries,
      maxRetries: row.maxRetries,
      maxDuration: row.maxDuration ?? undefined,
      retryPolicy: deserializeJson(row.retryPolicy, undefined, d),
      expectations: deserializeJson(row.expectations, [], d),
      metrics: deserializeJson(row.metrics, [], d),
      result: deserializeJson(row.result, undefined, d),
      phase: row.phase ?? undefined,
      fixAttempts: row.fixAttempts ?? 0,
      resolutionAttempts: row.resolutionAttempts ?? 0,
      originalDescription: row.originalDescription ?? undefined,
      sessionId: row.sessionId ?? undefined,
      notifications: deserializeJson(row.notifications, undefined, d),
      outcomes: deserializeJson(row.outcomes, undefined, d),
      expectedOutcomes: deserializeJson(row.expectedOutcomes, undefined, d),
      deadline: row.deadline ?? undefined,
      priority: row.priority ? Number(row.priority) : undefined,
      sideEffects: row.sideEffects ? Boolean(row.sideEffects) : undefined,
      revisionCount: row.revisionCount ?? undefined,
      ...(row.runs != null ? { runs: deserializeJson(row.runs, undefined, d) } : {}),
      ...(row.toolScope != null ? { toolScope: deserializeJson(row.toolScope, undefined, d) } : {}),
      ...(row.sandbox != null ? { sandbox: deserializeJson(row.sandbox, undefined, d) } : {}),
      ...(row.pause != null ? { pause: deserializeJson(row.pause, undefined, d) } : {}),
      ...(row.engineOverride != null ? { engineOverride: deserializeJson(row.engineOverride, undefined, d) } : {}),
      ...(row.rateLimit != null ? { rateLimit: deserializeJson(row.rateLimit, undefined, d) } : {}),
      ...(row.cancellation != null ? { cancellation: deserializeJson(row.cancellation, undefined, d) } : {}),
      ...(row.requestedBy ? { requestedBy: row.requestedBy } : {}),
      ...(row.agentVersion ? { agentVersion: row.agentVersion } : {}),
      ...(row.origin != null ? { origin: deserializeJson(row.origin, undefined, d) } : {}),
      ...(row.outputStorage === "bucket" || row.outputStorage === "local" ? { outputStorage: row.outputStorage } : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private taskToValues(task: Partial<Task> & { id: string }): Record<string, unknown> {
    const d = this.dialect;
    const v: Record<string, unknown> = {};
    if (task.id !== undefined) v.id = task.id;
    if (task.title !== undefined) v.title = task.title;
    if (task.description !== undefined) v.description = task.description;
    if (task.assignTo !== undefined) v.assignTo = task.assignTo;
    if (task.group !== undefined) v.group = task.group;
    if (task.missionId !== undefined) v.missionId = task.missionId;
    if (task.dependsOn !== undefined) v.dependsOn = serializeJson(task.dependsOn, d);
    if (task.status !== undefined) v.status = task.status;
    if (task.retries !== undefined) v.retries = task.retries;
    if (task.maxRetries !== undefined) v.maxRetries = task.maxRetries;
    if (task.maxDuration !== undefined) v.maxDuration = task.maxDuration;
    if (task.retryPolicy !== undefined) v.retryPolicy = serializeJson(task.retryPolicy, d);
    if (task.expectations !== undefined) v.expectations = serializeJson(task.expectations, d);
    if (task.metrics !== undefined) v.metrics = serializeJson(task.metrics, d);
    if (task.result !== undefined) v.result = serializeJson(task.result, d);
    if (task.phase !== undefined) v.phase = task.phase;
    if (task.fixAttempts !== undefined) v.fixAttempts = task.fixAttempts;
    if (task.resolutionAttempts !== undefined) v.resolutionAttempts = task.resolutionAttempts;
    if (task.originalDescription !== undefined) v.originalDescription = task.originalDescription;
    if (task.sessionId !== undefined) v.sessionId = task.sessionId;
    if (task.notifications !== undefined) v.notifications = serializeJson(task.notifications, d);
    if (task.outcomes !== undefined) v.outcomes = serializeJson(task.outcomes, d);
    if (task.expectedOutcomes !== undefined) v.expectedOutcomes = serializeJson(task.expectedOutcomes, d);
    if (task.deadline !== undefined) v.deadline = task.deadline;
    if (task.priority !== undefined) v.priority = String(task.priority);
    if (task.sideEffects !== undefined) v.sideEffects = task.sideEffects ? 1 : 0;
    if (task.revisionCount !== undefined) v.revisionCount = task.revisionCount;
    if (task.runs !== undefined) v.runs = serializeJson(task.runs, d);
    // present with undefined/null: cleared (back to inheriting the agent's tools)
    if ("toolScope" in task) v.toolScope = task.toolScope ? serializeJson(task.toolScope, d) : null;
    // present with undefined/null: cleared (back to the agent's default computer)
    if ("sandbox" in task) v.sandbox = task.sandbox ? serializeJson(task.sandbox, d) : null;
    // present with undefined/null: cleared
    if ("pause" in task) v.pause = task.pause ? serializeJson(task.pause, d) : null;
    // present with undefined/null: cleared (back to the agent's effort and model)
    if ("engineOverride" in task) v.engineOverride = task.engineOverride ? serializeJson(task.engineOverride, d) : null;
    // present with undefined/null: cleared (no rate limit to wait out)
    if ("rateLimit" in task) v.rateLimit = task.rateLimit ? serializeJson(task.rateLimit, d) : null;
    // present with undefined/null: cleared
    if ("cancellation" in task) v.cancellation = task.cancellation ? serializeJson(task.cancellation, d) : null;
    if (task.requestedBy !== undefined) v.requestedBy = task.requestedBy || null;
    // present with undefined: cleared (back to production)
    if ("agentVersion" in task) v.agentVersion = task.agentVersion || null;
    if (task.origin !== undefined) v.origin = serializeJson(task.origin, d);
    // present with undefined/null: cleared (inherit)
    if ("outputStorage" in task) v.outputStorage = task.outputStorage ?? null;
    if (task.createdAt !== undefined) v.createdAt = task.createdAt;
    if (task.updatedAt !== undefined) v.updatedAt = task.updatedAt;
    return v;
  }

  private rowToMission(row: any): Mission {
    const d = this.dialect;
    return {
      id: row.id,
      name: row.name,
      data: row.data,
      prompt: row.prompt ?? undefined,
      status: row.status,
      schedule: row.schedule ?? undefined,
      endDate: row.endDate ?? undefined,
      qualityThreshold: row.qualityThreshold ? Number(row.qualityThreshold) : undefined,
      deadline: row.deadline ?? undefined,
      notifications: deserializeJson(row.notifications, undefined, d),
      executionCount: row.executionCount ?? 0,
      ...(row.budgetUsd ? { budgetUsd: Number(row.budgetUsd) } : {}),
      ...(row.pauseReason ? { pauseReason: row.pauseReason } : {}),
      ...(row.owner ? { owner: row.owner } : {}),
      ...(row.origin != null ? { origin: deserializeJson(row.origin, undefined, d) } : {}),
      ...(row.outputStorage === "bucket" || row.outputStorage === "local" ? { outputStorage: row.outputStorage } : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private rowToProcess(row: any): AgentProcess {
    return {
      agentName: row.agentName,
      pid: row.pid,
      taskId: row.taskId,
      startedAt: row.startedAt,
      alive: Boolean(row.alive),
      activity: deserializeJson(row.activity, {
        filesCreated: [], filesEdited: [], toolCalls: 0, totalTokens: 0, lastUpdate: "",
      }, this.dialect),
    };
  }

  // ── State ────────────────────────────────────────────────────────────

  async getState(): Promise<PolpoState> {
    const { metadata, tasks, processes } = this.schema;

    const metaRows: any[] = await this.db.select().from(metadata);
    const meta: Record<string, string> = {};
    for (const r of metaRows) meta[r.key] = r.value;

    let teams: any[] = [];
    if (meta.teams) {
      teams = deserializeJson<any[]>(meta.teams, [], this.dialect);
    } else if (meta.team) {
      teams = [deserializeJson(meta.team, { name: "default", agents: [] }, this.dialect)];
    }

    const allTasks = await this.getAllTasks();
    const procRows: any[] = await this.db.select().from(processes);

    return {
      project: meta.project ?? "",
      teams,
      tasks: allTasks,
      processes: procRows.map((r) => this.rowToProcess(r)),
      startedAt: meta.startedAt,
      completedAt: meta.completedAt,
    };
  }

  async setState(partial: Partial<PolpoState>): Promise<void> {
    const { metadata, tasks, processes } = this.schema;
    const d = this.dialect;

    // SQLite transactions require synchronous callbacks — execute directly.
    const upsertMeta = (db: any, key: string, value: unknown) =>
      db.insert(metadata).values({ key, value })
        .onConflictDoUpdate({ target: metadata.key, set: { value } });

    const exec = async (db: any) => {
      if (partial.project !== undefined) {
        await upsertMeta(db, "project", partial.project);
      }
      if (partial.teams !== undefined) {
        const val = serializeJson(partial.teams, this.dialect);
        await upsertMeta(db, "teams", val);
      }
      if (partial.startedAt !== undefined) {
        await upsertMeta(db, "startedAt", partial.startedAt);
      }
      if (partial.completedAt !== undefined) {
        await upsertMeta(db, "completedAt", partial.completedAt);
      }
      const processesJson = partial.processes !== undefined ? JSON.stringify(partial.processes) : undefined;
      if (partial.processes !== undefined && processesJson !== this.lastProcesses) {
        this.lastProcesses = processesJson;
        await db.delete(processes);
        for (const p of partial.processes) {
          await db.insert(processes).values({
            agentName: p.agentName,
            pid: p.pid,
            taskId: p.taskId,
            startedAt: p.startedAt,
            alive: p.alive ? 1 : 0,
            activity: serializeJson(p.activity, d),
          });
        }
      }
      if (partial.tasks !== undefined) {
        this.writeGen++; this.cache.clear();
        await db.delete(tasks);
        for (const t of partial.tasks) {
          await db.insert(tasks).values(this.taskToValues(t));
        }
      }
    };

    // Execute directly without transaction.
    // Neon HTTP driver doesn't support transactions, and
    // SQLite better-sqlite3 transactions don't support async callbacks.
    // Individual upserts are idempotent — no transaction needed for correctness.
    await exec(this.db);
  }

  // ── Task CRUD ────────────────────────────────────────────────────────

  async addTask(input: Omit<Task, "id" | "status" | "retries" | "createdAt" | "updatedAt"> & { status?: TaskStatus }): Promise<Task> {
    const now = new Date().toISOString();
    const task: Task = {
      ...input,
      id: nanoid(),
      status: input.status ?? "pending",
      retries: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.writeGen++;
    await this.db.insert(this.schema.tasks).values(this.taskToValues(task));
    this.writeGen++;
    return task;
  }

  async getTask(taskId: string): Promise<Task | undefined> {
    const rows: any[] = await this.db.select().from(this.schema.tasks)
      .where(eq(this.schema.tasks.id, taskId));
    return rows.length > 0 ? this.rowToTask(rows[0]) : undefined;
  }

  /** SQL for "version + 1": every writer (any process) bumps it, so cached copies notice. */
  private nextVersion(): SQL {
    return sql`${this.schema.tasks.version} + 1`;
  }

  /** The refresh of the cache in flight: concurrent callers share one heads query and one load. */
  private refreshing: { gen: number; heads: Promise<Array<{ id: string; updatedAt: string; version: number }>> } | null = null;
  /** Bumped by every write through this store: a refresh started before a write is not shared after it. */
  private writeGen = 0;

  /**
   * Every task. Rows are cached by stamp (version + updatedAt) and only the changed ones are read
   * again; concurrent calls share one refresh (a write made meanwhile starts a new one). Callers
   * still get copies they may change freely, but the nested values (runs, outcomes, result, …) are
   * copied only when a caller reads them: most callers read status, title or group, and copying
   * every task in full per call held hundreds of MB per caller with thousands of tasks.
   */
  async getAllTasks(): Promise<Task[]> {
    if (!this.refreshing || this.refreshing.gen !== this.writeGen) {
      const run = { gen: this.writeGen, heads: this.refreshCache() };
      this.refreshing = run;
      run.heads.finally(() => { if (this.refreshing === run) this.refreshing = null; }).catch(() => {});
    }
    const heads = await this.refreshing.heads;
    return heads.flatMap((h) => {
      const entry = this.cache.get(h.id);
      // the stamp (version + updatedAt) lets the list routes validate without hashing the content
      return entry ? [withTaskStamp(lazyCopy(entry.task), entry.stamp)] : [];
    });
  }

  private async refreshCache(): Promise<Array<{ id: string; updatedAt: string; version: number }>> {
    const t = this.schema.tasks;
    const heads: Array<{ id: string; updatedAt: string; version: number }> = await this.db
      .select({ id: t.id, updatedAt: t.updatedAt, version: t.version }).from(t).orderBy(asc(t.createdAt));
    const stale = heads.filter((h) => this.cache.get(h.id)?.stamp !== stampOf(h)).map((h) => h.id);
    for (let i = 0; i < stale.length; i += 500) {
      const rows: any[] = await this.db.select().from(t).where(inArray(t.id, stale.slice(i, i + 500)));
      for (const row of rows) {
        this.cache.set(row.id, { stamp: stampOf(row), task: this.rowToTask(row) });
      }
    }
    if (this.cache.size > heads.length) {
      const present = new Set(heads.map((h) => h.id));
      for (const id of this.cache.keys()) if (!present.has(id)) this.cache.delete(id);
    }
    return heads;
  }

  /**
   * Cursor-paginated task list, optionally filtered + full-text searched.
   *
   * - When `q` is set, results come from full-text search ranked by
   *   relevance: the FTS5 virtual table `tasks_fts` on SQLite, the generated
   *   `search` tsvector column (GIN index) on PostgreSQL. Rank ordering and
   *   updated_at ordering are incompatible, so search pages by `offset`.
   * - When `q` is empty, results are ordered by `updated_at DESC, id DESC`. `after` (the last
   *   row's updatedAt and id) pages strictly past that row, so rows sharing a timestamp are
   *   never skipped; the older `cursor` (a bare updatedAt) still pages with `updated_at < cursor`.
   * - The filters (status / notReached / group / assignTo / updatedSince / createdSince /
   *   updatedBefore / createdBefore; a
   *   string or a list for the list ones) are AND-combined with both modes.
   * - `hasMore` is determined by fetching `limit + 1` rows.
   * - If full-text search is unavailable (or `q` has no searchable token),
   *   a case-insensitive substring match on title/description is used.
   */
  async getTasksPage(opts: {
    limit?: number;
    cursor?: string | null;
    after?: { updatedAt: string; id?: string } | null;
    /** Rows to skip (search pages: rank order has no cursor). */
    offset?: number | null;
    q?: string | null;
    status?: string | readonly string[] | null;
    notReached?: boolean | null;
    group?: string | readonly string[] | null;
    assignTo?: string | readonly string[] | null;
    /** The tasks of this mission (exact id). */
    missionId?: string | null;
    updatedSince?: string | null;
    createdSince?: string | null;
    updatedBefore?: string | null;
    createdBefore?: string | null;
  }): Promise<{ tasks: Task[]; nextCursor: string | null; hasMore: boolean }> {
    const limit = Math.min(Math.max(1, opts.limit ?? 50), MAX_TASKS_PAGE);
    const fetchLimit = limit + 1;
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const t = this.schema.tasks;
    const f = toFilter(opts);
    const filters = this.filterSql(f);

    let rows: any[];

    if (opts.q && opts.q.trim().length > 0 && this.dialect === "sqlite") {
      // FTS5 path. We sanitize + append `*` for prefix matching before
      // calling drizzle (see sanitizeFtsQuery() in stores/index helpers).
      const ftsQuery = sanitizeFtsQuery(opts.q);
      // Raw SQL is safer here than mixing the `MATCH` operator with the
      // Drizzle query builder — better-sqlite3 binds `?` parameters
      // positionally and FTS5 needs the raw match string.
      const raw = rawSqliteFilters(f);
      const params: any[] = [ftsQuery, ...raw.params, fetchLimit, offset];
      const filterSql = raw.clauses.length > 0 ? `AND ${raw.clauses.join(" AND ")}` : "";
      const stmt = `
        SELECT t.* FROM tasks t
        JOIN tasks_fts f ON t.rowid = f.rowid
        WHERE tasks_fts MATCH ? ${filterSql}
        ORDER BY rank
        LIMIT ? OFFSET ?
      `;
      try {
        if (!ftsQuery) throw new Error("no searchable token");
        // better-sqlite3 exposes the underlying client on `db.$client`.
        // Fallback: use the raw `db.session.client` (drizzle internals).
        const client = (this.db as any).$client ?? (this.db as any).session?.client;
        if (!client?.prepare) throw new Error("no raw sqlite client");
        const found = client.prepare(stmt).all(...params);
        rows = found.map((r: any) => this.mapSnakeRow(r));
      } catch {
        // FTS5 missing or any other error: fall back to a substring search
        // so the endpoint still returns *something* useful.
        rows = await this.db.select().from(t)
          .where(and(this.substringSql(opts.q), ...filters))
          .orderBy(desc(t.updatedAt), desc(t.id))
          .limit(fetchLimit).offset(offset);
      }
    } else if (opts.q && opts.q.trim().length > 0 && this.dialect === "pg") {
      rows = await this.searchTasksPg(opts.q, filters, fetchLimit, offset);
    } else {
      // Cursor path.
      const where = [...filters];
      if (opts.after?.id !== undefined) {
        where.push(or(lt(t.updatedAt, opts.after.updatedAt), and(eq(t.updatedAt, opts.after.updatedAt), lt(t.id, opts.after.id)))!);
      } else if (opts.after) {
        where.push(lt(t.updatedAt, opts.after.updatedAt));
      } else if (opts.cursor) {
        where.push(lt(t.updatedAt, opts.cursor));
      }
      const whereClause = where.length === 0 ? undefined
        : where.length === 1 ? where[0] : and(...where);

      const query = this.db.select().from(t)
        .orderBy(desc(t.updatedAt), desc(t.id))
        .limit(fetchLimit);
      const finalQuery = whereClause ? query.where(whereClause) : query;
      rows = await finalQuery;
    }

    const hasMore = rows.length > limit;
    const data = hasMore ? rows.slice(0, limit) : rows;
    // the stamp (version + updatedAt) lets the list routes validate without hashing the content;
    // a row read without its version gets none (the route then hashes the content)
    const tasks = data.map((r) => {
      const task = this.rowToTask(r);
      return r.version != null ? withTaskStamp(task, stampOf(r)) : task;
    });
    const nextCursor = hasMore && tasks.length > 0 ? tasks[tasks.length - 1].updatedAt : null;
    return { tasks, nextCursor, hasMore };
  }

  /**
   * The aggregates of every task matching a list's filters (see @polpo-ai/core/task-facets):
   * one GROUP BY (status, group, assign_to, not reached) in SQL, never loading the tasks.
   * The status filters are left out of the buckets (facets) and applied to `total`.
   */
  async getTaskFacets(opts: Parameters<DrizzleTaskStore["getTasksPage"]>[0]): Promise<TaskFacets> {
    const t = this.schema.tasks;
    const f = toFilter(opts);
    const filters = this.filterSql(f, { ignoreStatus: true });
    const nr = this.notReachedSql();
    const run = async (search: SQL | undefined) => {
      const where = search ? [search, ...filters] : filters;
      const query = this.db
        .select({ status: t.status, group: t.group, assignTo: t.assignTo, notReached: sql<number>`${nr}`, n: sql<number>`count(*)` })
        .from(t);
      const grouped = (where.length ? query.where(and(...where)) : query).groupBy(t.status, t.group, t.assignTo, nr);
      return (await grouped) as Array<{ status: string; group: string | null; assignTo: string; notReached: number | string | boolean; n: number | string }>;
    };
    let rows: Awaited<ReturnType<typeof run>>;
    const q = opts.q?.trim();
    if (!q) rows = await run(undefined);
    else if (this.dialect === "sqlite") {
      const ftsQuery = sanitizeFtsQuery(q);
      try {
        if (!ftsQuery) throw new Error("no searchable token");
        rows = await run(sql`${t}.rowid IN (SELECT rowid FROM tasks_fts WHERE tasks_fts MATCH ${ftsQuery})`);
      } catch {
        rows = await run(this.substringSql(q));
      }
    } else {
      const tsQuery = toPgTsQuery(q);
      rows = [];
      let searched = false;
      if (tsQuery) {
        try {
          rows = await run(sql`${t}.${sql.identifier("search")} @@ to_tsquery('simple', ${tsQuery})`);
          searched = true;
        } catch (err) {
          const e = err as { code?: string; cause?: { code?: string } };
          if ((e.code ?? e.cause?.code) !== "42703") throw err;
        }
      }
      if (!searched) rows = await run(this.substringSql(q));
    }
    const buckets = bucketize(rows.map((r) => ({
      status: r.status, group: r.group, assignTo: r.assignTo,
      notReached: r.notReached === true || Number(r.notReached) === 1, count: Number(r.n),
    })));
    const total = buckets.reduce((n, b) => n + (bucketMatchesStatus(b, f) ? b.count : 0), 0);
    return summarizeTaskFacets(buckets, total);
  }

  /** Tasks per status, counted in SQL (GROUP BY) instead of loading every task. */
  async countTasksByStatus(): Promise<Record<string, number>> {
    const t = this.schema.tasks;
    const rows: Array<{ status: string; n: number | string }> = await this.db
      .select({ status: t.status, n: sql<number>`count(*)` }).from(t).groupBy(t.status);
    const out: Record<string, number> = {};
    for (const row of rows) out[row.status] = Number(row.n);
    return out;
  }

  /**
   * 1 when a decision node left the task out (done, with `result.skipped` or the legacy result
   * text: the same rule as taskSkip()), else 0. No bound parameters, so it can be grouped by.
   */
  private notReachedSql(): SQL {
    const t = this.schema.tasks;
    if (this.dialect === "pg") {
      return sql`(CASE WHEN ${t.status} = 'done' AND (jsonb_typeof(${t.result}->'skipped'->'node') = 'string' OR ltrim(coalesce(${t.result}->>'stdout', '')) LIKE 'Skipped: the decision "%') THEN 1 ELSE 0 END)`;
    }
    return sql`(CASE WHEN ${t.status} = 'done' AND json_valid(${t.result}) THEN (CASE WHEN json_type(${t.result}, '$.skipped.node') = 'text' OR ltrim(coalesce(json_extract(${t.result}, '$.stdout'), '')) LIKE 'Skipped: the decision "%' THEN 1 ELSE 0 END) ELSE 0 END)`;
  }

  /** A list's filters as SQL conditions (AND-combined); `ignoreStatus` leaves the status ones out. */
  private filterSql(f: TaskListFilter, opts: { ignoreStatus?: boolean } = {}): SQL[] {
    const t = this.schema.tasks;
    const out: SQL[] = [];
    if (!opts.ignoreStatus) {
      if (f.status?.length) out.push(f.status.length === 1 ? eq(t.status, f.status[0]) : inArray(t.status, [...f.status]));
      if (f.notReached === true) out.push(sql`${this.notReachedSql()} = 1`);
      if (f.notReached === false) out.push(sql`${this.notReachedSql()} = 0`);
    }
    if (f.group?.length) {
      const named = f.group.filter(Boolean);
      // "" is the tasks with no group
      const none = f.group.includes("") ? or(isNull(t.group), eq(t.group, "")) : undefined;
      const some = named.length === 1 ? eq(t.group, named[0]) : named.length ? inArray(t.group, named) : undefined;
      out.push((none && some ? or(none, some) : (none ?? some))!);
    }
    if (f.missionId) out.push(eq(t.missionId, f.missionId));
    if (f.assignTo?.length) out.push(f.assignTo.length === 1 ? eq(t.assignTo, f.assignTo[0]) : inArray(t.assignTo, [...f.assignTo]));
    if (f.updatedSince) out.push(gte(t.updatedAt, f.updatedSince));
    if (f.createdSince) out.push(gte(t.createdAt, f.createdSince));
    if (f.updatedBefore) out.push(lt(t.updatedAt, f.updatedBefore));
    if (f.createdBefore) out.push(lt(t.createdAt, f.createdBefore));
    return out;
  }

  /** Case-insensitive substring match on title/description (search without full-text). */
  private substringSql(q: string): SQL {
    const t = this.schema.tasks;
    const like = `%${q.trim().toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return sql`(lower(${t.title}) LIKE ${like} ESCAPE '\\' OR lower(coalesce(${t.description}, '')) LIKE ${like} ESCAPE '\\')`;
  }

  /**
   * PostgreSQL full-text search for getTasksPage(): `search @@ tsquery` (GIN index), ranked by
   * ts_rank with the newest first on ties. Falls back to ILIKE on title/description when the
   * query has no searchable token or the `search` column is missing (database not migrated).
   */
  private async searchTasksPg(q: string, filters: SQL[], fetchLimit: number, offset = 0): Promise<any[]> {
    const t = this.schema.tasks;
    const tsQuery = toPgTsQuery(q);
    if (tsQuery) {
      const query = sql`to_tsquery('simple', ${tsQuery})`;
      const search = sql`${t}.${sql.identifier("search")}`;
      try {
        return await this.db.select().from(t)
          .where(and(sql`${search} @@ ${query}`, ...filters))
          .orderBy(sql`ts_rank(${search}, ${query}) DESC`, desc(t.updatedAt), desc(t.id))
          .limit(fetchLimit).offset(offset);
      } catch (err) {
        // 42703 undefined_column: no `search` column (not migrated), use the substring match.
        const e = err as { code?: string; cause?: { code?: string } };
        if ((e.code ?? e.cause?.code) !== "42703") throw err;
      }
    }
    return this.db.select().from(t)
      .where(and(this.substringSql(q), ...filters))
      .orderBy(desc(t.updatedAt), desc(t.id))
      .limit(fetchLimit).offset(offset);
  }

  /**
   * Map a snake_case row (from raw SQLite query) onto the camelCase shape
   * that `rowToTask` expects. Drizzle does this automatically; raw queries
   * don't.
   */
  private mapSnakeRow(r: any): any {
    return {
      id: r.id,
      title: r.title,
      description: r.description,
      assignTo: r.assign_to,
      group: r.group,
      missionId: r.mission_id,
      dependsOn: r.depends_on,
      status: r.status,
      retries: r.retries,
      maxRetries: r.max_retries,
      maxDuration: r.max_duration,
      retryPolicy: r.retry_policy,
      expectations: r.expectations,
      metrics: r.metrics,
      result: r.result,
      phase: r.phase,
      fixAttempts: r.fix_attempts,
      resolutionAttempts: r.resolution_attempts,
      originalDescription: r.original_description,
      sessionId: r.session_id,
      notifications: r.notifications,
      outcomes: r.outcomes,
      expectedOutcomes: r.expected_outcomes,
      deadline: r.deadline,
      priority: r.priority,
      sideEffects: r.side_effects,
      revisionCount: r.revision_count,
      runs: r.runs,
      toolScope: r.tool_scope,
      sandbox: r.sandbox,
      pause: r.pause,
      engineOverride: r.engine_override,
      rateLimit: r.rate_limit,
      cancellation: r.cancellation,
      requestedBy: r.requested_by,
      agentVersion: r.agent_version,
      origin: r.origin,
      outputStorage: r.output_storage,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      version: r.version,
    };
  }

  async updateTask(taskId: string, updates: Partial<Omit<Task, "id" | "status">>, opts?: TaskUpdateOptions): Promise<Task> {
    const existing = await this.getTask(taskId);
    if (!existing) throw new Error(`Task "${taskId}" not found`);

    const updatedAt = opts?.keepUpdatedAt ? (updates.updatedAt ?? existing.updatedAt) : new Date().toISOString();
    const merged = { ...existing, ...updates, updatedAt };
    const values = this.taskToValues(merged);
    delete values.id;
    this.writeGen++; this.cache.delete(taskId);
    await this.db.update(this.schema.tasks).set({ ...values, version: this.nextVersion() })
      .where(eq(this.schema.tasks.id, taskId));
    this.writeGen++;
    return merged;
  }

  async removeTask(taskId: string): Promise<boolean> {
    this.writeGen++; this.cache.delete(taskId);
    const result = await this.db.delete(this.schema.tasks)
      .where(eq(this.schema.tasks.id, taskId));
    this.writeGen++;
    return affectedRows(result) > 0;
  }

  async removeTasks(filter: (task: Task) => boolean): Promise<number> {
    const all = await this.getAllTasks();
    const toRemove = all.filter(filter);
    if (toRemove.length === 0) return 0;
    for (const t of toRemove) {
      this.writeGen++; this.cache.delete(t.id);
      await this.db.delete(this.schema.tasks)
        .where(eq(this.schema.tasks.id, t.id));
      this.writeGen++;
    }
    return toRemove.length;
  }

  // ── State machine ───────────────────────────────────────────────────

  async transition(taskId: string, newStatus: TaskStatus): Promise<Task> {
    const task = await this.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found`);

    assertValidTransition(task.status, newStatus);

    const now = new Date().toISOString();
    const updates: Record<string, unknown> = { status: newStatus, updatedAt: now };

    // Increment retries on failed → pending
    if (task.status === "failed" && newStatus === "pending") {
      updates.retries = task.retries + 1;
    }

    this.writeGen++; this.cache.delete(taskId);
    await this.db.update(this.schema.tasks).set({ ...updates, version: this.nextVersion() })
      .where(eq(this.schema.tasks.id, taskId));
    this.writeGen++;

    return { ...task, status: newStatus, updatedAt: now, retries: (updates.retries as number) ?? task.retries };
  }

  async unsafeSetStatus(taskId: string, newStatus: TaskStatus, _reason: string): Promise<Task> {
    const task = await this.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found`);

    const now = new Date().toISOString();
    this.writeGen++; this.cache.delete(taskId);
    await this.db.update(this.schema.tasks)
      .set({ status: newStatus, updatedAt: now, version: this.nextVersion() })
      .where(eq(this.schema.tasks.id, taskId));
    this.writeGen++;

    return { ...task, status: newStatus, updatedAt: now };
  }

  // ── Missions ─────────────────────────────────────────────────────────

  async saveMission(input: Omit<Mission, "id" | "createdAt" | "updatedAt">): Promise<Mission> {
    const now = new Date().toISOString();
    const mission: Mission = {
      ...input,
      id: nanoid(),
      createdAt: now,
      updatedAt: now,
    };
    const d = this.dialect;
    await this.db.insert(this.schema.missions).values({
      id: mission.id,
      name: mission.name,
      data: mission.data,
      prompt: mission.prompt ?? null,
      status: mission.status,
      schedule: mission.schedule ?? null,
      endDate: mission.endDate ?? null,
      qualityThreshold: mission.qualityThreshold != null ? String(mission.qualityThreshold) : null,
      deadline: mission.deadline ?? null,
      notifications: serializeJson(mission.notifications, d),
      executionCount: mission.executionCount ?? 0,
      budgetUsd: mission.budgetUsd != null ? String(mission.budgetUsd) : null,
      pauseReason: mission.pauseReason ?? null,
      owner: mission.owner ?? null,
      origin: mission.origin ? serializeJson(mission.origin, d) : null,
      outputStorage: mission.outputStorage ?? null,
      createdAt: mission.createdAt,
      updatedAt: mission.updatedAt,
    });
    return mission;
  }

  async getMission(missionId: string): Promise<Mission | undefined> {
    const rows: any[] = await this.db.select().from(this.schema.missions)
      .where(eq(this.schema.missions.id, missionId));
    return rows.length > 0 ? this.rowToMission(rows[0]) : undefined;
  }

  async getMissionByName(name: string): Promise<Mission | undefined> {
    const rows: any[] = await this.db.select().from(this.schema.missions)
      .where(eq(this.schema.missions.name, name));
    return rows.length > 0 ? this.rowToMission(rows[0]) : undefined;
  }

  async getAllMissions(): Promise<Mission[]> {
    const rows: any[] = await this.db.select().from(this.schema.missions)
      .orderBy(desc(this.schema.missions.createdAt));
    return rows.map((r) => this.rowToMission(r));
  }

  async updateMission(missionId: string, updates: Partial<Omit<Mission, "id">>): Promise<Mission> {
    const existing = await this.getMission(missionId);
    if (!existing) throw new Error(`Mission "${missionId}" not found`);

    const now = new Date().toISOString();
    const d = this.dialect;
    const values: Record<string, unknown> = { updatedAt: now };

    if (updates.name !== undefined) values.name = updates.name;
    if (updates.data !== undefined) values.data = updates.data;
    if (updates.prompt !== undefined) values.prompt = updates.prompt;
    if (updates.status !== undefined) values.status = updates.status;
    if (updates.schedule !== undefined) values.schedule = updates.schedule;
    if (updates.endDate !== undefined) values.endDate = updates.endDate;
    if (updates.qualityThreshold !== undefined) values.qualityThreshold = updates.qualityThreshold != null ? String(updates.qualityThreshold) : null;
    if (updates.deadline !== undefined) values.deadline = updates.deadline;
    if (updates.notifications !== undefined) values.notifications = serializeJson(updates.notifications, d);
    if (updates.executionCount !== undefined) values.executionCount = updates.executionCount;
    // present with undefined (or null) clears them
    if ("budgetUsd" in updates) values.budgetUsd = updates.budgetUsd != null ? String(updates.budgetUsd) : null;
    if ("pauseReason" in updates) values.pauseReason = updates.pauseReason ?? null;
    if ("owner" in updates) values.owner = updates.owner ?? null;
    if ("origin" in updates) values.origin = updates.origin ? serializeJson(updates.origin, d) : null;
    if ("outputStorage" in updates) values.outputStorage = updates.outputStorage ?? null;

    await this.db.update(this.schema.missions).set(values)
      .where(eq(this.schema.missions.id, missionId));

    return { ...existing, ...updates, updatedAt: now };
  }

  async deleteMission(missionId: string): Promise<boolean> {
    const result = await this.db.delete(this.schema.missions)
      .where(eq(this.schema.missions.id, missionId));
    return affectedRows(result) > 0;
  }

  async nextMissionName(): Promise<string> {
    const rows: any[] = await this.db.select().from(this.schema.missions)
      .orderBy(desc(this.schema.missions.createdAt));
    let maxNum = 0;
    for (const r of rows) {
      const match = (r.name as string).match(/^mission-(\d+)$/);
      if (match) maxNum = Math.max(maxNum, Number(match[1]));
    }
    return `mission-${maxNum + 1}`;
  }

  async close(): Promise<void> {
    // Connection lifecycle managed externally
  }
}

/** Copy of plain data: objects and arrays are new, strings (immutable) are shared, not duplicated. */
function copyJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copyJson) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) out[key] = copyJson((value as Record<string, unknown>)[key]);
    return out as T;
  }
  return value;
}

/**
 * A copy of a cached task whose object / array fields are copied on first read (or replaced on
 * first write): the same result as copyJson(task) for any caller, without paying for the fields
 * it never touches. Each such field is an enumerable accessor until then, so spreading,
 * Object.keys and JSON.stringify see the same fields and values.
 */
function lazyCopy<T extends object>(source: T): T {
  const out = {} as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    const value = (source as Record<string, unknown>)[key];
    if (!value || typeof value !== "object") { out[key] = value; continue; }
    const settle = (v: unknown) => { Object.defineProperty(out, key, { value: v, writable: true, enumerable: true, configurable: true }); return v; };
    Object.defineProperty(out, key, {
      enumerable: true,
      configurable: true,
      get: () => settle(copyJson(value)),
      set: (v: unknown) => { settle(v); },
    });
  }
  return out as T;
}

/** Cache key of a task row. */
function stampOf(row: { version?: number | null; updatedAt: string }): string {
  return `${Number(row.version ?? 0)}:${row.updatedAt}`;
}
