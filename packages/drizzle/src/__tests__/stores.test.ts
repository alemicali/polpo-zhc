/**
 * @polpo-ai/drizzle — tests for every Drizzle store, run against both dialects:
 * - SQLite: better-sqlite3 :memory:, always.
 * - PostgreSQL: when POLPO_TEST_DATABASE_URL points to a database the tests may wipe
 *   (e.g. docker run -e POSTGRES_PASSWORD=polpo -p 55432:5432 postgres:18-alpine).
 *
 * The schema comes from the real migrations, so the tests also prove they build a working database.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { drizzle as pgDrizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createPgStores, createSqliteStores, migratePg, migrateSqlite, type DrizzleStores } from "../index.js";
import type { ApprovalRequest } from "@polpo-ai/core/types";

// Provide a deterministic vault key for tests (32 bytes hex-encoded)
process.env.POLPO_VAULT_KEY = randomBytes(32).toString("hex");

const PG_URL = process.env.POLPO_TEST_DATABASE_URL;
const DIALECTS = ["sqlite", ...(PG_URL ? ["postgres"] : [])] as const;

let stores: DrizzleStores;

describe.each(DIALECTS)("%s", (dialect) => {
  let sqlite: InstanceType<typeof Database> | undefined;
  let pg: ReturnType<typeof postgres> | undefined;
  let pgDb: ReturnType<typeof pgDrizzle> | undefined;

  beforeAll(async () => {
    if (dialect !== "postgres") return;
    pg = postgres(PG_URL!, { max: 4, onnotice: () => {} });
    pgDb = pgDrizzle(pg);
    await migratePg(pgDb);
  });

  afterAll(async () => {
    await pg?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    if (dialect === "sqlite") {
      sqlite = new Database(":memory:");
      const db = drizzle(sqlite);
      migrateSqlite(db);
      sqlite.exec("PRAGMA foreign_keys = ON");
      stores = createSqliteStores(db);
      return;
    }
    // Fresh state for each test: empty every table (fast compared to recreating the schema).
    const tables = await pg!`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
    await pg!.unsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`);
    // New store instances too: some keep state in memory (current log session, presence).
    stores = createPgStores(pgDb!);
  });

  afterEach(() => {
    sqlite?.close();
    sqlite = undefined;
  });

  // ═══════════════════════════════════════════════════════════════════════
  // TaskStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzleTaskStore", () => {
    it("addTask + getTask round-trip", async () => {
      const task = await stores.taskStore.addTask({
        title: "Fix bug",
        description: "Fix the login bug",
        assignTo: "claude",
        dependsOn: [],
        maxRetries: 3,
        expectations: [{ type: "llm_review" as const, criteria: "Login works" }],
        metrics: [],
      });

      expect(task.id).toBeDefined();
      expect(task.status).toBe("pending");
      expect(task.retries).toBe(0);
      expect(task.title).toBe("Fix bug");

      const fetched = await stores.taskStore.getTask(task.id);
      expect(fetched).toBeDefined();
      expect(fetched!.title).toBe("Fix bug");
      expect(fetched!.expectations).toEqual([{ type: "llm_review", criteria: "Login works" }]);
    });

    it("keeps a task's runs (where and with what each run executed)", async () => {
      const task = await stores.taskStore.addTask({
        title: "Runs", description: "x", assignTo: "claude", dependsOn: [], maxRetries: 2, expectations: [], metrics: [],
      });
      expect(task.runs).toBeUndefined();
      const runs = [{
        runId: "r1", startedAt: "2026-11-22T10:00:00.000Z", status: "completed" as const, engine: "claude-code" as const,
        computer: { id: "box", kind: "daytona" as const, provider: "daytona" as const, daytonaApi: "v2" as const },
        egress: { mode: "proxy" as const, proxy: "home", tailscale: true }, session: { resumed: true, bootstrapMs: 1300 }, cost: { harnessUsd: 0.02 },
      }];
      await stores.taskStore.updateTask(task.id, { runs });
      expect((await stores.taskStore.getTask(task.id))!.runs).toEqual(runs);
      expect((await stores.taskStore.getAllTasks()).find((t) => t.id === task.id)!.runs).toEqual(runs);
    });

    it("keeps a task's engine override, and clears it (back to the agent's effort and model)", async () => {
      const task = await stores.taskStore.addTask({
        title: "Deep", description: "x", assignTo: "claude", dependsOn: [], maxRetries: 2, expectations: [], metrics: [],
        engineOverride: { effort: "high", model: "openai:gpt-5" },
      });
      expect((await stores.taskStore.getTask(task.id))!.engineOverride).toEqual({ effort: "high", model: "openai:gpt-5" });
      await stores.taskStore.updateTask(task.id, { engineOverride: { effort: "max" } });
      expect((await stores.taskStore.getAllTasks()).find((t) => t.id === task.id)!.engineOverride).toEqual({ effort: "max" });
      // another change keeps it (a retry, a status change)
      await stores.taskStore.updateTask(task.id, { title: "Deep 2", retries: 1 });
      expect((await stores.taskStore.getTask(task.id))!.engineOverride).toEqual({ effort: "max" });
      await stores.taskStore.updateTask(task.id, { engineOverride: undefined });
      expect((await stores.taskStore.getTask(task.id))!.engineOverride).toBeUndefined();
    });

    it("keeps a task's cancellation (who, when, why), lists it under status cancelled, and retries it to pending", async () => {
      const task = await stores.taskStore.addTask({
        title: "Abort me", description: "x", assignTo: "kimi", dependsOn: [], maxRetries: 2, expectations: [], metrics: [],
      });
      const cancellation = { at: "2026-12-01T10:00:00.000Z", by: "anna@acme.com", reason: "Mission aborted", cause: "mission_abort" as const, from: "pending" as const };
      await stores.taskStore.updateTask(task.id, { cancellation });
      await stores.taskStore.transition(task.id, "cancelled");
      const got = (await stores.taskStore.getTask(task.id))!;
      expect(got.status).toBe("cancelled");
      expect(got.cancellation).toEqual(cancellation);
      expect((await stores.taskStore.getAllTasks()).find((t) => t.id === task.id)!.cancellation).toEqual(cancellation);
      // a retry from cancelled is not counted as a retry (it did not fail)
      const retried = await stores.taskStore.transition(task.id, "pending");
      expect(retried.retries).toBe(0);
      expect((await stores.taskStore.getTask(task.id))!.retries).toBe(0);
    });

    it("keeps a task's rate-limit wait (retryAt survives a restart), and clears it", async () => {
      const task = await stores.taskStore.addTask({
        title: "Upload", description: "x", assignTo: "kimi", dependsOn: [], maxRetries: 2, expectations: [], metrics: [],
      });
      const rateLimit = { retries: 2, retryAt: "2026-11-30T10:02:00.000Z", provider: "Cloudflare Workers AI", key: "opencode|workers-ai/@cf/kimi", at: "2026-11-30T10:00:00.000Z", message: "Too Many Requests" };
      await stores.taskStore.updateTask(task.id, { rateLimit });
      expect((await stores.taskStore.getTask(task.id))!.rateLimit).toEqual(rateLimit);
      expect((await stores.taskStore.getAllTasks()).find((t) => t.id === task.id)!.rateLimit).toEqual(rateLimit);
      await stores.taskStore.updateTask(task.id, { title: "Upload 2" });
      expect((await stores.taskStore.getTask(task.id))!.rateLimit).toEqual(rateLimit);
      await stores.taskStore.updateTask(task.id, { rateLimit: undefined });
      expect((await stores.taskStore.getTask(task.id))!.rateLimit).toBeUndefined();
    });

    it("keeps a task's tool scope, and clears it (back to the agent's tools)", async () => {
      const toolScope = { connectors: ["gmail-2"], connectorTools: { "gmail-2": ["send_email"] }, allowedTools: ["read"] };
      const task = await stores.taskStore.addTask({
        title: "Scoped", description: "x", assignTo: "claude", dependsOn: [], maxRetries: 2, expectations: [], metrics: [], toolScope,
      });
      expect((await stores.taskStore.getTask(task.id))!.toolScope).toEqual(toolScope);
      await stores.taskStore.updateTask(task.id, { toolScope: { connectors: "none" } });
      expect((await stores.taskStore.getAllTasks()).find((t) => t.id === task.id)!.toolScope).toEqual({ connectors: "none" });
      await stores.taskStore.updateTask(task.id, { title: "Scoped 2" });
      expect((await stores.taskStore.getTask(task.id))!.toolScope).toEqual({ connectors: "none" });
      await stores.taskStore.updateTask(task.id, { toolScope: undefined });
      expect((await stores.taskStore.getTask(task.id))!.toolScope).toBeUndefined();
    });

    it("keeps a task's sandbox (the computer it runs on), and clears it (back to the agent's default)", async () => {
      const task = await stores.taskStore.addTask({
        title: "Boxed", description: "x", assignTo: "claude", dependsOn: [], maxRetries: 2, expectations: [], metrics: [], sandbox: { computer: "daytona-box" },
      });
      expect((await stores.taskStore.getTask(task.id))!.sandbox).toEqual({ computer: "daytona-box" });
      await stores.taskStore.updateTask(task.id, { title: "Boxed 2" });
      expect((await stores.taskStore.getAllTasks()).find((t) => t.id === task.id)!.sandbox).toEqual({ computer: "daytona-box" });
      await stores.taskStore.updateTask(task.id, { sandbox: undefined });
      expect((await stores.taskStore.getTask(task.id))!.sandbox).toBeUndefined();
    });

    it("pauses a task (status paused, the pause record kept) and resumes it", async () => {
      const task = await stores.taskStore.addTask({
        title: "Pausable", description: "x", assignTo: "claude", dependsOn: [], maxRetries: 2, expectations: [], metrics: [],
      });
      const pause = { at: "2026-11-28T08:00:00.000Z", by: "anna@acme.com", reason: "waiting for the logo", from: "in_progress" as const, runId: "r1" };
      await stores.taskStore.updateTask(task.id, { pause });
      await stores.taskStore.transition(task.id, "paused");
      expect(await stores.taskStore.getTask(task.id)).toMatchObject({ status: "paused", pause });
      expect((await stores.taskStore.getAllTasks()).find((t) => t.id === task.id)).toMatchObject({ status: "paused", pause });
      await stores.taskStore.updateTask(task.id, { pause: { ...pause, resumedAt: "2026-11-28T09:00:00.000Z", resumedBy: "bob@acme.com" } });
      const resumed = await stores.taskStore.transition(task.id, "pending");
      expect(resumed.retries).toBe(0);
      expect((await stores.taskStore.getTask(task.id))!.pause).toMatchObject({ resumedBy: "bob@acme.com" });
      await stores.taskStore.updateTask(task.id, { pause: undefined });
      expect((await stores.taskStore.getTask(task.id))!.pause).toBeUndefined();
    });

    it("getAllTasks returns ordered by createdAt", async () => {
      await stores.taskStore.addTask({
        title: "A", description: "first", assignTo: "claude", dependsOn: [], maxRetries: 2, expectations: [], metrics: [],
      });
      await stores.taskStore.addTask({
        title: "B", description: "second", assignTo: "claude", dependsOn: [], maxRetries: 2, expectations: [], metrics: [],
      });

      const all = await stores.taskStore.getAllTasks();
      expect(all).toHaveLength(2);
      expect(all[0].title).toBe("A");
      expect(all[1].title).toBe("B");
    });

    it("getAllTasks: concurrent calls share one refresh, a write is always seen, callers get independent copies", async () => {
      const task = await stores.taskStore.addTask({
        title: "Shared", description: "d", assignTo: "claude", dependsOn: [], maxRetries: 2, expectations: [], metrics: [],
        runs: [{ id: "r1" }] as any,
      });
      const [a, b] = await Promise.all([stores.taskStore.getAllTasks(), stores.taskStore.getAllTasks()]);
      const ta = a.find((t) => t.id === task.id)!, tb = b.find((t) => t.id === task.id)!;
      // each caller gets its own task object: top-level changes stay local
      expect(ta).not.toBe(tb);
      ta.title = "changed by a caller";
      expect((await stores.taskStore.getAllTasks()).find((t) => t.id === task.id)!.title).toBe("Shared");
      // nested values are copied when read: a caller's change stays its own
      expect(ta.runs).not.toBe(tb.runs);
      (ta.runs as any[]).push({ id: "r2" });
      expect(tb.runs).toEqual([{ id: "r1" }]);
      expect({ ...tb }.runs).toEqual([{ id: "r1" }]);
      expect(JSON.parse(JSON.stringify(tb)).runs).toEqual([{ id: "r1" }]);
      tb.runs = [] as any;
      expect(tb.runs).toEqual([]);
      expect((await stores.taskStore.getAllTasks()).find((t) => t.id === task.id)!.runs).toEqual([{ id: "r1" }]);
      // a write made while a refresh is in flight is seen by the next call
      const pending = stores.taskStore.getAllTasks();
      await stores.taskStore.updateTask(task.id, { title: "After write" });
      await pending;
      expect((await stores.taskStore.getAllTasks()).find((t) => t.id === task.id)!.title).toBe("After write");
    });

    it("updateTask merges fields", async () => {
      const task = await stores.taskStore.addTask({
        title: "Original", description: "desc", assignTo: "claude", dependsOn: [], maxRetries: 2, expectations: [], metrics: [],
      });

      const updated = await stores.taskStore.updateTask(task.id, { title: "Updated" });
      expect(updated.title).toBe("Updated");
      expect(updated.description).toBe("desc"); // unchanged

      const fetched = await stores.taskStore.getTask(task.id);
      expect(fetched!.title).toBe("Updated");
    });

    it("removeTask deletes by ID", async () => {
      const task = await stores.taskStore.addTask({
        title: "Delete me", description: "d", assignTo: "claude", dependsOn: [], maxRetries: 2, expectations: [], metrics: [],
      });

      const removed = await stores.taskStore.removeTask(task.id);
      expect(removed).toBe(true);

      const fetched = await stores.taskStore.getTask(task.id);
      expect(fetched).toBeUndefined();
    });

    it("removeTasks with filter", async () => {
      await stores.taskStore.addTask({
        title: "Keep", description: "d", assignTo: "claude", dependsOn: [], maxRetries: 2, expectations: [], metrics: [],
      });
      await stores.taskStore.addTask({
        title: "Remove", description: "d", assignTo: "claude", dependsOn: [], maxRetries: 2, expectations: [], metrics: [], group: "old",
      });

      const count = await stores.taskStore.removeTasks((t) => t.group === "old");
      expect(count).toBe(1);

      const all = await stores.taskStore.getAllTasks();
      expect(all).toHaveLength(1);
      expect(all[0].title).toBe("Keep");
    });

    it("transition validates state machine", async () => {
      const task = await stores.taskStore.addTask({
        title: "T", description: "d", assignTo: "claude", dependsOn: [], maxRetries: 2, expectations: [], metrics: [],
      });

      // pending → assigned is valid
      const assigned = await stores.taskStore.transition(task.id, "assigned");
      expect(assigned.status).toBe("assigned");

      // assigned → pending is invalid
      await expect(stores.taskStore.transition(task.id, "pending")).rejects.toThrow();
    });

    it("transition increments retries on failed→pending", async () => {
      const task = await stores.taskStore.addTask({
        title: "T", description: "d", assignTo: "claude", dependsOn: [], maxRetries: 3, expectations: [], metrics: [],
      });

      await stores.taskStore.transition(task.id, "assigned");
      await stores.taskStore.transition(task.id, "in_progress");
      await stores.taskStore.transition(task.id, "failed");

      const retried = await stores.taskStore.transition(task.id, "pending");
      expect(retried.retries).toBe(1);
    });

    it("unsafeSetStatus bypasses state machine", async () => {
      const task = await stores.taskStore.addTask({
        title: "T", description: "d", assignTo: "claude", dependsOn: [], maxRetries: 2, expectations: [], metrics: [],
      });

      // pending → done is not a valid transition, but unsafeSetStatus allows it
      const result = await stores.taskStore.unsafeSetStatus(task.id, "done", "admin override");
      expect(result.status).toBe("done");
    });

    // ── Missions ────────────────────────────────────────────────────────

    it("saveMission + getMission round-trip", async () => {
      const mission = await stores.taskStore.saveMission!({
        name: "mission-1",
        data: '{"tasks":[]}',
        status: "draft",
      });

      expect(mission.id).toBeDefined();
      expect(mission.name).toBe("mission-1");

      const fetched = await stores.taskStore.getMission!(mission.id);
      expect(fetched).toBeDefined();
      expect(fetched!.name).toBe("mission-1");
    });

    it("getMissionByName finds by name", async () => {
      await stores.taskStore.saveMission!({ name: "deploy-v2", data: "{}", status: "draft" });
      const found = await stores.taskStore.getMissionByName!("deploy-v2");
      expect(found).toBeDefined();
      expect(found!.name).toBe("deploy-v2");
    });

    it("updateMission merges fields", async () => {
      const m = await stores.taskStore.saveMission!({ name: "m-1", data: "{}", status: "draft" });
      const updated = await stores.taskStore.updateMission!(m.id, { status: "active" });
      expect(updated.status).toBe("active");
      expect(updated.name).toBe("m-1");
    });

    it("keeps a mission's budget and why it paused; a key given as undefined clears them", async () => {
      const m = await stores.taskStore.saveMission!({ name: "m-budget", data: "{}", status: "active", budgetUsd: 12.5 });
      expect((await stores.taskStore.getMission!(m.id))!.budgetUsd).toBe(12.5);
      await stores.taskStore.updateMission!(m.id, { status: "paused", pauseReason: "budget", budgetUsd: 20 });
      expect(await stores.taskStore.getMission!(m.id)).toMatchObject({ status: "paused", pauseReason: "budget", budgetUsd: 20 });
      await stores.taskStore.updateMission!(m.id, { status: "active" });
      expect((await stores.taskStore.getMission!(m.id))!.pauseReason).toBe("budget");
      await stores.taskStore.updateMission!(m.id, { pauseReason: undefined, budgetUsd: undefined });
      const cleared = await stores.taskStore.getMission!(m.id);
      expect(cleared!.pauseReason).toBeUndefined();
      expect(cleared!.budgetUsd).toBeUndefined();
      expect((await stores.taskStore.getAllMissions!()).find((x) => x.id === m.id)!.budgetUsd).toBeUndefined();
    });

    it("deleteMission removes", async () => {
      const m = await stores.taskStore.saveMission!({ name: "m-del", data: "{}", status: "draft" });
      const ok = await stores.taskStore.deleteMission!(m.id);
      expect(ok).toBe(true);
      const fetched = await stores.taskStore.getMission!(m.id);
      expect(fetched).toBeUndefined();
    });

    it("nextMissionName increments", async () => {
      expect(await stores.taskStore.nextMissionName!()).toBe("mission-1");
      await stores.taskStore.saveMission!({ name: "mission-1", data: "{}", status: "draft" });
      expect(await stores.taskStore.nextMissionName!()).toBe("mission-2");
      await stores.taskStore.saveMission!({ name: "mission-5", data: "{}", status: "draft" });
      expect(await stores.taskStore.nextMissionName!()).toBe("mission-6");
    });

    // ── State ────────────────────────────────────────────────────────────

    it("setState + getState round-trip", async () => {
      await stores.taskStore.setState({
        project: "test-project",
        teams: [{ name: "alpha", agents: [{ name: "claude" }] }],
        startedAt: "2025-01-01T00:00:00Z",
      });

      const state = await stores.taskStore.getState();
      expect(state.project).toBe("test-project");
      expect(state.teams).toHaveLength(1);
      expect(state.teams[0].name).toBe("alpha");
      expect(state.startedAt).toBe("2025-01-01T00:00:00Z");
    });

    it("setState with processes", async () => {
      await stores.taskStore.setState({
        project: "p",
        processes: [{
          agentName: "claude",
          pid: 1234,
          taskId: "t1",
          startedAt: "2025-01-01T00:00:00Z",
          alive: true,
          activity: { filesCreated: [], filesEdited: [], toolCalls: 5, totalTokens: 100, lastUpdate: "now" },
        }],
      });

      const state = await stores.taskStore.getState();
      expect(state.processes).toHaveLength(1);
      expect(state.processes[0].pid).toBe(1234);
      expect(state.processes[0].alive).toBe(true);
      expect(state.processes[0].activity.toolCalls).toBe(5);
    });

    describe("getTasksPage", () => {
      type PagedStore = { getTasksPage(opts: Record<string, unknown>): Promise<{ tasks: Array<{ id: string; updatedAt: string }>; nextCursor: string | null; hasMore: boolean }> };
      const page = (opts: Record<string, unknown>) => (stores.taskStore as unknown as PagedStore).getTasksPage(opts);
      const ids = async (opts: Record<string, unknown>) => (await page(opts)).tasks.map((t) => t.id).sort();
      let a: string, b: string, c: string;

      beforeEach(async () => {
        const add = async (title: string, description: string, group: string, assignTo: string, done = false) => {
          const task = await stores.taskStore.addTask({ title, description, assignTo, group, dependsOn: [], expectations: [], metrics: [], maxRetries: 1 });
          if (done) await stores.taskStore.unsafeSetStatus(task.id, "done", "test");
          await new Promise((resolve) => setTimeout(resolve, 3)); // distinct updated_at
          return task.id;
        };
        a = await add("Deploy landing page", "Ship the marketing site", "g1", "dev", true);
        b = await add("Write blog post", "About the landing redesign", "g2", "writer");
        c = await add("Fix login bug", "Users cannot sign in", "g1", "dev");
      });

      it("pages by updated_at, newest first, with a cursor", async () => {
        const first = await page({ limit: 2 });
        expect(first.tasks.map((t) => t.id)).toEqual([c, b]);
        expect(first.hasMore).toBe(true);
        expect(first.nextCursor).toBe(first.tasks[1].updatedAt);
        const second = await page({ limit: 2, cursor: first.nextCursor });
        expect(second.tasks.map((t) => t.id)).toEqual([a]);
        expect(second).toMatchObject({ hasMore: false, nextCursor: null });
      });

      it("filters by status, group and assignee", async () => {
        expect((await page({ status: "pending" })).tasks.map((t) => t.id)).toEqual([c, b]);
        expect((await page({ group: "g1" })).tasks.map((t) => t.id)).toEqual([c, a]);
        expect((await page({ assignTo: "dev", status: "pending" })).tasks.map((t) => t.id)).toEqual([c]);
      });

      it("searches title and description, the last word as a prefix", async () => {
        expect(await ids({ q: "land" })).toEqual([a, b].sort());
        expect(await ids({ q: "landing pa" })).toEqual([a]);
        expect(await ids({ q: "LOGIN!!" })).toEqual([c]);
        expect(await ids({ q: "sign" })).toEqual([c]);
        expect(await ids({ q: "landing", status: "pending" })).toEqual([b]);
        expect(await ids({ q: "landing", group: "g1", assignTo: "dev" })).toEqual([a]);
        expect(await ids({ q: "nothing-matches" })).toEqual([]);
        expect(await ids({ q: "%%" })).toEqual([]);
      });

      it("falls back to a substring match when PostgreSQL has no search column", async () => {
        if (dialect !== "postgres") return;
        await pg!.unsafe(`ALTER TABLE "tasks" DROP COLUMN "search"`);
        try {
          expect(await ids({ q: "landing pa" })).toEqual([a]);
          expect(await ids({ q: "LOGIN" })).toEqual([c]);
          expect(await ids({ q: "100%" })).toEqual([]);
        } finally {
          await pg!.unsafe(`ALTER TABLE "tasks" ADD COLUMN "search" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('simple', coalesce("title", '')), 'A') || setweight(to_tsvector('simple', coalesce("description", '')), 'B')) STORED`);
          await pg!.unsafe(`CREATE INDEX IF NOT EXISTS "idx_pg_tasks_search" ON "tasks" USING gin ("search")`);
        }
      });

      it("reports hasMore for search results", async () => {
        const result = await page({ q: "landing", limit: 1 });
        expect(result.tasks).toHaveLength(1);
        expect(result.hasMore).toBe(true);
      });

      it("pages search results by offset without repeating any", async () => {
        const first = await page({ q: "landing", limit: 1 });
        const second = await page({ q: "landing", limit: 1, offset: 1 });
        expect(second.hasMore).toBe(false);
        expect([first.tasks[0].id, second.tasks[0].id].sort()).toEqual([a, b].sort());
      });

      it("filters by several statuses, groups and agents, not reached and time", async () => {
        expect(await ids({ status: ["pending", "done"] })).toEqual([a, b, c].sort());
        expect(await ids({ status: "pending,done", group: ["g2"] })).toEqual([b]);
        expect(await ids({ assignTo: ["writer", "dev"], group: "g1,g2", status: "pending" })).toEqual([b, c].sort());
        // a: done, but left out by a decision node
        await stores.taskStore.updateTask(a, { result: { exitCode: 0, stdout: "", stderr: "", duration: 0, skipped: { reason: "decision", node: "route", branch: "x" } } as any });
        expect(await ids({ notReached: true })).toEqual([a]);
        expect(await ids({ status: "done", notReached: false })).toEqual([]);
        expect(await ids({ q: "landing", notReached: false })).toEqual([b]);
        expect(await ids({ updatedSince: "2999-01-01T00:00:00.000Z" })).toEqual([]);
        expect(await ids({ createdSince: "2000-01-01T00:00:00.000Z", status: "pending" })).toEqual([b, c].sort());
      });

      describe("getTaskFacets", () => {
        type FacetStore = { getTaskFacets(opts: Record<string, unknown>): Promise<{ total: number; byStatus: Record<string, number>; notReached: number; byGroup: Record<string, number>; byAssignTo: Record<string, number>; buckets: Array<{ status: string; group: string | null; assignTo: string; notReached: boolean; count: number }> }> };
        const facets = (opts: Record<string, unknown>) => (stores.taskStore as unknown as FacetStore).getTaskFacets(opts);

        it("counts every matching task in SQL, the status filter left out of the facets", async () => {
          const all = await facets({});
          expect(all).toMatchObject({ total: 3, byStatus: { done: 1, pending: 2 }, notReached: 0, byGroup: { g1: 2, g2: 1 }, byAssignTo: { dev: 2, writer: 1 } });
          expect(all.buckets.reduce((n, x) => n + x.count, 0)).toBe(3);

          // total applies the status filter; the facets do not (a tab bar shows every tab's count)
          const pending = await facets({ status: "pending" });
          expect(pending.total).toBe(2);
          expect(pending.byStatus).toEqual({ done: 1, pending: 2 });

          const g1 = await facets({ group: ["g1"], status: ["done"] });
          expect(g1).toMatchObject({ total: 1, byStatus: { done: 1, pending: 1 }, byGroup: { g1: 2 }, byAssignTo: { dev: 2 } });
          expect(await facets({ assignTo: "writer,dev", group: "g2" })).toMatchObject({ total: 1, byAssignTo: { writer: 1 } });
          expect((await facets({ updatedSince: "2999-01-01T00:00:00.000Z" })).total).toBe(0);
        });

        it("counts search results and tasks a decision left out (marker and legacy text)", async () => {
          expect(await facets({ q: "landing" })).toMatchObject({ total: 2, byStatus: { done: 1, pending: 1 } });
          expect((await facets({ q: "LOGIN!!" })).total).toBe(1);
          expect((await facets({ q: "nothing-matches" })).total).toBe(0);

          await stores.taskStore.updateTask(a, { result: { exitCode: 0, stdout: "", stderr: "", duration: 0, skipped: { reason: "decision", node: "route", branch: "x" } } as any });
          const legacy = await stores.taskStore.addTask({ title: "Legacy skipped", description: "", assignTo: "dev", group: "g1", dependsOn: [], expectations: [], metrics: [], maxRetries: 1 });
          await stores.taskStore.unsafeSetStatus(legacy.id, "done", "test");
          await stores.taskStore.updateTask(legacy.id, { result: { exitCode: 0, stdout: 'Skipped: the decision "route" took the branch "x" (no answer)', stderr: "", duration: 0 } as any });

          const f = await facets({});
          expect(f).toMatchObject({ total: 4, notReached: 2, byStatus: { done: 2, pending: 2 } });
          expect(f.buckets.filter((x) => x.notReached).reduce((n, x) => n + x.count, 0)).toBe(2);
          expect((await facets({ notReached: true })).total).toBe(2);
          expect((await facets({ status: "done", notReached: false })).total).toBe(0);
          expect((await facets({ q: "landing", notReached: false })).total).toBe(1);
        });
      });
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // RunStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzleRunStore", () => {
    const now = new Date().toISOString();

    const makeRun = (id: string, taskId: string, status = "running" as const) => ({
      id,
      taskId,
      pid: 0,
      agentName: "claude",
      sessionId: undefined,
      status,
      startedAt: now,
      updatedAt: now,
      activity: { filesCreated: [] as string[], filesEdited: [] as string[], toolCalls: 0, totalTokens: 0, lastUpdate: "" },
      result: undefined,
      outcomes: undefined,
      configPath: "/tmp/config.json",
    });

    it("upsertRun + getRun round-trip", async () => {
      const run = makeRun("r1", "t1");
      await stores.runStore.upsertRun(run as any);

      const fetched = await stores.runStore.getRun("r1");
      expect(fetched).toBeDefined();
      expect(fetched!.taskId).toBe("t1");
      expect(fetched!.status).toBe("running");
    });

    it("upsertRun updates on conflict", async () => {
      await stores.runStore.upsertRun(makeRun("r1", "t1") as any);
      await stores.runStore.upsertRun({ ...makeRun("r1", "t1"), status: "completed" as any } as any);

      const fetched = await stores.runStore.getRun("r1");
      expect(fetched!.status).toBe("completed");
    });

    it("getRunByTaskId returns latest", async () => {
      await stores.runStore.upsertRun({ ...makeRun("r1", "t1"), startedAt: "2025-01-01T00:00:00Z" } as any);
      await stores.runStore.upsertRun({ ...makeRun("r2", "t1"), startedAt: "2025-01-02T00:00:00Z" } as any);

      const latest = await stores.runStore.getRunByTaskId("t1");
      expect(latest).toBeDefined();
      expect(latest!.id).toBe("r2");
    });

    it("getActiveRuns returns only running", async () => {
      await stores.runStore.upsertRun(makeRun("r1", "t1") as any);
      await stores.runStore.upsertRun({ ...makeRun("r2", "t2"), status: "completed" as any } as any);

      const active = await stores.runStore.getActiveRuns();
      expect(active).toHaveLength(1);
      expect(active[0].id).toBe("r1");
    });

    it("getTerminalRuns returns completed/failed/killed", async () => {
      await stores.runStore.upsertRun(makeRun("r1", "t1") as any);
      await stores.runStore.upsertRun({ ...makeRun("r2", "t2"), status: "completed" as any } as any);
      await stores.runStore.upsertRun({ ...makeRun("r3", "t3"), status: "failed" as any } as any);

      const terminal = await stores.runStore.getTerminalRuns();
      expect(terminal).toHaveLength(2);
    });

    it("completeRun guards against overwriting terminal status", async () => {
      await stores.runStore.upsertRun({ ...makeRun("r1", "t1"), status: "completed" as any } as any);

      // Try to overwrite with failed — should be silently ignored
      await stores.runStore.completeRun("r1", "failed", { exitCode: 1, stdout: "", stderr: "nope", duration: 100 });
      const fetched = await stores.runStore.getRun("r1");
      expect(fetched!.status).toBe("completed"); // unchanged
    });

    it("updateActivity updates activity and sessionId", async () => {
      await stores.runStore.upsertRun(makeRun("r1", "t1") as any);
      await stores.runStore.updateActivity("r1", {
        filesCreated: ["a.ts"], filesEdited: [], toolCalls: 10, totalTokens: 500, lastUpdate: "now", sessionId: "s1",
      });

      const fetched = await stores.runStore.getRun("r1");
      expect(fetched!.activity.toolCalls).toBe(10);
      expect(fetched!.sessionId).toBe("s1");
    });

    it("deleteRun removes the record", async () => {
      await stores.runStore.upsertRun(makeRun("r1", "t1") as any);
      await stores.runStore.deleteRun("r1");
      expect(await stores.runStore.getRun("r1")).toBeUndefined();
    });
  });

  describe("DrizzleTaskControlStore", () => {
    it("claims queued directions once and binds continuations to the new run", async () => {
      const direction = await stores.taskControlStore.enqueueDirection({
        taskId: "task-control-1",
        mode: "continue",
        message: "Continue with the human correction",
      });

      const claimed = await stores.taskControlStore.claimDirections("task-control-1", "run-control-1");

      expect(claimed).toEqual([
        expect.objectContaining({
          id: direction.id,
          runId: "run-control-1",
          status: "delivered",
        }),
      ]);
      await expect(stores.taskControlStore.claimDirections("task-control-1", "run-control-1")).resolves.toEqual([]);
    });

    it("persists the latest consistent checkpoint", async () => {
      await stores.taskControlStore.saveCheckpoint({
        taskId: "task-control-2",
        runId: "run-control-2",
        messages: [{ role: "assistant", content: [{ type: "text", text: "checkpoint" }] }],
        savedAt: "2026-07-15T10:00:00.000Z",
        turnCount: 3,
      });

      await expect(stores.taskControlStore.getCheckpoint("task-control-2")).resolves.toMatchObject({
        runId: "run-control-2",
        turnCount: 3,
      });
    });

    it("requeues interrupted continuations for a replacement run", async () => {
      const direction = await stores.taskControlStore.enqueueDirection({
        taskId: "task-control-requeue",
        mode: "continue",
        message: "Preserve me",
      });
      await stores.taskControlStore.claimDirections("task-control-requeue", "dead-run");

      await stores.taskControlStore.requeueDirection(direction.id);

      await expect(stores.taskControlStore.claimDirections("task-control-requeue", "new-run")).resolves.toEqual([
        expect.objectContaining({ id: direction.id, runId: "new-run", status: "delivered" }),
      ]);
    });

    it("persists and atomically claims background waits", async () => {
      const wait = await stores.taskControlStore.createBackgroundWait({
        taskId: "task-background",
        sessionId: "session-background",
      });

      await expect(stores.taskControlStore.markBackgroundWaitReady(wait.id, "done")).resolves.toBe(true);
      await expect(stores.taskControlStore.claimBackgroundWait(wait.id)).resolves.toMatchObject({
        state: "running",
        attempts: 1,
        lastTaskStatus: "done",
      });
      await expect(stores.taskControlStore.claimBackgroundWait(wait.id)).resolves.toBeUndefined();
    });

    it("lists background waits filtered by state and session, newest first", async () => {
      const controls = stores.taskControlStore;
      const waiting = await controls.createBackgroundWait({ taskId: "t1", sessionId: "s1" });
      await new Promise((resolve) => setTimeout(resolve, 2));
      const ready = await controls.createBackgroundWait({ taskId: "t2", sessionId: "s1" });
      await controls.markBackgroundWaitReady(ready.id, "done");
      await new Promise((resolve) => setTimeout(resolve, 2));
      const done = await controls.createBackgroundWait({ taskId: "t3", sessionId: "s2" });
      await controls.cancelBackgroundWait(done.id);
      await new Promise((resolve) => setTimeout(resolve, 2));
      const otherSession = await controls.createBackgroundWait({ taskId: "t4", sessionId: "s2" });

      const ids = (waits: Array<{ id: string }>) => waits.map((w) => w.id);
      expect(ids(await controls.listBackgroundWaits())).toEqual([otherSession.id, done.id, ready.id, waiting.id]);
      expect(ids(await controls.listBackgroundWaits(undefined, ["waiting"]))).toEqual([otherSession.id, waiting.id]);
      expect(ids(await controls.listBackgroundWaits(undefined, ["ready", "waiting"]))).toEqual([otherSession.id, ready.id, waiting.id]);
      expect(ids(await controls.listBackgroundWaits("s1", ["waiting"]))).toEqual([waiting.id]);
      expect(ids(await controls.listBackgroundWaits("s2"))).toEqual([otherSession.id, done.id]);
      expect(await controls.listBackgroundWaits(undefined, ["running"])).toEqual([]);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // SessionStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzleSessionStore", () => {
    it("create + getSession", async () => {
      const id = await stores.sessionStore.create("My Session");
      const session = await stores.sessionStore.getSession(id);
      expect(session).toBeDefined();
      expect(session!.title).toBe("My Session");
      expect(session!.messageCount).toBe(0);
    });

    it("addMessage + getMessages", async () => {
      const sid = await stores.sessionStore.create();
      await stores.sessionStore.addMessage(sid, "user", "Hello");
      await stores.sessionStore.addMessage(sid, "assistant", "Hi there");

      const msgs = await stores.sessionStore.getMessages(sid);
      expect(msgs).toHaveLength(2);
      expect(msgs[0].role).toBe("user");
      expect(msgs[1].content).toBe("Hi there");
    });

    it("messages added in the same millisecond keep the order they were added in", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-05-09T01:25:45.278Z"));
        const sid = await stores.sessionStore.create();
        for (const [role, text] of [["user", "one"], ["assistant", "two"], ["user", "three"], ["assistant", "four"]] as const) {
          await stores.sessionStore.addMessage(sid, role, text);
        }
        const all = await stores.sessionStore.getMessages(sid);
        expect(all.map((m) => m.content)).toEqual(["one", "two", "three", "four"]);
        expect(new Set(all.map((m) => m.ts)).size).toBe(4);
      } finally {
        vi.useRealTimers();
      }
    });

    it("messages already stored with the same timestamp come back in one stable order, the question first", async () => {
      // rows saved before timestamps were made distinct can share a millisecond (seen in live data)
      const spy = vi.spyOn(stores.sessionStore as any, "nextMessageTs").mockResolvedValue("2026-05-09T01:25:45.278Z");
      try {
        const sid = await stores.sessionStore.create();
        // stored answer first, question second, all in the same millisecond
        await stores.sessionStore.addMessage(sid, "assistant", "a1");
        await stores.sessionStore.addMessage(sid, "user", "q1");
        await stores.sessionStore.addMessage(sid, "assistant", "a2");
        await stores.sessionStore.addMessage(sid, "assistant", "a3");
        const all = await stores.sessionStore.getMessages(sid);
        expect(all.map((m) => m.content).slice(0, 1)).toEqual(["q1"]);
        // same order on every read, in every reader
        for (let i = 0; i < 3; i += 1) expect(await stores.sessionStore.getMessages(sid)).toEqual(all);
        expect((await stores.sessionStore.getRecentMessages(sid, 2)).map((m) => m.id)).toEqual(all.slice(-2).map((m) => m.id));
        expect((await stores.sessionStore.getMessagesAfter!(sid, all[1]!.id))!.map((m) => m.id)).toEqual(all.slice(2).map((m) => m.id));
        // a branch keeps the order, ties included
        const fork = await stores.sessionStore.forkSession!(sid, all[3]!.id);
        expect((await stores.sessionStore.getMessages(fork!.session.id)).map((m) => m.content)).toEqual(all.map((m) => m.content));
      } finally {
        spy.mockRestore();
      }
    });

    it("getRecentMessages returns last N", async () => {
      const sid = await stores.sessionStore.create();
      await stores.sessionStore.addMessage(sid, "user", "1");
      await new Promise((r) => setTimeout(r, 5));
      await stores.sessionStore.addMessage(sid, "assistant", "2");
      await new Promise((r) => setTimeout(r, 5));
      await stores.sessionStore.addMessage(sid, "user", "3");

      const recent = await stores.sessionStore.getRecentMessages(sid, 2);
      expect(recent).toHaveLength(2);
      expect(recent[0].content).toBe("2");
      expect(recent[1].content).toBe("3");
    });

    it("listSessions includes messageCount", async () => {
      const s1 = await stores.sessionStore.create("S1");
      await stores.sessionStore.addMessage(s1, "user", "msg1");
      await stores.sessionStore.addMessage(s1, "assistant", "msg2");
      await stores.sessionStore.create("S2");

      const list = await stores.sessionStore.listSessions();
      expect(list).toHaveLength(2);
      const withMessages = list.find((s) => s.title === "S1");
      expect(withMessages!.messageCount).toBe(2);
    });

    it("renameSession updates title", async () => {
      const id = await stores.sessionStore.create("Old");
      const ok = await stores.sessionStore.renameSession(id, "New");
      expect(ok).toBe(true);

      const session = await stores.sessionStore.getSession(id);
      expect(session!.title).toBe("New");
    });

    it("deleteSession cascade-deletes messages", async () => {
      const id = await stores.sessionStore.create("Del");
      await stores.sessionStore.addMessage(id, "user", "msg");
      const ok = await stores.sessionStore.deleteSession(id);
      expect(ok).toBe(true);

      expect(await stores.sessionStore.getSession(id)).toBeUndefined();
      expect(await stores.sessionStore.getMessages(id)).toEqual([]);
    });

    it("prune keeps the N most recent sessions", async () => {
      await stores.sessionStore.create("Old");
      await stores.sessionStore.create("New");

      const pruned = await stores.sessionStore.prune(1);
      expect(pruned).toBe(1);

      const list = await stores.sessionStore.listSessions();
      expect(list).toHaveLength(1);
    });

    it("getLatestSession returns most recently updated", async () => {
      await stores.sessionStore.create("First");
      await new Promise((r) => setTimeout(r, 5));
      const id2 = await stores.sessionStore.create("Second");

      const latest = await stores.sessionStore.getLatestSession();
      expect(latest).toBeDefined();
      expect(latest!.id).toBe(id2);
    });

    it("scoped sessions (group conversations) are listed but never the latest chat", async () => {
      const web = await stores.sessionStore.create("web", "backend");
      await new Promise((r) => setTimeout(r, 5));
      const group = await stores.sessionStore.create("Team (telegram group)", "backend", { scope: "telegram:group:-1" });
      await new Promise((r) => setTimeout(r, 5));
      await stores.sessionStore.addMessage(group, "user", "Ada: hi");

      expect((await stores.sessionStore.getSession(group))?.scope).toBe("telegram:group:-1");
      expect((await stores.sessionStore.getSession(web))?.scope).toBeUndefined();
      expect((await stores.sessionStore.listSessions()).map((x) => x.id)).toEqual([group, web]);
      expect((await stores.sessionStore.getLatestSession("backend"))?.id).toBe(web);
      expect((await stores.sessionStore.getLatestSession())?.id).toBe(web);
      expect(await stores.sessionStore.getLatestSession(null)).toBeUndefined();
    });

    it("updateMessage changes content", async () => {
      const sid = await stores.sessionStore.create();
      const msg = await stores.sessionStore.addMessage(sid, "assistant", "draft");
      const ok = await stores.sessionStore.updateMessage(sid, msg.id, "final");
      expect(ok).toBe(true);

      const msgs = await stores.sessionStore.getMessages(sid);
      expect(msgs[0].content).toBe("final");
    });

    it("forkSession copies the conversation up to a message, in one piece", async () => {
      const parent = await stores.sessionStore.create("Plan", "backend", { scope: "telegram:group:-7" });
      const u1 = await stores.sessionStore.addMessage(parent, "user", "first");
      await new Promise((r) => setTimeout(r, 2));
      const a1 = await stores.sessionStore.addMessage(parent, "assistant", "answer", [{ id: "t1", name: "read", state: "completed", result: "ok" }], [{ type: "tool", toolId: "t1" }, { type: "text", content: "answer" }]);
      await new Promise((r) => setTimeout(r, 2));
      const u2 = await stores.sessionStore.addMessage(parent, "user", "second");
      await new Promise((r) => setTimeout(r, 2));
      await stores.sessionStore.addMessage(parent, "assistant", "later");

      const fork = await stores.sessionStore.forkSession!(parent, u2.id);
      expect(fork).toBeDefined();
      const { session, messageIds } = fork!;
      expect(session.id).not.toBe(parent);
      expect(session).toMatchObject({ title: "Plan", agent: "backend", scope: "telegram:group:-7", parentSessionId: parent, forkMessageId: u2.id, messageCount: 3 });
      expect(Object.keys(messageIds)).toEqual([u1.id, a1.id, u2.id]);

      const copied = await stores.sessionStore.getMessages(session.id);
      expect(copied.map((m) => m.content)).toEqual(["first", "answer", "second"]);
      expect(copied.map((m) => m.ts)).toEqual([u1.ts, a1.ts, u2.ts]);
      expect(copied.map((m) => m.id)).toEqual([messageIds[u1.id], messageIds[a1.id], messageIds[u2.id]]);
      expect(copied.some((m) => [u1.id, a1.id, u2.id].includes(m.id))).toBe(false);
      expect(copied[1].toolCalls?.[0]).toMatchObject({ id: "t1", result: "ok" });
      expect(copied[1].segments).toEqual([{ type: "tool", toolId: "t1" }, { type: "text", content: "answer" }]);
      // The parent is untouched; the branch is listed with its origin.
      expect(await stores.sessionStore.getMessages(parent)).toHaveLength(4);
      expect((await stores.sessionStore.listSessions()).find((x) => x.id === session.id)?.parentSessionId).toBe(parent);
      // Branches of a scoped conversation stay scoped (never "the latest" chat).
      expect((await stores.sessionStore.getLatestSession("backend"))).toBeUndefined();

      expect(await stores.sessionStore.forkSession!(parent, "missing")).toBeUndefined();
      expect(await stores.sessionStore.forkSession!("missing", u2.id)).toBeUndefined();
    });

    describe("searchMessages (full-text index)", () => {
      it("finds word prefixes in every session, all words required, newest first", async () => {
        const store = stores.sessionStore;
        const a = await store.create("Launch plan", "growth");
        const b = await store.create("Ops");
        // one second apart: the order by time is certain
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          let t = Date.parse("2026-11-20T10:00:00Z");
          for (const [sid, role, text] of [
            [a, "user", "Prepara le missioni per il lancio di dicembre"],
            [a, "assistant", "Ho preparato tre missioni: email, social e blog."],
            [b, "user", "La missione di ieri è fallita al deploy"],
            [b, "assistant", "Nothing related here"],
          ] as const) {
            vi.setSystemTime(new Date((t += 1000)));
            await store.addMessage(sid, role, text);
          }
        } finally {
          vi.useRealTimers();
        }

        // "mission" (a stem) finds missione and missioni, in both sessions
        const all = await store.searchMessages!({ terms: ["mission"] });
        expect(all.map((h) => h.content)).toEqual([
          "La missione di ieri è fallita al deploy",
          "Ho preparato tre missioni: email, social e blog.",
          "Prepara le missioni per il lancio di dicembre",
        ]);
        expect(all[0]).toMatchObject({ sessionId: b, role: "user" });
        // every word must be there
        expect((await store.searchMessages!({ terms: ["mission", "lanc"] })).map((h) => h.sessionId)).toEqual([a]);
        expect(await store.searchMessages!({ terms: ["missing"] })).toEqual([]);
        expect((await store.searchMessages!({ terms: ["mission"], limit: 1 }))).toHaveLength(1);
      });

      it("ignores operators in terms and follows updates and deletes", async () => {
        const store = stores.sessionStore;
        const s = await store.create();
        const m = await store.addMessage(s, "assistant", "first draft");
        expect(await store.searchMessages!({ terms: ['dr"af* OR (x'] })).toEqual([]);
        expect(await store.searchMessages!({ terms: ["draft"] })).toHaveLength(1);
        await store.updateMessage(s, m.id, "final version");
        expect(await store.searchMessages!({ terms: ["draft"] })).toEqual([]);
        expect((await store.searchMessages!({ terms: ["final"] }))[0]?.messageId).toBe(m.id);
        await store.deleteSession(s);
        expect(await store.searchMessages!({ terms: ["final"] })).toEqual([]);
        expect(await store.searchMessages!({ terms: [] })).toEqual([]);
      });

      it("matches a stem typed without accents against accented words", async () => {
        const store = stores.sessionStore;
        const s = await store.create();
        await store.addMessage(s, "user", "Perché la città è chiusa?");
        // the search folds "perche" / "citta" to the stems "perch" / "citt"
        expect(await store.searchMessages!({ terms: ["perch", "citt"] })).toHaveLength(1);
      });
    });
  });

  describe("DrizzleChatQueueStore", () => {
    it("keeps a per-session ordered queue with edit, reorder, shift and auto-send", async () => {
      const sid = await stores.sessionStore.create("q");
      const other = await stores.sessionStore.create("other");
      const q = stores.chatQueueStore;
      expect(await q.get(sid)).toEqual({ items: [], autoSend: true });

      const a = await q.add(sid, "a");
      const b = await q.add(sid, "b");
      const c = await q.add(sid, "c");
      const z = await q.add(sid, "z", { front: true });
      await q.add(other, "elsewhere");
      expect((await q.get(sid)).items.map((i) => i.content)).toEqual(["z", "a", "b", "c"]);

      expect((await q.update(sid, b.id, "B"))?.content).toBe("B");
      expect(await q.update(other, b.id, "nope")).toBeUndefined();
      expect((await q.reorder(sid, [c.id, a.id])).map((i) => i.content)).toEqual(["c", "a", "z", "B"]);
      expect((await q.get(sid)).items.map((i) => i.content)).toEqual(["c", "a", "z", "B"]);

      expect((await q.remove(sid, z.id))?.content).toBe("z");
      expect(await q.remove(sid, z.id)).toBeUndefined();
      expect((await q.shift(sid))?.content).toBe("c");
      expect((await q.get(sid)).items.map((i) => i.content)).toEqual(["a", "B"]);

      await q.setAutoSend(sid, false);
      await q.setAutoSend(sid, false);
      expect((await q.get(sid)).autoSend).toBe(false);
      await q.setAutoSend(sid, true);
      expect((await q.get(sid)).autoSend).toBe(true);

      expect((await q.sessionsWithItems!()).sort()).toEqual([sid, other].sort());
      expect(await q.clear(sid)).toBe(2);
      expect(await q.sessionsWithItems!()).toEqual([other]);
      expect(await q.shift(sid)).toBeUndefined();
      expect((await q.get(other)).items).toHaveLength(1);
    });

    it("keeps marked (send-next) items and an auto-send hold", async () => {
      const sid = await stores.sessionStore.create("q");
      const q = stores.chatQueueStore;
      await q.add(sid, "plain");
      const marked = await q.add(sid, "carried", { front: true, steerId: "steer-1" });
      expect(marked.steerId).toBe("steer-1");
      expect((await q.get(sid)).items.map((i) => [i.content, i.steerId])).toEqual([["carried", "steer-1"], ["plain", undefined]]);
      await q.setHold!(sid, "error");
      expect(await q.get(sid)).toMatchObject({ autoSend: true, hold: "error" });
      await q.setHold!(sid, null);
      expect((await q.get(sid)).hold).toBeUndefined();
      await q.setHold!(sid, "aborted");
      await q.setAutoSend(sid, true); // resuming clears the hold
      expect((await q.get(sid)).hold).toBeUndefined();
      expect((await q.remove(sid, marked.id))?.steerId).toBe("steer-1");
    });

    it("drops the queue with its session", async () => {
      const sid = await stores.sessionStore.create("q");
      await stores.chatQueueStore.add(sid, "a");
      await stores.chatQueueStore.setAutoSend(sid, false);
      await stores.sessionStore.deleteSession(sid);
      expect(await stores.chatQueueStore.get(sid)).toEqual({ items: [], autoSend: true });
    });
  });

  describe("DrizzleRoomStore", () => {
    const person = (text: string, externalId?: string) => ({
      authorKind: "person" as const, authorId: "telegram:7", authorName: "Ada", text, ...(externalId ? { externalId } : {}),
    });

    it("creates a room once and keeps it as it is", async () => {
      const a = await stores.roomStore.ensureRoom({ id: "telegram:group:-1", kind: "telegram", title: "Team" });
      const b = await stores.roomStore.ensureRoom({ id: "telegram:group:-1", kind: "telegram", title: "Other" });
      expect(b).toEqual(a);
      expect(a).toMatchObject({ agents: [], settings: {} });
      const updated = await stores.roomStore.updateRoom(a.id, { agents: ["growth"], settings: { replyMode: "intent", replyOrder: "parallel" } });
      expect(updated).toMatchObject({ agents: ["growth"], settings: { replyMode: "intent", replyOrder: "parallel" } });
      expect((await stores.roomStore.listRooms("telegram")).map((r) => r.id)).toEqual([a.id]);
      expect(await stores.roomStore.listRooms("web")).toEqual([]);
    });

    it("stores a channel message once, whichever bot got it", async () => {
      await stores.roomStore.ensureRoom({ id: "r", kind: "telegram", title: "Team" });
      const first = await stores.roomStore.addMessage("r", person("hi all", "42"));
      const again = await stores.roomStore.addMessage("r", person("hi all", "42"));
      expect(again.id).toBe(first.id);
      expect(await stores.roomStore.getRecentMessages("r", 10)).toHaveLength(1);
      // the copy of the bot it was addressed to says so
      const addressed = await stores.roomStore.addMessage("r", { ...person("hi all", "42"), addressedTo: ["growth"] });
      expect(addressed).toMatchObject({ id: first.id, addressedTo: ["growth"] });
      expect((await stores.roomStore.getRecentMessages("r", 10))[0]).toMatchObject({ addressedTo: ["growth"] });
    });

    it("keeps the order, and reads what came after a message", async () => {
      await stores.roomStore.ensureRoom({ id: "r", kind: "web", title: "Team" });
      const q = await stores.roomStore.addMessage("r", { ...person("budget?"), addressedTo: ["growth"] });
      const a = await stores.roomStore.addMessage("r", { authorKind: "agent", authorId: "growth", authorName: "Giulia", text: "420 € left", replyToId: q.id });
      const b = await stores.roomStore.addMessage("r", person("thanks"));
      const recent = await stores.roomStore.getRecentMessages("r", 2);
      expect(recent.map((m) => m.text)).toEqual(["420 € left", "thanks"]);
      expect(recent[0]).toMatchObject({ authorKind: "agent", replyToId: q.id });
      expect((await stores.roomStore.getRecentMessages("r", 10))[0]).toMatchObject({ addressedTo: ["growth"] });
      expect((await stores.roomStore.getMessagesAfter("r", a.id, 10)).map((m) => m.id)).toEqual([b.id]);
      expect(await stores.roomStore.getMessagesAfter("r", "missing", 10)).toHaveLength(3);
    });

    it("deletes a room with its messages", async () => {
      await stores.roomStore.ensureRoom({ id: "r", kind: "web", title: "Team" });
      await stores.roomStore.addMessage("r", person("hello"));
      expect(await stores.roomStore.deleteRoom("r")).toBe(true);
      expect(await stores.roomStore.getRoom("r")).toBeUndefined();
      expect(await stores.roomStore.getRecentMessages("r", 10)).toEqual([]);
      expect(await stores.roomStore.deleteRoom("r")).toBe(false);
    });
  });

  describe("DrizzleAttachmentStore", () => {
    it("finds every row sharing a file path", async () => {
      const base = { filename: "a.png", mimeType: "image/png", size: 1, path: "workspace/attachments/s1/x.png", createdAt: new Date().toISOString() };
      await stores.attachmentStore.save({ ...base, id: "att1", sessionId: "s1", messageId: "m1" });
      await stores.attachmentStore.save({ ...base, id: "att2", sessionId: "s2", messageId: "m2" });
      await stores.attachmentStore.save({ ...base, id: "att3", sessionId: "s1", path: "workspace/attachments/s1/y.png" });
      expect((await stores.attachmentStore.getByPath!(base.path)).map((a) => a.id).sort()).toEqual(["att1", "att2"]);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // NotificationStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzleNotificationStore", () => {
    const makeNotification = (id: string, overrides: Partial<any> = {}) => ({
      id,
      timestamp: new Date().toISOString(),
      ruleId: "rule-1",
      ruleName: "Test Rule",
      channel: "slack-general",
      channelType: "slack",
      status: "sent",
      title: "Alert",
      body: "Something happened",
      severity: "info",
      sourceEvent: "task:done",
      attachmentCount: 0,
      ...overrides,
    });

    it("append + list", async () => {
      await stores.notificationStore.append(makeNotification("n1") as any);
      await stores.notificationStore.append(makeNotification("n2") as any);

      const all = await stores.notificationStore.list();
      expect(all).toHaveLength(2);
    });

    it("keeps who sent it (an agent's send_notification); none for rules", async () => {
      const origin = { kind: "agent", agent: "lead-notifier", taskId: "t1", missionId: "m1" };
      await stores.notificationStore.append(makeNotification("n1", { ruleId: "direct", origin }) as any);
      await stores.notificationStore.append(makeNotification("n2") as any);
      const all = await stores.notificationStore.list();
      expect(all.find((r) => r.id === "n1")?.origin).toEqual(origin);
      expect(all.find((r) => r.id === "n2")).not.toHaveProperty("origin");
    });

    it("listByChannel filters", async () => {
      await stores.notificationStore.append(makeNotification("n1", { channel: "slack" }) as any);
      await stores.notificationStore.append(makeNotification("n2", { channel: "email" }) as any);

      const slack = await stores.notificationStore.listByChannel("slack");
      expect(slack).toHaveLength(1);
      expect(slack[0].channel).toBe("slack");
    });

    it("listByStatus filters", async () => {
      await stores.notificationStore.append(makeNotification("n1", { status: "sent" }) as any);
      await stores.notificationStore.append(makeNotification("n2", { status: "failed" }) as any);

      const failed = await stores.notificationStore.listByStatus("failed");
      expect(failed).toHaveLength(1);
    });

    it("count with and without status filter", async () => {
      await stores.notificationStore.append(makeNotification("n1", { status: "sent" }) as any);
      await stores.notificationStore.append(makeNotification("n2", { status: "failed" }) as any);

      expect(await stores.notificationStore.count()).toBe(2);
      expect(await stores.notificationStore.count("sent")).toBe(1);
    });

    it("prune keeps most recent", async () => {
      await stores.notificationStore.append(makeNotification("n1", { timestamp: "2025-01-01T00:00:00Z" }) as any);
      await stores.notificationStore.append(makeNotification("n2", { timestamp: "2025-01-02T00:00:00Z" }) as any);
      await stores.notificationStore.append(makeNotification("n3", { timestamp: "2025-01-03T00:00:00Z" }) as any);

      const pruned = await stores.notificationStore.prune(1);
      expect(pruned).toBe(2);
      expect(await stores.notificationStore.count()).toBe(1);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // LogStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzleLogStore", () => {
    it("startSession + append + getSessionEntries", async () => {
      const sid = await stores.logStore.startSession();
      expect(sid).toBeDefined();

      await stores.logStore.append({ ts: "2025-01-01T00:00:00Z", event: "task:started", data: { taskId: "t1" } });
      await stores.logStore.append({ ts: "2025-01-01T00:01:00Z", event: "task:done", data: { taskId: "t1" } });

      const entries = await stores.logStore.getSessionEntries(sid);
      expect(entries).toHaveLength(2);
      expect(entries[0].event).toBe("task:started");
      expect(entries[1].event).toBe("task:done");
    });

    it("getSessionId returns current", async () => {
      expect(await stores.logStore.getSessionId()).toBeUndefined();
      const sid = await stores.logStore.startSession();
      expect(await stores.logStore.getSessionId()).toBe(sid);
    });

    it("listSessions returns sessions with entry count", async () => {
      await stores.logStore.startSession();
      await stores.logStore.append({ ts: "2025-01-01T00:00:00Z", event: "e1", data: null });
      await stores.logStore.append({ ts: "2025-01-01T00:01:00Z", event: "e2", data: null });

      const sessions = await stores.logStore.listSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0].entries).toBe(2);
    });

    it("auto-creates session on append if none started", async () => {
      await stores.logStore.append({ ts: "2025-01-01T00:00:00Z", event: "auto", data: null });
      const sid = await stores.logStore.getSessionId();
      expect(sid).toBeDefined();

      const entries = await stores.logStore.getSessionEntries(sid!);
      expect(entries).toHaveLength(1);
    });

    it("prune removes old sessions", async () => {
      await stores.logStore.startSession();
      await stores.logStore.append({ ts: "2025-01-01T00:00:00Z", event: "old", data: null });
      await stores.logStore.startSession();
      await stores.logStore.append({ ts: "2025-01-02T00:00:00Z", event: "new", data: null });

      const pruned = await stores.logStore.prune(1);
      expect(pruned).toBe(1);
      expect(await stores.logStore.listSessions()).toHaveLength(1);
    });

    it("pruneBefore removes older entries, then the old empty sessions but never the current one", async () => {
      const first = await stores.logStore.startSession();
      await stores.logStore.append({ ts: "2025-01-01T00:00:00Z", event: "old", data: null });
      const current = await stores.logStore.startSession();
      await stores.logStore.append({ ts: "2025-01-01T00:00:00Z", event: "old", data: null });
      await stores.logStore.append({ ts: "2025-03-01T00:00:00Z", event: "recent", data: { keep: true } });

      // Sessions started now are newer than this cutoff: only the entries go.
      expect(await stores.logStore.pruneBefore!("2025-02-01T00:00:00Z")).toEqual({ sessions: 0, entries: 2 });
      expect(await stores.logStore.getSessionEntries(first)).toEqual([]);
      expect((await stores.logStore.getSessionEntries(current)).map((e) => e.event)).toEqual(["recent"]);

      // A cutoff after everything: the first session is gone, the current one stays (empty).
      expect(await stores.logStore.pruneBefore!("2999-01-01T00:00:00Z")).toEqual({ sessions: 1, entries: 1 });
      expect((await stores.logStore.listSessions()).map((s) => s.sessionId)).toEqual([current]);
      await stores.logStore.append({ ts: "2999-01-02T00:00:00Z", event: "after", data: null });
      expect(await stores.logStore.getSessionEntries(current)).toHaveLength(1);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // ApprovalStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzleApprovalStore", () => {
    const makeApproval = (id: string, overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
      id,
      gateId: "gate-1",
      gateName: "Deploy Gate",
      taskId: "t1",
      status: "pending",
      payload: null,
      requestedAt: new Date().toISOString(),
      ...overrides,
    });

    it("upsert + get round-trip", async () => {
      const req = makeApproval("a1");
      await stores.approvalStore.upsert(req);

      const fetched = await stores.approvalStore.get("a1");
      expect(fetched).toBeDefined();
      expect(fetched!.gateName).toBe("Deploy Gate");
      expect(fetched!.status).toBe("pending");
    });

    it("upsert updates on conflict", async () => {
      await stores.approvalStore.upsert(makeApproval("a1"));
      await stores.approvalStore.upsert(makeApproval("a1", {
        status: "approved",
        resolvedBy: "admin",
        resolvedAt: new Date().toISOString(),
      }));

      const fetched = await stores.approvalStore.get("a1");
      expect(fetched!.status).toBe("approved");
      expect(fetched!.resolvedBy).toBe("admin");
    });

    it("list filters by status", async () => {
      await stores.approvalStore.upsert(makeApproval("a1", { status: "pending" }));
      await stores.approvalStore.upsert(makeApproval("a2", { status: "approved" }));

      const pending = await stores.approvalStore.list("pending");
      expect(pending).toHaveLength(1);
      expect(pending[0].id).toBe("a1");
    });

    it("listByTask filters by taskId", async () => {
      await stores.approvalStore.upsert(makeApproval("a1", { taskId: "t1" }));
      await stores.approvalStore.upsert(makeApproval("a2", { taskId: "t2" }));

      const t1 = await stores.approvalStore.listByTask("t1");
      expect(t1).toHaveLength(1);
      expect(t1[0].id).toBe("a1");
    });

    it("delete removes", async () => {
      await stores.approvalStore.upsert(makeApproval("a1"));
      const ok = await stores.approvalStore.delete("a1");
      expect(ok).toBe(true);
      expect(await stores.approvalStore.get("a1")).toBeUndefined();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // MemoryStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzleMemoryStore", () => {
    it("starts empty", async () => {
      expect(await stores.memoryStore.exists()).toBe(false);
      expect(await stores.memoryStore.get()).toBe("");
    });

    it("save + get round-trip", async () => {
      await stores.memoryStore.save("Hello world");
      expect(await stores.memoryStore.exists()).toBe(true);
      expect(await stores.memoryStore.get()).toBe("Hello world");
    });

    it("save overwrites", async () => {
      await stores.memoryStore.save("first");
      await stores.memoryStore.save("second");
      expect(await stores.memoryStore.get()).toBe("second");
    });

    it("append adds lines", async () => {
      await stores.memoryStore.append("line 1");
      await stores.memoryStore.append("line 2");
      expect(await stores.memoryStore.get()).toBe("line 1\nline 2");
    });

    it("update replaces text", async () => {
      await stores.memoryStore.save("foo bar baz");
      const result = await stores.memoryStore.update("bar", "qux");
      expect(result).toBe(true);
      expect(await stores.memoryStore.get()).toBe("foo qux baz");
    });

    it("update returns error string when text not found", async () => {
      await stores.memoryStore.save("hello");
      const result = await stores.memoryStore.update("missing", "new");
      expect(typeof result).toBe("string");
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // CheckpointStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzleCheckpointStore", () => {
    it("load returns empty state when nothing saved", async () => {
      const state = await stores.checkpointStore.load();
      expect(state).toEqual({ definitions: {}, active: {}, resumed: [] });
    });

    it("save + load round-trip", async () => {
      const state = {
        definitions: { "mission-1": [{ name: "review", afterTasks: ["Task A"], blocksTasks: ["Task B"] }] },
        active: { "mission-1:review": { checkpoint: { name: "review", afterTasks: ["Task A"], blocksTasks: ["Task B"] }, reachedAt: "2025-01-01T00:00:00Z" } },
        resumed: [],
      };
      await stores.checkpointStore.save(state);

      const loaded = await stores.checkpointStore.load();
      expect(loaded.definitions["mission-1"]).toHaveLength(1);
      expect(loaded.active["mission-1:review"]).toBeDefined();
    });

    it("removeGroup clears group-specific data", async () => {
      const cp1 = { name: "cp1", afterTasks: ["A"], blocksTasks: ["B"] };
      const cp2 = { name: "cp2", afterTasks: ["C"], blocksTasks: ["D"] };
      const state = {
        definitions: { "g1": [cp1], "g2": [cp2] },
        active: {
          "g1:cp1": { checkpoint: cp1, reachedAt: "now" },
          "g2:cp2": { checkpoint: cp2, reachedAt: "now" },
        },
        resumed: ["g1:cp1", "g2:cp2"],
      };
      await stores.checkpointStore.save(state);

      const next = await stores.checkpointStore.removeGroup(state, "g1");
      expect(next.definitions["g1"]).toBeUndefined();
      expect(next.definitions["g2"]).toBeDefined();
      expect(next.active["g1:cp1"]).toBeUndefined();
      expect(next.active["g2:cp2"]).toBeDefined();
      expect(next.resumed).toEqual(["g2:cp2"]);

      // Verify persisted
      const reloaded = await stores.checkpointStore.load();
      expect(reloaded.definitions["g1"]).toBeUndefined();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // DelayStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzleDelayStore", () => {
    it("load returns empty state when nothing saved", async () => {
      const state = await stores.delayStore.load();
      expect(state).toEqual({ definitions: {}, active: {}, expired: [] });
    });

    it("save + load round-trip", async () => {
      const delay = { name: "cooldown", duration: "PT5M", afterTasks: ["Task A"], blocksTasks: ["Task B"] };
      const state = {
        definitions: { "mission-1": [delay] },
        active: { "mission-1:cooldown": { delay, startedAt: "2025-01-01T00:00:00Z", expiresAt: "2025-01-01T00:05:00Z" } },
        expired: [],
      };
      await stores.delayStore.save(state);

      const loaded = await stores.delayStore.load();
      expect(loaded.definitions["mission-1"]).toHaveLength(1);
      expect(loaded.active["mission-1:cooldown"]).toBeDefined();
    });

    it("removeGroup clears group-specific data", async () => {
      const d1 = { name: "d1", duration: "PT5M", afterTasks: ["A"], blocksTasks: ["B"] };
      const d2 = { name: "d2", duration: "PT10M", afterTasks: ["C"], blocksTasks: ["D"] };
      const state = {
        definitions: { "g1": [d1], "g2": [d2] },
        active: {
          "g1:d1": { delay: d1, startedAt: "now", expiresAt: "later" },
          "g2:d2": { delay: d2, startedAt: "now", expiresAt: "later" },
        },
        expired: ["g1:d1", "g2:d2"],
      };
      await stores.delayStore.save(state);

      const next = await stores.delayStore.removeGroup(state, "g1");
      expect(next.definitions["g1"]).toBeUndefined();
      expect(next.active["g1:d1"]).toBeUndefined();
      expect(next.expired).toEqual(["g2:d2"]);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // ConfigStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzleConfigStore", () => {
    it("exists returns false initially", async () => {
      expect(await stores.configStore.exists()).toBe(false);
    });

    it("save + get round-trip", async () => {
      const config = {
        settings: { storage: "postgres" as const, model: "claude-sonnet-4-20250514" },
      } as any;

      await stores.configStore.save(config);
      expect(await stores.configStore.exists()).toBe(true);

      const loaded = await stores.configStore.get();
      expect(loaded).toBeDefined();
      expect(loaded!.settings.storage).toBe("postgres");
    });

    it("save overwrites previous config", async () => {
      await stores.configStore.save({ settings: { workDir: "/old" } } as any);
      await stores.configStore.save({ settings: { workDir: "/new" } } as any);

      const loaded = await stores.configStore.get();
      expect(loaded!.settings.workDir).toBe("/new");
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // PeerStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzlePeerStore", () => {
    it("upsertPeer + getPeer round-trip", async () => {
      const peer = await stores.peerStore.upsertPeer({
        channel: "slack",
        externalId: "U123",
        displayName: "Alice",
        lastSeenAt: new Date().toISOString(),
      });

      expect(peer.id).toBeDefined();
      expect(peer.displayName).toBe("Alice");

      const fetched = await stores.peerStore.getPeer(peer.id);
      expect(fetched).toBeDefined();
      expect(fetched!.externalId).toBe("U123");
    });

    it("upsertPeer updates on conflict", async () => {
      const p1 = await stores.peerStore.upsertPeer({
        channel: "slack", externalId: "U1", displayName: "Old", lastSeenAt: "2025-01-01",
      });
      await stores.peerStore.upsertPeer({
        id: p1.id, channel: "slack", externalId: "U1", displayName: "New", lastSeenAt: "2025-01-02",
      });

      const fetched = await stores.peerStore.getPeer(p1.id);
      expect(fetched!.displayName).toBe("New");
      expect(fetched!.lastSeenAt).toBe("2025-01-02");
    });

    it("upsertPeer without an id keeps one row per person, under <channel>:<externalId>", async () => {
      await stores.peerStore.upsertPeer({ channel: "telegram", externalId: "42", displayName: "Ada", lastSeenAt: "2025-01-01" });
      const again = await stores.peerStore.upsertPeer({ channel: "telegram", externalId: "42", lastSeenAt: "2025-01-02" });

      expect(again.id).toBe("telegram:42");
      expect(again.displayName).toBe("Ada"); // a message without a name does not erase it
      expect(again.lastSeenAt).toBe("2025-01-02");
      expect(await stores.peerStore.listPeers("telegram")).toHaveLength(1);
    });

    it("the peer_ids migration merges the random-id copies into one row per person", async () => {
      const rows = [
        ["telegram:42", "telegram", "42", "Ada", "2025-01-05", "2025-01-05", null],
        ["rnd1", "telegram", "42", "Ada L.", "2025-01-01", "2025-03-01", null],
        ["rnd2", "telegram", "42", "Ada", "2025-01-02", "2025-02-01", null],
        ["rnd3", "telegram", "77", "Bob", "2025-01-03", "2025-01-03", null],
        ["rnd4", "telegram", "77", "Bob", "2025-01-04", "2025-01-09", null],
        ["linked", "telegram", "88", "Cy", "2025-01-04", "2025-01-04", null],
        ["telegram:99", "telegram", "99", "Di", "2025-01-04", "2025-01-04", "linked"],
      ];
      const insert = `INSERT INTO peers (id, channel, external_id, display_name, first_seen_at, last_seen_at, linked_to) VALUES ${rows.map((r) => `(${r.map((v) => v === null ? "NULL" : `'${v}'`).join(", ")})`).join(", ")}`;
      const { readFileSync } = await import("node:fs");
      const file = new URL(`../../migrations/${dialect === "sqlite" ? "sqlite/0003_peer_ids.sql" : "pg/0004_peer_ids.sql"}`, import.meta.url);
      const statements = readFileSync(file, "utf8").split("--> statement-breakpoint");
      if (dialect === "sqlite") {
        sqlite!.exec(insert);
        for (const statement of statements) sqlite!.exec(statement);
      } else {
        await pg!.unsafe(insert);
        for (const statement of statements) await pg!.unsafe(statement);
      }

      const peers = (await stores.peerStore.listPeers("telegram")).sort((a, b) => a.id.localeCompare(b.id));
      expect(peers.map((p) => [p.id, p.displayName, p.firstSeenAt, p.lastSeenAt, p.linkedTo ?? null])).toEqual([
        ["telegram:42", "Ada L.", "2025-01-01", "2025-03-01", null],
        ["telegram:77", "Bob", "2025-01-03", "2025-01-09", null],
        ["telegram:88", "Cy", "2025-01-04", "2025-01-04", null],
        ["telegram:99", "Di", "2025-01-04", "2025-01-04", "telegram:88"], // link follows the merge
      ]);
    });

    it("isAllowed follows the DM policy and the channel's allowFrom, like the file store", async () => {
      const store = stores.peerStore;
      await store.addToAllowlist("telegram:1");
      expect(await store.isAllowed("telegram:1")).toBe(true);
      expect(await store.isAllowed("telegram:2")).toBe(false);
      expect(await store.isAllowed("telegram:2", { dmPolicy: "pairing", allowFrom: ["2"] })).toBe(true);
      expect(await store.isAllowed("telegram:2", { dmPolicy: "allowlist", allowFrom: ["telegram:2"] })).toBe(true);
      expect(await store.isAllowed("telegram:3", { allowFrom: ["*"] })).toBe(true);
      expect(await store.isAllowed("telegram:3", { dmPolicy: "open" })).toBe(true);
      expect(await store.isAllowed("telegram:1", { dmPolicy: "disabled" })).toBe(false);
    });

    it("listPeers filters by channel", async () => {
      await stores.peerStore.upsertPeer({ channel: "slack", externalId: "U1", lastSeenAt: "now" });
      await stores.peerStore.upsertPeer({ channel: "discord", externalId: "D1", lastSeenAt: "now" });

      const slack = await stores.peerStore.listPeers("slack");
      expect(slack).toHaveLength(1);
      expect(slack[0].channel).toBe("slack");
    });

    // ── Allowlist ──────────────────────────────────────────────────────

    it("allowlist CRUD", async () => {
      const peer = await stores.peerStore.upsertPeer({ channel: "slack", externalId: "U1", lastSeenAt: "now" });

      expect(await stores.peerStore.isAllowed(peer.id)).toBe(false);

      await stores.peerStore.addToAllowlist(peer.id);
      expect(await stores.peerStore.isAllowed(peer.id)).toBe(true);
      expect(await stores.peerStore.getAllowlist()).toEqual([peer.id]);

      await stores.peerStore.removeFromAllowlist(peer.id);
      expect(await stores.peerStore.isAllowed(peer.id)).toBe(false);
    });

    it("isAllowed returns true for open dmPolicy", async () => {
      expect(await stores.peerStore.isAllowed("anyone", { dmPolicy: "open" })).toBe(true);
    });

    // ── Session mapping ───────────────────────────────────────────────

    it("session mapping CRUD", async () => {
      expect(await stores.peerStore.getSessionId("p1")).toBeUndefined();

      await stores.peerStore.setSessionId("p1", "s1");
      expect(await stores.peerStore.getSessionId("p1")).toBe("s1");

      await stores.peerStore.setSessionId("p1", "s2"); // overwrite
      expect(await stores.peerStore.getSessionId("p1")).toBe("s2");

      await stores.peerStore.clearSession("p1");
      expect(await stores.peerStore.getSessionId("p1")).toBeUndefined();
    });

    // ── Identity linking ─────────────────────────────────────────────

    it("linkPeers + resolveCanonicalId", async () => {
      const p1 = await stores.peerStore.upsertPeer({ channel: "slack", externalId: "U1", lastSeenAt: "now" });
      const p2 = await stores.peerStore.upsertPeer({ channel: "discord", externalId: "D1", lastSeenAt: "now" });

      await stores.peerStore.linkPeers(p2.id, p1.id);
      expect(await stores.peerStore.resolveCanonicalId(p2.id)).toBe(p1.id);
      expect(await stores.peerStore.resolveCanonicalId(p1.id)).toBe(p1.id); // no link = self
    });

    // ── Pairing ───────────────────────────────────────────────────────

    it("createPairingRequest + resolvePairing", async () => {
      const req = await stores.peerStore.createPairingRequest("slack", "U1", "Alice");
      expect(req.code).toHaveLength(6);
      expect(req.resolved).toBe(false);

      const resolved = await stores.peerStore.resolvePairing(req.code);
      expect(resolved).toBeDefined();
      expect(resolved!.resolved).toBe(true);

      // Peer should now be in allowlist
      expect(await stores.peerStore.isAllowed(req.peerId)).toBe(true);
    });

    it("resolvePairing returns undefined for invalid code", async () => {
      expect(await stores.peerStore.resolvePairing("INVALID")).toBeUndefined();
    });

    it("getPendingPairing returns non-expired request", async () => {
      const req = await stores.peerStore.createPairingRequest("slack", "U1");
      const pending = await stores.peerStore.getPendingPairing(req.peerId);
      expect(pending).toBeDefined();
      expect(pending!.code).toBe(req.code);
    });

    // ── Presence (in-memory) ──────────────────────────────────────────

    it("presence is in-memory", async () => {
      const peer = await stores.peerStore.upsertPeer({ channel: "slack", externalId: "U1", lastSeenAt: "now" });
      await stores.peerStore.updatePresence(peer.id, "chatting");

      const presence = await stores.peerStore.getPresence();
      expect(presence).toHaveLength(1);
      expect(presence[0].activity).toBe("chatting");
    });

    it("prunePresence removes old entries", async () => {
      const peer = await stores.peerStore.upsertPeer({ channel: "slack", externalId: "U1", lastSeenAt: "now" });
      await stores.peerStore.updatePresence(peer.id, "idle");

      // Prune with 1ms TTL — the entry was just created so wait a tick
      await new Promise((r) => setTimeout(r, 5));
      const pruned = await stores.peerStore.prunePresence(1);
      expect(pruned).toBe(1);
      expect(await stores.peerStore.getPresence()).toEqual([]);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // TeamStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzleTeamStore", () => {
    it("createTeam + getTeam round-trip", async () => {
      const team = await stores.teamStore.createTeam({ name: "alpha", agents: [] });
      expect(team.name).toBe("alpha");
      expect(team.agents).toEqual([]);

      const fetched = await stores.teamStore.getTeam("alpha");
      expect(fetched).toBeDefined();
      expect(fetched!.name).toBe("alpha");
    });

    it("getTeams returns all teams", async () => {
      await stores.teamStore.createTeam({ name: "alpha", agents: [] });
      await stores.teamStore.createTeam({ name: "beta", agents: [] });

      const teams = await stores.teamStore.getTeams();
      expect(teams).toHaveLength(2);
      const names = teams.map(t => t.name).sort();
      expect(names).toEqual(["alpha", "beta"]);
    });

    it("createTeam rejects duplicates", async () => {
      await stores.teamStore.createTeam({ name: "alpha", agents: [] });
      await expect(stores.teamStore.createTeam({ name: "alpha", agents: [] })).rejects.toThrow(/already exists/);
    });

    it("updateTeam merges description", async () => {
      await stores.teamStore.createTeam({ name: "alpha", agents: [], description: "old" });
      const updated = await stores.teamStore.updateTeam("alpha", { description: "new" });
      expect(updated.description).toBe("new");
    });

    it("renameTeam updates team and agent foreign keys", async () => {
      await stores.teamStore.createTeam({ name: "old-name", agents: [] });
      await stores.agentStore.createAgent({ name: "claude" } as any, "old-name");

      const renamed = await stores.teamStore.renameTeam("old-name", "new-name");
      expect(renamed.name).toBe("new-name");

      // Old name should not exist
      expect(await stores.teamStore.getTeam("old-name")).toBeUndefined();

      // Agent should be under the new team
      const agentTeam = await stores.agentStore.getAgentTeam("claude");
      expect(agentTeam).toBe("new-name");
    });

    it("deleteTeam cascade-deletes agents", async () => {
      await stores.teamStore.createTeam({ name: "alpha", agents: [] });
      await stores.agentStore.createAgent({ name: "claude" } as any, "alpha");

      const ok = await stores.teamStore.deleteTeam("alpha");
      expect(ok).toBe(true);

      expect(await stores.teamStore.getTeam("alpha")).toBeUndefined();
      expect(await stores.agentStore.getAgent("claude")).toBeUndefined();
    });

    it("deleteTeam returns false for non-existent", async () => {
      expect(await stores.teamStore.deleteTeam("ghost")).toBe(false);
    });

    it("seed skips existing teams", async () => {
      await stores.teamStore.createTeam({ name: "alpha", description: "original", agents: [] });
      await stores.teamStore.seed([
        { name: "alpha", description: "overwrite?", agents: [] },
        { name: "beta", agents: [] },
      ]);

      const alpha = await stores.teamStore.getTeam("alpha");
      expect(alpha!.description).toBe("original"); // not overwritten

      const beta = await stores.teamStore.getTeam("beta");
      expect(beta).toBeDefined();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // AgentStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzleAgentStore", () => {
    beforeEach(async () => {
      // Need a team to attach agents to
      await stores.teamStore.createTeam({ name: "alpha", agents: [] });
    });

    it("createAgent + getAgent round-trip", async () => {
      const agent = await stores.agentStore.createAgent({ name: "claude", role: "coder" } as any, "alpha");
      expect(agent.name).toBe("claude");
      expect(agent.role).toBe("coder");

      const fetched = await stores.agentStore.getAgent("claude");
      expect(fetched).toBeDefined();
      expect(fetched!.role).toBe("coder");
    });

    it("getAgents with and without team filter", async () => {
      await stores.teamStore.createTeam({ name: "beta", agents: [] });
      await stores.agentStore.createAgent({ name: "claude" } as any, "alpha");
      await stores.agentStore.createAgent({ name: "gpt" } as any, "beta");

      const all = await stores.agentStore.getAgents();
      expect(all).toHaveLength(2);

      const alphaOnly = await stores.agentStore.getAgents("alpha");
      expect(alphaOnly).toHaveLength(1);
      expect(alphaOnly[0].name).toBe("claude");
    });

    it("getAgentTeam returns team name", async () => {
      await stores.agentStore.createAgent({ name: "claude" } as any, "alpha");
      expect(await stores.agentStore.getAgentTeam("claude")).toBe("alpha");
      expect(await stores.agentStore.getAgentTeam("ghost")).toBeUndefined();
    });

    it("createAgent rejects duplicates", async () => {
      await stores.agentStore.createAgent({ name: "claude" } as any, "alpha");
      await expect(stores.agentStore.createAgent({ name: "claude" } as any, "alpha")).rejects.toThrow(/already exists/);
    });

    it("updateAgent merges fields", async () => {
      await stores.agentStore.createAgent({ name: "claude", role: "coder" } as any, "alpha");
      const updated = await stores.agentStore.updateAgent("claude", { role: "reviewer" });
      expect(updated.role).toBe("reviewer");
      expect(updated.name).toBe("claude");
    });

    it("moveAgent changes team", async () => {
      await stores.teamStore.createTeam({ name: "beta", agents: [] });
      await stores.agentStore.createAgent({ name: "claude" } as any, "alpha");

      await stores.agentStore.moveAgent("claude", "beta");
      expect(await stores.agentStore.getAgentTeam("claude")).toBe("beta");
    });

    it("deleteAgent removes the agent", async () => {
      await stores.agentStore.createAgent({ name: "claude" } as any, "alpha");
      expect(await stores.agentStore.deleteAgent("claude")).toBe(true);
      expect(await stores.agentStore.getAgent("claude")).toBeUndefined();
      expect(await stores.agentStore.deleteAgent("ghost")).toBe(false);
    });

    it("seed skips existing agents", async () => {
      await stores.agentStore.createAgent({ name: "claude", role: "coder" } as any, "alpha");
      await stores.agentStore.seed([
        { name: "claude", role: "overwrite?", teamName: "alpha" } as any,
        { name: "gpt", role: "planner", teamName: "alpha" } as any,
      ]);

      const claude = await stores.agentStore.getAgent("claude");
      expect(claude!.role).toBe("coder"); // not overwritten

      const gpt = await stores.agentStore.getAgent("gpt");
      expect(gpt).toBeDefined();
      expect(gpt!.role).toBe("planner");
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // VaultStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzleVaultStore", () => {
    it("set + get round-trip with encryption", async () => {
      const entry = { type: "api_key" as const, credentials: { key: "sk-secret-123" } };
      await stores.vaultStore.set("claude", "openai", entry);

      const fetched = await stores.vaultStore.get("claude", "openai");
      expect(fetched).toBeDefined();
      expect(fetched!.type).toBe("api_key");
      expect(fetched!.credentials.key).toBe("sk-secret-123");
    });

    it("getAllForAgent returns map by service", async () => {
      await stores.vaultStore.set("claude", "openai", { type: "api_key" as const, credentials: { key: "k1" } });
      await stores.vaultStore.set("claude", "smtp", { type: "smtp" as const, credentials: { host: "mail.test" } });

      const all = await stores.vaultStore.getAllForAgent("claude");
      expect(Object.keys(all).sort()).toEqual(["openai", "smtp"]);
      expect(all.openai.credentials.key).toBe("k1");
    });

    it("set upserts on conflict", async () => {
      await stores.vaultStore.set("claude", "openai", { type: "api_key" as const, credentials: { key: "old" } });
      await stores.vaultStore.set("claude", "openai", { type: "api_key" as const, credentials: { key: "new" } });

      const fetched = await stores.vaultStore.get("claude", "openai");
      expect(fetched!.credentials.key).toBe("new");
    });

    it("patch merges credentials", async () => {
      await stores.vaultStore.set("claude", "smtp", { type: "smtp" as const, credentials: { host: "mail.test", port: "587" } });
      const keys = await stores.vaultStore.patch("claude", "smtp", { credentials: { user: "alice" } });
      expect(keys.sort()).toEqual(["host", "port", "user"]);

      const fetched = await stores.vaultStore.get("claude", "smtp");
      expect(fetched!.credentials.user).toBe("alice");
      expect(fetched!.credentials.host).toBe("mail.test"); // preserved
    });

    it("keeps provenance metadata inside the encrypted JSON, out of the credential keys", async () => {
      const metadata = { createdBy: { kind: "agent" as const, agent: "claude", taskId: "t1" }, createdAt: "2026-11-27T10:00:00.000Z", generated: ["password"] };
      await stores.vaultStore.set("claude", "site", { type: "login" as const, credentials: { username: "ada", password: "Gen3rated!Passw0rd" }, metadata });
      const fetched = await stores.vaultStore.get("claude", "site");
      expect(fetched!.credentials).toEqual({ username: "ada", password: "Gen3rated!Passw0rd" });
      expect(fetched!.metadata).toEqual(metadata);
      const listed = (await stores.vaultStore.list("claude")).find((e: any) => e.service === "site") as any;
      expect(listed.keys).toEqual(["username", "password"]);
      expect(listed.createdBy).toEqual(metadata.createdBy);
      expect(listed.createdAt).toBe(metadata.createdAt);
      expect(listed.generated).toEqual(["password"]);
      // a patch keeps it; a key replaced by hand is no longer generated
      await stores.vaultStore.patch("claude", "site", { credentials: { password: "typed-by-a-person" } });
      const patched = await stores.vaultStore.get("claude", "site");
      expect(patched!.metadata).toEqual({ createdBy: metadata.createdBy, createdAt: metadata.createdAt });
      expect(patched!.credentials.password).toBe("typed-by-a-person");
    });

    it("remove deletes entry", async () => {
      await stores.vaultStore.set("claude", "openai", { type: "api_key" as const, credentials: { key: "k" } });
      const ok = await stores.vaultStore.remove("claude", "openai");
      expect(ok).toBe(true);
      expect(await stores.vaultStore.get("claude", "openai")).toBeUndefined();
    });

    it("list returns metadata without full credentials", async () => {
      await stores.vaultStore.set("claude", "openai", { type: "api_key" as const, label: "Main", credentials: { key: "sk", org: "o" } });
      const list = await stores.vaultStore.list("claude");
      expect(list).toHaveLength(1);
      expect(list[0].service).toBe("openai");
      expect(list[0].type).toBe("api_key");
      expect(list[0].label).toBe("Main");
      expect(list[0].keys.sort()).toEqual(["key", "org"]);
    });

    it("hasEntries returns correct boolean", async () => {
      expect(await stores.vaultStore.hasEntries("claude")).toBe(false);
      await stores.vaultStore.set("claude", "openai", { type: "api_key" as const, credentials: { key: "k" } });
      expect(await stores.vaultStore.hasEntries("claude")).toBe(true);
    });

    it("renameAgent moves entries to new name", async () => {
      await stores.vaultStore.set("old-agent", "openai", { type: "api_key" as const, credentials: { key: "k" } });
      await stores.vaultStore.renameAgent("old-agent", "new-agent");

      expect(await stores.vaultStore.get("old-agent", "openai")).toBeUndefined();
      const fetched = await stores.vaultStore.get("new-agent", "openai");
      expect(fetched).toBeDefined();
      expect(fetched!.credentials.key).toBe("k");
    });

    it("removeAgent deletes all entries for agent", async () => {
      await stores.vaultStore.set("claude", "openai", { type: "api_key" as const, credentials: { key: "k1" } });
      await stores.vaultStore.set("claude", "smtp", { type: "smtp" as const, credentials: { host: "h" } });
      await stores.vaultStore.removeAgent("claude");

      expect(await stores.vaultStore.hasEntries("claude")).toBe(false);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // PlaybookStore
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzlePlaybookStore", () => {
    const makePlaybook = (name: string, overrides: Partial<any> = {}) => ({
      name,
      description: `Playbook ${name}`,
      mission: { prompt: "Do the thing", tasks: [] },
      ...overrides,
    });

    it("save + get round-trip", async () => {
      const path = await stores.playbookStore.save(makePlaybook("deploy-v1"));
      expect(path).toContain("deploy-v1");

      const fetched = await stores.playbookStore.get("deploy-v1");
      expect(fetched).not.toBeNull();
      expect(fetched!.name).toBe("deploy-v1");
      expect(fetched!.description).toBe("Playbook deploy-v1");
      expect(fetched!.mission).toEqual({ prompt: "Do the thing", tasks: [] });
    });

    it("save upserts on conflict", async () => {
      await stores.playbookStore.save(makePlaybook("pb", { description: "old" }));
      await stores.playbookStore.save(makePlaybook("pb", { description: "new" }));

      const fetched = await stores.playbookStore.get("pb");
      expect(fetched!.description).toBe("new");
    });

    it("list returns metadata for all playbooks", async () => {
      await stores.playbookStore.save(makePlaybook("alpha", {
        parameters: [{ name: "env", description: "Target environment", required: true }],
      }));
      await stores.playbookStore.save(makePlaybook("beta"));

      const list = await stores.playbookStore.list();
      expect(list).toHaveLength(2);

      const alpha = list.find(p => p.name === "alpha");
      expect(alpha).toBeDefined();
      expect(alpha!.parameters).toHaveLength(1);
      expect(alpha!.parameters[0].name).toBe("env");
      expect(alpha!.path).toContain("alpha");
    });

    it("get returns null for non-existent", async () => {
      expect(await stores.playbookStore.get("ghost")).toBeNull();
    });

    it("delete removes playbook", async () => {
      await stores.playbookStore.save(makePlaybook("del-me"));
      const ok = await stores.playbookStore.delete("del-me");
      expect(ok).toBe(true);
      expect(await stores.playbookStore.get("del-me")).toBeNull();
    });

    it("delete returns false for non-existent", async () => {
      expect(await stores.playbookStore.delete("ghost")).toBe(false);
    });

    it("keeps missionName (get and list), and clears it when saved without", async () => {
      await stores.playbookStore.save(makePlaybook("named", { missionName: "{{prov}} · zone (00)" }));
      expect((await stores.playbookStore.get("named"))!.missionName).toBe("{{prov}} · zone (00)");
      expect((await stores.playbookStore.list()).find(p => p.name === "named")!.missionName).toBe("{{prov}} · zone (00)");

      await stores.playbookStore.save(makePlaybook("named"));
      expect((await stores.playbookStore.get("named"))!.missionName).toBeUndefined();
    });

    it("preserves optional fields: version, author, tags", async () => {
      await stores.playbookStore.save(makePlaybook("rich", {
        version: "1.2.0",
        author: "alice",
        tags: ["infra", "deploy"],
      }));

      const fetched = await stores.playbookStore.get("rich");
      expect(fetched!.version).toBe("1.2.0");
      expect(fetched!.author).toBe("alice");
      expect(fetched!.tags).toEqual(["infra", "deploy"]);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Factory function
  // ═══════════════════════════════════════════════════════════════════════

  // ═══════════════════════════════════════════════════════════════════════
  // APNs device tokens + Live Activity tokens
  // ═══════════════════════════════════════════════════════════════════════

  describe("DrizzleApnsTokenStore", () => {
    it("keeps one token per install, prunes and disables", async () => {
      const s = stores.apnsTokenStore;
      await s.saveToken({ token: "aa01", environment: "sandbox", deviceId: "d1", bundleId: "zhc.polpo.ios" });
      await s.saveToken({ token: "bb02", environment: "production", deviceId: "d2", bundleId: "zhc.polpo.ios" });
      // d1 got a new token: the old one goes
      await s.saveToken({ token: "aa03", environment: "production", deviceId: "d1", bundleId: "zhc.polpo.ios" });
      expect((await s.listAll()).map((r) => r.token).sort()).toEqual(["aa03", "bb02"]);
      const again = await s.saveToken({ token: "aa03", environment: "sandbox", deviceId: "d1", bundleId: "zhc.polpo.ios" });
      expect(again.environment).toBe("sandbox");
      expect(await s.count()).toBe(2);

      await s.markFailed("bb02");
      await s.markFailed("bb02");
      await s.markFailed("bb02");
      expect(await s.countActive()).toBe(1);
      await s.markSuccess("bb02");
      expect(await s.countActive()).toBe(2);
      expect(await s.removeToken("bb02")).toBe(true);
      expect(await s.removeToken("bb02")).toBe(false);
      expect(await s.removeByDevice("d1")).toBe(1);
      expect(await s.count()).toBe(0);
    });
  });

  describe("DrizzleLiveActivityTokenStore", () => {
    it("rotates activity tokens, keeps one start token per device, drops a task's tokens", async () => {
      const s = stores.liveActivityTokenStore;
      const base = { deviceId: "d1", bundleId: "zhc.polpo.ios", environment: "production" as const };
      await s.save({ ...base, kind: "update", token: "u1", activityId: "a1", taskId: "t1" });
      await s.save({ ...base, kind: "update", token: "u2", activityId: "a1", taskId: "t1" }); // rotated
      await s.save({ ...base, deviceId: "d2", kind: "update", token: "u3", activityId: "a2", taskId: "t1" });
      await s.save({ ...base, kind: "start", token: "s1" });
      await s.save({ ...base, kind: "start", token: "s2" }); // replaces s1
      expect((await s.listForTask("t1")).map((r) => r.token).sort()).toEqual(["u2", "u3"]);
      expect((await s.listStart()).map((r) => r.token)).toEqual(["s2"]);
      expect(await s.followedTaskIds()).toEqual(["t1"]);
      expect(await s.removeToken("u3")).toBe(true);
      expect(await s.removeForTask("t1")).toBe(1);
      expect(await s.listForTask("t1")).toEqual([]);
      expect((await s.listAll()).map((r) => r.token)).toEqual(["s2"]);
    });
  });

  describe("createStores", () => {
    it("returns all 16 stores", () => {
      expect(stores.taskStore).toBeDefined();
      expect(stores.runStore).toBeDefined();
      expect(stores.sessionStore).toBeDefined();
      expect(stores.notificationStore).toBeDefined();
      expect(stores.logStore).toBeDefined();
      expect(stores.approvalStore).toBeDefined();
      expect(stores.memoryStore).toBeDefined();
      expect(stores.peerStore).toBeDefined();
      expect(stores.checkpointStore).toBeDefined();
      expect(stores.delayStore).toBeDefined();
      expect(stores.configStore).toBeDefined();
      expect(stores.teamStore).toBeDefined();
      expect(stores.agentStore).toBeDefined();
      expect(stores.vaultStore).toBeDefined();
      expect(stores.playbookStore).toBeDefined();
      expect(stores.taskControlStore).toBeDefined();
    });
  });
});
