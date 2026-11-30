/**
 * Aggregates of a paginated task list: GET /tasks?counts=true returns `total` and `counts`
 * computed over every task matching the filters (SQL GROUP BY in the store, in memory
 * otherwise), never over the page. The dashboard's tabs, badges and "N tasks" read them.
 */
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { createSqliteStores, migrateSqlite } from "@polpo-ai/drizzle";
import { taskRoutes } from "@polpo-ai/server";
import { computeTaskFacets, parseGroupParam, parseListParam, taskIsNotReached, taskMatchesFilter } from "@polpo-ai/core/task-facets";

type AnyDeps<F extends (...args: any) => any> = Parameters<F>[0];
const json = async (res: Response) => (await res.json()) as any;

const SKIPPED = { exitCode: 0, stdout: "", stderr: "", duration: 0, skipped: { reason: "decision", node: "route", branch: "b" } };

/** 60 tasks: 3 agents, 2 missions + no mission, statuses cycling, 5 not reached. */
function memoryTasks() {
  const statuses = ["pending", "in_progress", "done", "failed", "assigned", "done"];
  return Array.from({ length: 60 }, (_, i) => ({
    id: `t-${String(i).padStart(3, "0")}`,
    title: i % 10 === 0 ? `Deploy landing ${i}` : `Task ${i}`,
    description: "",
    status: statuses[i % statuses.length],
    assignTo: ["alice", "bob", "carol"][i % 3],
    group: i % 4 === 0 ? undefined : i % 2 ? "m1" : "m2",
    retries: 0,
    createdAt: `2026-11-${String(1 + (i % 28)).padStart(2, "0")}T00:00:00.000Z`,
    updatedAt: `2026-11-${String(1 + (i % 28)).padStart(2, "0")}T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
    ...(i % 12 === 2 ? { result: SKIPPED } : {}),
  }));
}

describe("task facets (core)", () => {
  const tasks = memoryTasks();

  it("counts every matching task; the status filter applies to total only", () => {
    const all = computeTaskFacets(tasks, {});
    expect(all.total).toBe(60);
    expect(Object.values(all.byStatus).reduce((a, b) => a + b, 0)).toBe(60);
    expect(all.byStatus).toEqual({ pending: 10, in_progress: 10, done: 20, failed: 10, assigned: 10 });
    expect(all.notReached).toBe(5);
    expect(all.byAssignTo).toEqual({ alice: 20, bob: 20, carol: 20 });
    expect(all.byGroup[""]).toBe(15);

    const failed = computeTaskFacets(tasks, { status: ["failed"] });
    expect(failed.total).toBe(10);
    expect(failed.byStatus).toEqual(all.byStatus);

    const ran = computeTaskFacets(tasks, { status: ["done"], notReached: false });
    expect(ran.total).toBe(15);
    expect(computeTaskFacets(tasks, { notReached: true }).total).toBe(5);
  });

  it("filters by lists, time and words", () => {
    const f = computeTaskFacets(tasks, { assignTo: ["alice", "bob"], group: ["m1"] });
    expect(f.total).toBe(tasks.filter((t) => ["alice", "bob"].includes(t.assignTo) && t.group === "m1").length);
    expect(computeTaskFacets(tasks, { q: "deploy LANDING" }).total).toBe(6);
    expect(computeTaskFacets(tasks, { createdSince: "2026-11-28T00:00:00.000Z" }).total).toBe(tasks.filter((t) => t.createdAt >= "2026-11-28").length);
    expect(taskMatchesFilter(tasks[0], { group: [""] })).toBe(true); // no mission
    expect(parseListParam("a, b,,a")).toEqual(["a", "b"]);
    expect(parseListParam("")).toBeUndefined();
    expect(taskIsNotReached(tasks[2])).toBe(true);
  });
});

describe("GET /tasks?counts=true (in-memory store)", () => {
  const tasks = memoryTasks();
  const app = taskRoutes((() => ({ taskStore: { getAllTasks: async () => tasks } })) as unknown as AnyDeps<typeof taskRoutes>);

  it("returns the total and the aggregates of every matching task, not of the page", async () => {
    const { data } = await json(await app.request("/?limit=5&slim=true&counts=true"));
    expect(data.tasks).toHaveLength(5);
    expect(data.hasMore).toBe(true);
    expect(data.total).toBe(60);
    expect(data.counts.byStatus.done).toBe(20);
    expect(data.counts.notReached).toBe(5);
    expect(data.counts.byAssignTo).toEqual({ alice: 20, bob: 20, carol: 20 });
  });

  it("applies every filter server side: several statuses, agents, not reached", async () => {
    const { data } = await json(await app.request("/?limit=5&counts=true&status=pending,assigned&assignTo=alice,bob"));
    const expected = tasks.filter((t) => ["pending", "assigned"].includes(t.status) && ["alice", "bob"].includes(t.assignTo)).length;
    expect(data.total).toBe(expected);
    expect(data.tasks.every((t: any) => ["pending", "assigned"].includes(t.status) && t.assignTo !== "carol")).toBe(true);
    // the facets leave the status filter out: every status of alice's and bob's tasks
    expect(Object.values(data.counts.byStatus as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(40);

    const ran = await json(await app.request("/?limit=50&counts=true&status=done&notReached=false"));
    expect(ran.data.total).toBe(15);
    expect(ran.data.tasks.some((t: any) => t.notReached)).toBe(false);
  });

  it("leaves the aggregates out unless asked, and rejects a bad createdSince", async () => {
    const { data } = await json(await app.request("/?limit=5"));
    expect(data.total).toBeUndefined();
    expect(data.counts).toBeUndefined();
    const bad = await app.request("/?limit=5&createdSince=yesterday-ish");
    expect(bad.status).toBe(400);
    expect((await json(bad)).code).toBe("INVALID_SINCE");
  });

  it("pages a search to the end without repeating rows", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let total = -1;
    for (let i = 0; i < 10; i++) {
      const res: any = await json(await app.request(`/?q=landing&limit=4${i === 0 ? "&counts=true" : ""}${cursor ? `&cursor=${cursor}` : ""}`));
      if (i === 0) total = res.data.total;
      seen.push(...res.data.tasks.map((t: any) => t.id));
      cursor = res.data.nextCursor;
      if (!res.data.hasMore) break;
    }
    expect(total).toBe(6);
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
  });
});

describe("GET /tasks?counts=true (SQLite store: SQL GROUP BY)", () => {
  let sqlite: InstanceType<typeof Database> | undefined;
  afterEach(() => { sqlite?.close(); sqlite = undefined; });

  it("counts every task in SQL while the page holds a few", async () => {
    sqlite = new Database(":memory:");
    const db = drizzle(sqlite);
    migrateSqlite(db);
    const store = createSqliteStores(db).taskStore as any;
    for (let i = 0; i < 30; i++) {
      const t = await store.addTask({ title: `T${i} ${i % 5 === 0 ? "deploy" : "work"}`, description: "d", assignTo: i % 2 ? "alice" : "bob", group: i % 3 ? "m1" : undefined, dependsOn: [], expectations: [], metrics: [], maxRetries: 1 });
      if (i % 3 === 0) await store.unsafeSetStatus(t.id, "done", "test");
      if (i === 3) await store.updateTask(t.id, { result: SKIPPED });
    }
    const app = taskRoutes((() => ({ taskStore: store })) as unknown as AnyDeps<typeof taskRoutes>);

    const { data } = await json(await app.request("/?limit=3&counts=true"));
    expect(data.tasks).toHaveLength(3);
    expect(data.total).toBe(30);
    expect(data.counts).toMatchObject({ total: 30, byStatus: { done: 10, pending: 20 }, notReached: 1, byAssignTo: { alice: 15, bob: 15 }, byGroup: { "": 10, m1: 20 } });

    const tab = await json(await app.request("/?limit=3&counts=true&status=done&notReached=false&assignTo=alice,bob"));
    expect(tab.data.total).toBe(9);
    expect(tab.data.counts.byStatus).toEqual({ done: 10, pending: 20 });

    const search = await json(await app.request("/?limit=2&counts=true&q=deploy"));
    expect(search.data.total).toBe(6);
    expect(search.data.tasks).toHaveLength(2);
    const next = await json(await app.request(`/?limit=10&q=deploy&cursor=${search.data.nextCursor}`));
    expect(next.data.tasks).toHaveLength(4);
    expect(next.data.hasMore).toBe(false);
    expect(new Set([...search.data.tasks, ...next.data.tasks].map((t: any) => t.id)).size).toBe(6);
  });
});

/** A mission whose name holds a comma (the group is the mission's name), and a plain one. */
const COMMA = "TP-91016G-088 · catena dossier→QA (03-06) · sito Claudio, QA Dev-DS";
function missionTasks() {
  return Array.from({ length: 6 }, (_, i) => ({
    id: `mt-${i}`, title: `Step ${i}`, description: "", status: i % 2 ? "done" : "pending", assignTo: "alice",
    group: i < 4 ? COMMA : "plain", missionId: i < 4 ? "m-comma" : "m-plain", retries: 0,
    createdAt: `2026-11-0${i + 1}T00:00:00.000Z`, updatedAt: `2026-11-0${i + 1}T00:00:00.000Z`,
  }));
}

describe("a group named with a comma, and the missionId filter", () => {
  it("parseGroupParam keeps the whole value as a group, besides its comma-separated parts", () => {
    expect(parseGroupParam(COMMA)).toEqual([COMMA, "TP-91016G-088 · catena dossier→QA (03-06) · sito Claudio", "QA Dev-DS"]);
    expect(parseGroupParam("m1,m2")).toEqual(["m1,m2", "m1", "m2"]);
    expect(parseGroupParam("m1")).toEqual(["m1"]);
    expect(parseGroupParam("")).toBeUndefined();
    expect(taskMatchesFilter(missionTasks()[0], { group: parseGroupParam(COMMA) })).toBe(true);
    expect(taskMatchesFilter(missionTasks()[0], { missionId: "m-comma" })).toBe(true);
    expect(taskMatchesFilter(missionTasks()[5], { missionId: "m-comma" })).toBe(false);
  });

  it("in memory: the list, the page and the counts match the comma name and the mission id", async () => {
    const tasks = missionTasks();
    const app = taskRoutes((() => ({ taskStore: { getAllTasks: async () => tasks } })) as unknown as AnyDeps<typeof taskRoutes>);
    const g = encodeURIComponent(COMMA);
    expect((await json(await app.request(`/?summary=true&group=${g}`))).data).toHaveLength(4);
    expect((await json(await app.request(`/?limit=2&counts=true&group=${g}`))).data).toMatchObject({ total: 4, counts: { byStatus: { done: 2, pending: 2 } } });
    // a real list still matches any of its groups
    expect((await json(await app.request("/?summary=true&group=plain,nothing"))).data).toHaveLength(2);
    expect((await json(await app.request("/?summary=true&missionId=m-comma"))).data.map((t: any) => t.id)).toEqual(["mt-0", "mt-1", "mt-2", "mt-3"]);
    expect((await json(await app.request("/?limit=10&counts=true&missionId=m-plain"))).data.total).toBe(2);
    expect((await json(await app.request("/?summary=true&missionId=nope"))).data).toHaveLength(0);
  });

  let sqlite: InstanceType<typeof Database> | undefined;
  afterEach(() => { sqlite?.close(); sqlite = undefined; });

  it("SQLite: the paged list, the search and the SQL counts match the comma name and the mission id", async () => {
    sqlite = new Database(":memory:");
    const db = drizzle(sqlite);
    migrateSqlite(db);
    const store = createSqliteStores(db).taskStore as any;
    for (const t of missionTasks()) {
      const made = await store.addTask({ title: `${t.title} deploy`, description: "d", assignTo: "alice", group: t.group, missionId: t.missionId, dependsOn: [], expectations: [], metrics: [], maxRetries: 1 });
      if (t.status === "done") await store.unsafeSetStatus(made.id, "done", "test");
    }
    const app = taskRoutes((() => ({ taskStore: store })) as unknown as AnyDeps<typeof taskRoutes>);
    const g = encodeURIComponent(COMMA);
    const byGroup = await json(await app.request(`/?limit=2&counts=true&group=${g}`));
    expect(byGroup.data.total).toBe(4);
    expect(byGroup.data.counts.byGroup).toEqual({ [COMMA]: 4 });
    expect((await json(await app.request(`/?limit=10&q=deploy&group=${g}`))).data.tasks).toHaveLength(4);
    expect((await json(await app.request(`/?summary=true&group=${g}`))).data).toHaveLength(4);
    const byMission = await json(await app.request("/?limit=10&counts=true&missionId=m-comma"));
    expect(byMission.data.total).toBe(4);
    expect(byMission.data.tasks.every((t: any) => t.missionId === "m-comma")).toBe(true);
    expect((await json(await app.request("/?limit=10&q=deploy&missionId=m-plain"))).data.tasks).toHaveLength(2);
    expect((await json(await app.request("/?summary=true&missionId=m-comma"))).data).toHaveLength(4);
  });
});
