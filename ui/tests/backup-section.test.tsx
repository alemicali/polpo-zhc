import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { BackupStatus } from "@polpo-ai/react";

// ── SDK mock: the backup hook ──
const state = vi.hoisted(() => ({
  status: undefined as unknown as BackupStatus,
  calls: [] as Array<{ fn: string; args: unknown[] }>,
}));

vi.mock("@polpo-ai/react", () => ({
  useBackup: () => ({
    status: state.status, isLoading: false, error: null, refetch: async () => {},
    save: async (patch: unknown) => { state.calls.push({ fn: "save", args: [patch] }); return { config: null }; },
    run: async (kind: unknown) => { state.calls.push({ fn: "run", args: [kind] }); return { started: ["database", "files"] }; },
    verify: async () => { state.calls.push({ fn: "verify", args: [] }); return { ok: true }; },
    test: async () => { state.calls.push({ fn: "test", args: [] }); return { ok: true, repository: "exists", detail: "The bucket answered" }; },
    snapshots: async () => ({ files: [], database: [], errors: [] }),
  }),
}));

vi.mock("@/hooks/use-vault-catalog", () => ({
  useVaultCatalog: () => ({
    entries: [
      { owner: "infra", service: "r2", type: "custom", keys: ["accessKeyId", "secretAccessKey"], allowedAgents: [] },
      { owner: "infra", service: "restic", type: "custom", keys: ["password"], allowedAgents: [] },
    ],
    error: null, loading: false, reload: () => {},
  }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { BackupSection } from "../src/components/config/backup-section";
import { backupFormFrom, backupPatchFrom, backupAgeText } from "../src/lib/backup";

const binary = (bin: string, found: boolean, envVar: string) => ({ bin, found, envVar, ...(found ? { path: `/usr/bin/${bin}` } : {}) });
const cred = (ok: boolean, detail: string) => ({ ok, detail, ...(ok ? { source: "vault" as const } : {}) });

const CONFIG = {
  enabled: true, provider: "r2" as const, accountId: "0123456789abcdef0123456789abcdef", bucket: "polpo-backups", prefix: "inst-a",
  accessKeyRef: { owner: "infra", service: "r2" }, secretKeyRef: { owner: "infra", service: "r2" }, resticPasswordRef: { owner: "infra", service: "restic", field: "password" },
  files: { schedule: "0 3 * * *", excludes: ["logs/**", "cache/**"], keep: { daily: 14, weekly: 8, monthly: 6 } },
  database: { mode: "pitr" as const, baseBackupSchedule: "30 2 * * *", retainBaseBackups: 14, dumpSchedule: "30 2 * * *", pgData: "/var/lib/postgresql/16/main" },
  alerts: { maxAgeHours: 26 },
  resources: { lowPriority: true, memoryMaxMB: 768, minFreeMemoryMB: 1200, waitMaxMinutes: 120 },
};

const STATUS: BackupStatus = {
  configured: true, enabled: true, config: CONFIG, repository: "s3:https://x.r2.cloudflarestorage.com/polpo-backups/inst-a/files", walgPrefix: "s3://polpo-backups/inst-a/pg",
  endpoint: "https://x.r2.cloudflarestorage.com", region: "auto",
  binaries: { restic: binary("restic", true, "POLPO_RESTIC_BIN"), walg: binary("wal-g", false, "POLPO_WALG_BIN"), pgDump: binary("pg_dump", false, "POLPO_PG_DUMP_BIN") },
  credentials: { accessKey: cred(true, "vault infra / r2"), secretKey: cred(true, "vault infra / r2"), resticPassword: cred(false, "the vault entry infra / restic is missing") },
  running: [],
  lastRuns: [
    { id: "bk_2", kind: "files", trigger: "schedule", startedAt: "2026-12-08T03:00:00Z", durationMs: 42000, ok: true, snapshotId: "aaaa1111bbbb2222" },
    { id: "bk_1", kind: "database", mode: "pitr", trigger: "schedule", startedAt: "2026-12-08T02:30:00Z", durationMs: 90000, ok: false, error: "wal-g backup-push failed (exit 1)" },
  ],
  last: {},
  ages: [{ kind: "files", lastOkAt: "2026-12-08T03:00:42Z", ageHours: 3, stale: false }, { kind: "database", stale: false }],
  alerts: [{ reason: "failed", kind: "database", message: "the last database run failed: wal-g backup-push failed (exit 1)" }],
  nextRuns: { files: "2026-12-09T03:00:00Z" },
  problems: [],
  postgresConf: ["wal_level = replica", "archive_mode = on", "archive_command = 'polpo backup wal-push %p -d /srv/polpo'", "archive_timeout = 60"],
};

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  state.status = structuredClone(STATUS);
  state.calls = [];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };
const type = async (el: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const render = async () => { await act(async () => root.render(<BackupSection />)); await flush(); };

describe("Settings → Backup", () => {
  test("shows the setup, missing wal-g, key problems, alerts, postgresql.conf and the latest runs", async () => {
    await render();
    expect($("[data-testid=backup-settings]")).not.toBeNull();
    expect($<HTMLSelectElement>("select[aria-label=Provider]")!.value).toBe("r2");
    expect($<HTMLInputElement>("input[aria-label='Account id']")!.value).toBe("0123456789abcdef0123456789abcdef");
    expect($("[data-testid=backup-missing-binary]")!.textContent).toContain("wal-g (or set POLPO_WALG_BIN)");
    expect($("[data-testid=backup-missing-binary]")!.textContent).not.toContain("pg_dump");
    expect($("[data-testid=backup-keys]")!.textContent).toContain("restic password: the vault entry infra / restic is missing");
    expect($("[data-testid=backup-alert]")!.textContent).toContain("the last database run failed");
    expect($("[data-testid=backup-postgres-conf]")!.textContent).toContain("archive_command = 'polpo backup wal-push %p -d /srv/polpo'");
    expect($("[data-run=bk_2]")!.textContent).toContain("aaaa1111");
    expect($("[data-run=bk_1]")!.textContent).toContain("wal-g backup-push failed");
    expect($("[data-age=files]")!.textContent).toContain("3 h ago");
  });

  test("provider presets switch the fields; Save sends vault refs (with their field), schedules and retention", async () => {
    await render();
    await act(async () => {
      const sel = $<HTMLSelectElement>("select[aria-label=Provider]")!;
      sel.value = "ovh";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect($("input[aria-label='Account id']")).toBeNull();
    expect($<HTMLSelectElement>("select[aria-label=Region]")).not.toBeNull();
    await type($<HTMLInputElement>("input[aria-label='Keep daily']")!, "30");
    await type($<HTMLInputElement>("input[aria-label='Memory cap']")!, "512");
    await click(button("Save"));
    const patch = state.calls.find((c) => c.fn === "save")!.args[0] as Record<string, unknown>;
    expect(patch).toMatchObject({
      enabled: true, provider: "ovh", accountId: null, bucket: "polpo-backups", prefix: "inst-a",
      accessKeyRef: { owner: "infra", service: "r2" }, resticPasswordRef: { owner: "infra", service: "restic", field: "password" },
      files: { schedule: "0 3 * * *", keep: { daily: 30, weekly: 8, monthly: 6 } },
      database: { mode: "pitr", pgData: "/var/lib/postgresql/16/main", retainBaseBackups: 14 },
      alerts: { maxAgeHours: 26 },
      resources: { lowPriority: true, memoryMaxMB: 512, minFreeMemoryMB: 1200, waitMaxMinutes: 120 },
    });
    expect(patch.region).toBe("gra");
    // only references: no key value anywhere in the body
    expect(Object.keys(patch).sort()).toEqual(["accessKeyRef", "accountId", "alerts", "bucket", "database", "enabled", "endpoint", "files", "prefix", "provider", "region", "resources", "resticPasswordRef", "secretKeyRef"]);
  });

  test("Test connection, Run now and Verify call the API", async () => {
    await render();
    await click(button("Test connection"));
    await click(button("Run now"));
    await click(button("Verify"));
    expect(state.calls.map((c) => c.fn)).toEqual(["test", "run", "verify"]);
    expect(state.calls[1].args).toEqual(["all"]);
  });

  test("not set up: the form with defaults, actions disabled", async () => {
    state.status = { ...structuredClone(STATUS), configured: false, enabled: false, config: undefined, lastRuns: [], ages: [], alerts: [], postgresConf: undefined };
    await render();
    expect($<HTMLInputElement>("input[aria-label=Bucket]")!.value).toBe("");
    expect(button("Run now").disabled).toBe(true);
    expect(button("Test connection").disabled).toBe(true);
    expect($("[data-testid=backup-history]")).toBeNull();
  });
});

describe("backup form helpers", () => {
  test("defaults and round trip", () => {
    const f = backupFormFrom(undefined);
    expect(f).toMatchObject({ enabled: false, provider: "r2", filesSchedule: "0 3 * * *", databaseMode: "off", maxAgeHours: "26", keepDaily: "14", lowPriority: true, memoryMaxMB: "768" });
    expect(f.excludes.split("\n")).toEqual(["logs/**", "cache/**", "**/*.tmp", "tmp/**", "node_modules/**"]);
    const p = backupPatchFrom({ ...backupFormFrom(CONFIG), provider: "s3", endpoint: " https://minio.local ", region: "eu-1", prefix: "/a/b/" });
    expect(p).toMatchObject({ provider: "s3", accountId: null, endpoint: "https://minio.local", region: "eu-1", prefix: "a/b" });
    expect(backupAgeText(3.4)).toBe("3 h ago");
    expect(backupAgeText(72)).toBe("3 d ago");
  });
});
