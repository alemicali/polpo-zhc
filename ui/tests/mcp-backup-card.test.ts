/**
 * The MCP backup card (widgets/backup-card/view.ts) rendered in a DOM from the server's card
 * (src/server/mcp-backup-card.ts): enabled, bucket, ages (stale), missing tools, alerts, runs.
 */
import { describe, expect, it, vi } from "vitest";
import { renderView } from "../../widgets/backup-card/view";
import { backupCardText, buildBackupCard, type BackupCardInput } from "../../src/server/mcp-backup-card";

const key = { createdAt: 1, seq: 1 };
const input: BackupCardInput = {
  configured: true, enabled: true,
  config: { provider: "r2", bucket: "polpo-backups", prefix: "inst-a", database: { mode: "pitr" } },
  binaries: { restic: { found: true, envVar: "POLPO_RESTIC_BIN" }, walg: { found: false, envVar: "POLPO_WALG_BIN" } },
  credentials: { accessKey: { ok: true, detail: "vault infra / r2" }, resticPassword: { ok: false, detail: "the vault entry infra / restic is missing" } },
  ages: [{ kind: "files", lastOkAt: "2026-12-06T03:00:00Z", ageHours: 57, stale: true }, { kind: "database", stale: false }],
  alerts: [{ message: "the newest successful files backup is 57 hours old (alert above 26)" }],
  problems: [],
  nextRuns: { files: "2026-12-09T03:00:00Z" },
  running: [],
  lastRuns: [{ id: "bk_1", kind: "files", trigger: "schedule", startedAt: "2026-12-06T03:00:00Z", durationMs: 42000, ok: true, snapshotId: "aaaa1111bbbb2222" }],
};
const env = (card: unknown, extra: Record<string, unknown> = {}) => ({ card: card as never, locale: "en", full: false, canFullscreen: true, busy: false, superseded: false, ...extra });

describe("the backup card (MCP App)", () => {
  it("shows the bucket, stale age, missing wal-g, key problem, alerts and runs", () => {
    const root = document.createElement("div");
    const card = buildBackupCard({ ...input, key, link: "https://polpo.test/config?section=backup" });
    renderView(root, env(card));
    expect(root.querySelector("[data-chip=enabled]")).not.toBeNull();
    expect(root.textContent).toContain("r2 · polpo-backups/inst-a · Database pitr");
    expect(root.querySelector("[data-age=files]")!.textContent).toContain("Stale");
    expect(root.querySelector("[data-age=database]")!.textContent).toContain("no backup yet");
    expect(root.querySelector("[data-missing]")!.textContent).toContain("walg (POLPO_WALG_BIN)");
    expect(root.textContent).toContain("resticPassword: the vault entry infra / restic is missing");
    expect(root.querySelector("[data-alerts]")!.textContent).toContain("57 hours old");
    expect(root.querySelector("[data-run=bk_1]")!.textContent).toContain("aaaa1111");
    expect(backupCardText(card)).toContain("files: newest 2026-12-06T03:00:00Z (57 h, STALE)");
  });

  it("not set up; actions; Italian strings", () => {
    const root = document.createElement("div");
    const onLink = vi.fn();
    const onRefresh = vi.fn();
    const card = buildBackupCard({ ...input, configured: false, enabled: false, config: undefined, key, link: "https://polpo.test/config?section=backup" });
    renderView(root, env(card, { onLink, onRefresh, locale: "it" }));
    expect(root.textContent).toContain("I backup non sono configurati");
    const buttons = [...root.querySelectorAll("button")];
    buttons.find((b) => b.textContent === "Apri nella dashboard")!.click();
    buttons.find((b) => b.textContent === "Rileggi")!.click();
    expect(onLink).toHaveBeenCalledWith("https://polpo.test/config?section=backup");
    expect(onRefresh).toHaveBeenCalled();
    expect(backupCardText(card)).toContain("Backups are not set up.");
  });
});
