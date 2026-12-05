/**
 * Node.js Spawner implementation — wraps child_process.spawn.
 *
 * Default implementation for self-hosted mode. Spawns runner as a detached
 * subprocess with config written to a temporary JSON file.
 *
 * Drop-in replacement pattern: swap with SandboxSpawner for cloud.
 */
import { join, dirname } from "node:path";
import { mkdirSync, existsSync, writeFileSync, openSync, closeSync } from "node:fs";
import { spawn as cpSpawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Spawner, SpawnResult } from "../core/spawner.js";
import type { RunnerConfig } from "../core/types.js";
import { RUNNER_COMMAND } from "../core/runner-command.js";
import { killProcessTree } from "../sandbox/local-shell.js";

/**
 * V8 flags of a runner process (node runner.js, not a compiled binary). A runner mostly waits on the
 * engine (often on a remote computer), so it trades a little speed for memory: with the defaults
 * each one reserved ~40 MB of heap it never used (young generation and heap growth), and with one
 * runner per running task that, not the work, filled the server. POLPO_RUNNER_NODE_FLAGS replaces
 * them ("" for Node's defaults).
 */
export const RUNNER_NODE_FLAGS = ["--optimize-for-size", "--max-semi-space-size=1"];

function runnerNodeFlags(env: NodeJS.ProcessEnv = process.env): string[] {
  const own = env.POLPO_RUNNER_NODE_FLAGS;
  return own === undefined ? RUNNER_NODE_FLAGS : own.split(/\s+/).filter(Boolean);
}

export class NodeSpawner implements Spawner {
  private polpoDir: string;
  private cwd: string;

  constructor(opts: { polpoDir: string; cwd: string }) {
    this.polpoDir = opts.polpoDir;
    this.cwd = opts.cwd;
  }

  async spawn(config: RunnerConfig): Promise<SpawnResult> {
    // Ensure output and tmp directories exist
    const outputDir = config.outputDir;
    if (!existsSync(outputDir)) {
      mkdirSync(outputDir, { recursive: true });
    }

    const tmpDir = join(this.polpoDir, "tmp");
    if (!existsSync(tmpDir)) {
      mkdirSync(tmpDir, { recursive: true });
    }

    // Write config to temp file
    const configPath = join(tmpDir, `run-${config.runId}.json`);
    writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });

    // Resolve runner path: prefer compiled .js, fall back to .ts via tsx (dev mode)
    const baseDir = dirname(fileURLToPath(import.meta.url));
    const coreDir = join(baseDir, "../core");
    const runnerJs = join(coreDir, "runner.js");
    const runnerTs = join(coreDir, "runner.ts");
    const useTs = !existsSync(runnerJs) && existsSync(runnerTs);
    const runnerPath = useTs ? runnerTs : runnerJs;

    let spawnArgs: string[];
    if (!existsSync(runnerPath)) {
      // Compiled binary (desktop app sidecar): the runner is inside this executable.
      spawnArgs = [process.execPath, RUNNER_COMMAND, "--config", configPath];
    } else if (useTs) {
      const tsxCli = join(baseDir, "../../node_modules/tsx/dist/cli.mjs");
      spawnArgs = existsSync(tsxCli)
        ? [process.execPath, ...runnerNodeFlags(), tsxCli, runnerPath, "--config", configPath]
        : [process.execPath, ...runnerNodeFlags(), runnerPath, "--config", configPath];
    } else {
      spawnArgs = [process.execPath, ...runnerNodeFlags(), runnerPath, "--config", configPath];
    }

    // The runner's stderr goes to a file (crash reasons, library warnings); stdout is not used.
    const stderrPath = join(tmpDir, `run-${config.runId}.stderr.log`);
    let stderrFd: number | "ignore" = "ignore";
    try { stderrFd = openSync(stderrPath, "a", 0o600); } catch { /* fall back to discarding */ }
    const child = cpSpawn(spawnArgs[0], spawnArgs.slice(1), {
      detached: true,
      stdio: ["ignore", "ignore", stderrFd],
      cwd: this.cwd,
    });
    if (typeof stderrFd === "number") closeSync(stderrFd);
    // A runner that cannot start (a missing working folder, or on Windows one longer than 260
    // characters) reports it as an 'error' event: with no listener it ended the whole server.
    // Wait for the start, so the caller fails the task with the reason instead.
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", (err) => reject(new Error(`${err.message} (working folder: ${this.cwd})`)));
    });
    child.unref();

    return {
      pid: child.pid ?? 0,
      configPath,
    };
  }

  isAlive(pid: number): boolean {
    if (pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  kill(pid: number): void {
    if (pid <= 0) return;
    // Windows has no SIGTERM to handle: end the runner and every command it started at once
    if (process.platform === "win32" && killProcessTree(pid)) return;
    try {
      process.kill(pid, "SIGTERM");
      setTimeout(() => {
        try { process.kill(pid, "SIGKILL"); } catch { /* already dead */ }
      }, 3000);
    } catch { /* process already dead */ }
  }
}
