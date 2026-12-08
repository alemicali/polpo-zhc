/**
 * Backups over REST (/api/v1/backup/*) and MCP (polpo_backup_status / _configure / _run /
 * _snapshots / _show), on the backup routes with the service driving fake restic / wal-g.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { rmSync } from "node:fs";
import { OpenAPIHono } from "@hono/zod-openapi";
import type { BackupSettings } from "@polpo-ai/core";
import { backupRoutes, mergeBackupPatch } from "../server/routes/backup.js";
import { handleMcpRequest, type McpDeps } from "../server/mcp.js";
import { expectValidOutput } from "./helpers/mcp-output.js";
import { R2_SETTINGS, SECRETS, makeFakes, makeService, type Fakes } from "./helpers/backup-fakes.js";

let f: Fakes;
let app: OpenAPIHono;
let ctx: ReturnType<typeof makeService>;
let saved: Array<BackupSettings | undefined>;

function setup(backup: unknown) {
  ctx = makeService(f, backup);
  saved = [];
  app = new OpenAPIHono();
  app.route("/api/v1/backup", backupRoutes({
    service: () => ctx.service,
    save: async (b) => { saved.push(b); (ctx.settings as { backup?: BackupSettings }).backup = b; },
  }));
}

beforeEach(() => { f = makeFakes(); setup(R2_SETTINGS); });
afterEach(() => { ctx.service.stop(); rmSync(f.root, { recursive: true, force: true }); });

const api = async (path: string, init: { method?: string; body?: unknown } = {}) => {
  const res = await app.request(`/api/v1/backup${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: { "content-type": "application/json" },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  return { status: res.status, json: await res.json() as any };
};

describe("REST", () => {
  test("GET /status: settings with vault refs, ages, archiver, postgresql.conf lines; never a key", async () => {
    const r = await api("/status");
    expect(r.status).toBe(200);
    expect(r.json.data).toMatchObject({
      configured: true, enabled: true, walgPrefix: "s3://polpo-backups/inst-a/pg", archiver: { archived_count: 12 },
      config: { accessKeyRef: { owner: "infra", service: "r2" } },
      postgresConf: expect.arrayContaining([expect.stringMatching(/^archive_command = 'polpo backup wal-push %p -d /)]),
    });
    for (const s of Object.values(SECRETS)) expect(JSON.stringify(r.json)).not.toContain(s);
    expect((await api("/status?archiver=0")).json.data.archiver).toBeUndefined();
  });

  test("PUT /config merges, validates (refs, cron, pitr), saves and reschedules", async () => {
    const bad = await api("/config", { method: "PUT", body: { files: { schedule: "61 * * * *" }, database: { pgData: null } } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/files.schedule/);
    expect(bad.json.details.join()).toMatch(/pgData .* required for pitr/);
    expect((await api("/config", { method: "PUT", body: { accessKeyRef: SECRETS.accessKeyId } })).status).toBe(400);

    const ok = await api("/config", { method: "PUT", body: { prefix: "inst-b", files: { keep: { daily: 7 } }, database: { mode: "dump" } } });
    expect(ok.status).toBe(200);
    expect(ok.json.data.config).toMatchObject({ prefix: "inst-b", files: { keep: { daily: 7, weekly: 8, monthly: 6 } }, database: { mode: "dump" }, accessKeyRef: { owner: "infra", service: "r2" } });
    expect(saved.at(-1)).toMatchObject({ prefix: "inst-b" });
    expect(ctx.service.nextRuns().files).toBeTruthy();

    expect((await api("/config", { method: "PUT", body: { remove: true } })).json.data.config).toBeNull();
    expect(saved.at(-1)).toBeUndefined();
  });

  test("mergeBackupPatch: null clears a field, nested objects merge", () => {
    const cur = ctx.service.config()!;
    expect(mergeBackupPatch(cur, { prefix: null, alerts: { maxAgeHours: 48 } } as never)).toMatchObject({ alerts: { maxAgeHours: 48 } });
    expect(mergeBackupPatch(cur, { prefix: null } as never).prefix).toBeUndefined();
  });

  test("POST /run in the background (202), wait: the runs; POST /verify, /test, GET /snapshots, /history", async () => {
    const started = await api("/run", { body: { kind: "files" } });
    expect(started.status).toBe(202);
    expect(started.json.data).toEqual({ started: ["files"] });
    for (let i = 0; i < 100 && ctx.service.history.list().length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const waited = await api("/run", { body: { kind: "all", wait: true } });
    expect(waited.status).toBe(200);
    expect(waited.json.data.runs.map((r: any) => [r.kind, r.ok])).toEqual([["database", true], ["files", true]]);
    expect((await api("/verify", { body: {} })).json.data).toMatchObject({ kind: "verify", ok: true });
    expect((await api("/test", { body: {} })).json.data).toMatchObject({ ok: true, repository: "exists" });
    expect((await api("/snapshots")).json.data.files[0].shortId).toBe("aaaa1111");
    const history = (await api("/history?limit=2")).json.data;
    expect(history).toHaveLength(2);
    expect(history[0].kind).toBe("test");
  });

  test("not set up: 409 with the Settings path", async () => {
    setup(undefined);
    const r = await api("/run", { body: { kind: "files" } });
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ ok: false, code: "NOT_CONFIGURED" });
    expect(r.json.error).toContain("/config?section=backup");
  });
});

describe("MCP", () => {
  const mcp = (scopes: string[]) => {
    const deps: McpDeps = {
      version: "x", toolsets: ["all"], principal: { kind: "oauth", actor: "ada@example.com via Claude", scopes },
      api: async (method, path, body) => {
        const res = await app.request(path, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
        const text = await res.text();
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { parsed = { ok: false, error: text || "not found" }; }
        return { status: res.status, body: parsed, headers: res.headers };
      },
    };
    const rpc = (method: string, params: Record<string, unknown>) => handleMcpRequest(new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }), deps).then(async (res) => (await res.json()).result);
    const list = async () => (await rpc("tools/list", {})).tools;
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await rpc("tools/call", { name, arguments: args });
      await expectValidOutput(deps, list, name, r);
      return r;
    };
    return { call, list };
  };

  test("read sees status, snapshots and the card; admin configures and runs", async () => {
    const names = async (scopes: string[]) => ((await mcp(scopes).list()) as Array<{ name: string }>).map((t) => t.name).filter((n) => n.startsWith("polpo_backup")).sort();
    expect(await names(["polpo:read"])).toEqual(["polpo_backup_show", "polpo_backup_snapshots", "polpo_backup_status"]);
    expect(await names(["polpo:admin"])).toEqual(["polpo_backup_configure", "polpo_backup_run", "polpo_backup_show", "polpo_backup_snapshots", "polpo_backup_status"]);

    const read = mcp(["polpo:read"]);
    const st = await read.call("polpo_backup_status", {});
    expect(st.isError).toBeFalsy();
    expect(st.content[0].text).toMatch(/enabled · r2 · bucket polpo-backups\/inst-a/);
    expect(st.content[0].text).toMatch(/database: pitr \(WAL-G s3:\/\/polpo-backups\/inst-a\/pg\)/);
    expect(st.structuredContent.setup_url).toContain("/config?section=backup");
    for (const s of Object.values(SECRETS)) expect(JSON.stringify(st)).not.toContain(s);

    const snaps = await read.call("polpo_backup_snapshots", {});
    expect(snaps.content[0].text).toContain("files (1): aaaa1111");
    expect(snaps.structuredContent.base_backups).toHaveLength(2);

    const card = await read.call("polpo_backup_show", {});
    expect(card.structuredContent).toMatchObject({ kind: "backup", configured: true, enabled: true, provider: "r2", target: "polpo-backups/inst-a", databaseMode: "pitr" });

    const admin = mcp(["polpo:admin"]);
    const nothing = await admin.call("polpo_backup_configure", {});
    expect(nothing.isError).toBe(true);
    const cfg = await admin.call("polpo_backup_configure", { keep_daily: 30, files_schedule: "15 4 * * *", max_age_hours: 30 });
    expect(cfg.isError).toBeFalsy();
    expect(cfg.structuredContent.config).toMatchObject({ files: { schedule: "15 4 * * *", keep: { daily: 30 } }, alerts: { maxAgeHours: 30 } });
    const badRef = await admin.call("polpo_backup_configure", { database_mode: "pitr", pg_data: "relative" });
    expect(badRef.isError).toBe(true);
    expect(badRef.content[0].text).toMatch(/absolute path/);

    const test = await admin.call("polpo_backup_run", { kind: "test" });
    expect(test.content[0].text).toMatch(/^OK: The bucket answered/);
    const verify = await admin.call("polpo_backup_run", { kind: "verify" });
    expect(verify.content[0].text).toMatch(/^Verified/);
    const run = await admin.call("polpo_backup_run", { kind: "database" });
    expect(run.structuredContent.started).toEqual(["database"]);
    for (let i = 0; i < 100 && !ctx.service.history.list().some((r) => r.kind === "database"); i++) await new Promise((r) => setTimeout(r, 20));
    expect(ctx.service.history.list().find((r) => r.kind === "database")).toMatchObject({ ok: true, mode: "pitr" });
  }, 30_000);

  test("not set up: the status says where to set it up; the card too", async () => {
    setup(undefined);
    const read = mcp(["polpo:read"]);
    expect((await read.call("polpo_backup_status", {})).content[0].text).toMatch(/not set up. Set them up in Settings → Backup/);
    expect((await read.call("polpo_backup_show", {})).structuredContent).toMatchObject({ kind: "backup", configured: false });
  });
});
