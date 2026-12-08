/**
 * How a backup shares the host with the agents (settings.backup.resources):
 *
 * - Priority: heavy runs (restic backup / forget / check, WAL-G backup-push / delete, pg_dump) go
 *   through `nice -n 19` and `ionice -c 3`, so they only use CPU and disk the agents leave free.
 * - Memory: inside a transient systemd scope with MemoryMax (systemd-run --user --scope) when the
 *   user manager is reachable — over the cap only the backup is stopped, never the server or
 *   Postgres — and with Go's GC and restic / WAL-G concurrency turned down.
 * - One at a time per host: a lock file shared by every instance of the user, so two instances'
 *   nightly runs (or a "Run now") never add up.
 * - A scheduled run waits while the host's available memory (MemAvailable) is low.
 */
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { freemem, homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BackupResourceSettings } from "@polpo-ai/core";
import { findBinary, type Env } from "./engine.js";

/** The host's available memory in MB (MemAvailable; freemem() where /proc is missing). */
export function availableMemoryMB(meminfo?: string): number {
  try {
    const text = meminfo ?? readFileSync("/proc/meminfo", "utf-8");
    const m = /^MemAvailable:\s+(\d+)\s*kB/m.exec(text);
    if (m) return Math.floor(Number(m[1]) / 1024);
  } catch { /* not Linux */ }
  return Math.floor(freemem() / (1024 * 1024));
}

/** The tools a throttled run can use on this host (looked up once). */
export interface ThrottleTools { nice?: string; ionice?: string; systemdRun?: string }

let cachedTools: ThrottleTools | undefined;
export function throttleTools(env: Env = process.env): ThrottleTools {
  if (cachedTools) return cachedTools;
  const nice = findBinary("nice", env);
  const ionice = findBinary("ionice", env);
  let systemdRun = findBinary("systemd-run", env);
  // the user manager must answer (a server outside a user session has none): try it once
  if (systemdRun && env.POLPO_BACKUP_NO_SCOPE !== "1") {
    const r = spawnSync(systemdRun, ["--user", "--scope", "--quiet", "--collect", "-p", "MemoryMax=64M", "true"], { env: env as NodeJS.ProcessEnv, timeout: 10_000, stdio: "ignore" });
    if (r.status !== 0) systemdRun = undefined;
  } else systemdRun = undefined;
  cachedTools = { ...(nice ? { nice } : {}), ...(ionice ? { ionice } : {}), ...(systemdRun ? { systemdRun } : {}) };
  return cachedTools;
}

/** Tests: forget the looked-up tools. */
export function resetThrottleTools(): void { cachedTools = undefined; }

/** The command line of a heavy run: [systemd-run scope] [nice] [ionice] bin args. */
export function throttledCommand(bin: string, args: string[], r: BackupResourceSettings, tools: ThrottleTools): { bin: string; args: string[] } {
  const chain: string[] = [];
  if (r.memoryMaxMB > 0 && tools.systemdRun) {
    chain.push(tools.systemdRun, "--user", "--scope", "--quiet", "--collect", "-p", `MemoryMax=${r.memoryMaxMB}M`, "-p", "MemorySwapMax=0");
  }
  if (r.lowPriority && tools.nice) chain.push(tools.nice, "-n", "19");
  if (r.lowPriority && tools.ionice) chain.push(tools.ionice, "-c", "3");
  if (!chain.length) return { bin, args };
  return { bin: chain[0]!, args: [...chain.slice(1), bin, ...args] };
}

/** Lower memory use of restic and WAL-G: a tighter Go GC and fewer parallel reads / uploads (explicit values win). */
export function leanEnv(env: Env): Env {
  const out: Env = { ...env };
  const set = (k: string, v: string) => { if (out[k] === undefined || out[k] === "") out[k] = v; };
  set("GOGC", "20");
  set("RESTIC_READ_CONCURRENCY", "2");
  set("WALG_UPLOAD_CONCURRENCY", "2");
  set("WALG_UPLOAD_DISK_CONCURRENCY", "1");
  set("WALG_DOWNLOAD_CONCURRENCY", "2");
  return out;
}

/** The lock shared by every instance of this user (POLPO_BACKUP_LOCK overrides it). */
export function hostLockPath(env: Env = process.env): string {
  return env.POLPO_BACKUP_LOCK || join(homedir(), ".cache", "polpo", "backup-host.lock");
}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
};

/**
 * Take the host lock: a release function, or undefined when another run holds it. A lock left by a
 * process that is gone is taken over. The owner is "<pid> <label>".
 */
export function tryHostLock(path: string, label: string): (() => void) | undefined {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, `${process.pid} ${label}\n`);
      closeSync(fd);
      const mine = `${process.pid} ${label}`;
      return () => {
        try { if (readFileSync(path, "utf-8").trim() === mine) rmSync(path, { force: true }); } catch { /* gone */ }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let owner = "";
      try { owner = readFileSync(path, "utf-8").trim(); } catch { continue; }
      const pid = Number(owner.split(/\s+/)[0]);
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) return undefined;
      rmSync(path, { force: true }); // stale: its process is gone
    }
  }
  return undefined;
}

/** Who holds the host lock ("<pid> <label>"), if anyone. */
export function hostLockOwner(path: string): string | undefined {
  try { return readFileSync(path, "utf-8").trim() || undefined; } catch { return undefined; }
}
