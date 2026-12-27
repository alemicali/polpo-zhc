import { describe, expect, test, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { Workspace } from "@polpo-ai/core/sandbox";
import { WorkspaceFileSystem } from "../sandbox/workspace-fs.js";
import { NodeFileSystem } from "../adapters/node-filesystem.js";
import { globFiles, globToRegExp, listOptionsFor } from "../tools/glob-files.js";
import { createSystemTools } from "../tools/system-tools.js";

describe("glob patterns", () => {
  test("names, paths, ** and alternatives", () => {
    expect(globToRegExp("*.md").test("a/b/note.md")).toBe(true);      // no "/": any depth, as find -name
    expect(globToRegExp("*.md").test("note.txt")).toBe(false);
    expect(globToRegExp("docs/report.md").test("docs/report.md")).toBe(true);
    expect(globToRegExp("docs/report.md").test("x/docs/report.md")).toBe(false);
    expect(globToRegExp("src/**/*.ts").test("src/a.ts")).toBe(true);
    expect(globToRegExp("src/**/*.ts").test("src/a/b/c.ts")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
    expect(globToRegExp("**/*.{md,txt}").test("a/b.txt")).toBe(true);
    expect(globToRegExp("file-0[1-3].txt").test("r/file-02.txt")).toBe(true);
    expect(globToRegExp("file-0[1-3].txt").test("r/file-07.txt")).toBe(false);
    expect(globToRegExp("a.b").test("axb")).toBe(false);                 // "." is literal
  });
});

describe("glob tool", () => {
  let dir: string;
  const glob = async (pattern: string, path?: string) => {
    const tool = createSystemTools(dir).find((t) => t.name === "glob")!;
    const r: any = await tool.execute("t", { pattern, ...(path ? { path } : {}) } as any);
    return r.content[0].text as string;
  };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "polpo-glob-"));
    mkdirSync(join(dir, "test-agenti", "dati", "ricerca"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "x"), { recursive: true });
    writeFileSync(join(dir, "test-agenti", "dati", "testo.md"), "x");
    writeFileSync(join(dir, "test-agenti", "dati", "ricerca", "file-01.txt"), "x");
    writeFileSync(join(dir, "test-agenti", "dati", "ricerca", "file-02.txt"), "x");
    writeFileSync(join(dir, "node_modules", "x", "readme.md"), "x");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("a path pattern finds the file (seen: 'No files found', and the agent gave up)", async () => {
    expect(await glob("test-agenti/dati/testo.md")).toBe("test-agenti/dati/testo.md");
  });

  test("names at any depth, ** patterns, a search folder; node_modules only when named", async () => {
    expect(await glob("*.txt")).toBe("test-agenti/dati/ricerca/file-01.txt\ntest-agenti/dati/ricerca/file-02.txt");
    expect(await glob("**/*.md")).toBe("test-agenti/dati/testo.md");
    expect(await glob("*.txt", "test-agenti/dati/ricerca")).toBe("test-agenti/dati/ricerca/file-01.txt\ntest-agenti/dati/ricerca/file-02.txt");
    expect(await glob("node_modules/**/*.md")).toBe("node_modules/x/readme.md");
    expect(await glob("*.pdf")).toBe("No files found");
  });
});

describe("glob on another machine", () => {
  let dir: string;
  const commands: string[] = [];
  /** A machine reached one command at a time: here, a shell in a temporary directory. */
  const machine = {
    exec: async (command: string) => {
      commands.push(command);
      try {
        return { exitCode: 0, stdout: execFileSync("sh", ["-c", command], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }), stderr: "", durationMs: 1 };
      } catch (error) {
        const e = error as { status?: number; stdout?: string };
        return { exitCode: e.status ?? 1, stdout: e.stdout ?? "", stderr: "", durationMs: 1 };
      }
    },
  } as unknown as Workspace;
  const remote = new WorkspaceFileSystem(machine);

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "polpo-glob-remote-"));
    for (const d of ["annunci/a-dainese", "annunci/b-roma/finali", "annunci/a", ".polpo/secret", "node_modules/x", "l'altra cartella"]) mkdirSync(join(dir, d), { recursive: true });
    for (const f of ["giro1.mjs", "giro2.mjs", "note.md", "annunci/catalogo.md", "annunci/a.md", "annunci/a/x.md", "annunci/a-dainese/scheda.md",
      "annunci/b-roma/scheda.md", "annunci/b-roma/finali/scheda.md", ".polpo/secret/scheda.md", "node_modules/x/readme.md", "l'altra cartella/è qui.md"]) writeFileSync(join(dir, f), "x");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test.runIf(process.platform === "linux")("one command, whatever the number of directories (seen: one round trip each, 14 s for 41)", async () => {
    commands.length = 0;
    expect(await globFiles(remote, dir, "*.mjs")).toEqual(["giro1.mjs", "giro2.mjs"]);
    expect(await globFiles(remote, dir, "annunci/*/scheda.md")).toEqual(["annunci/a-dainese/scheda.md", "annunci/b-roma/scheda.md"]);
    expect(commands).toHaveLength(2);
  });

  test.runIf(process.platform === "linux")("the same files, in the same order, as the walk on this machine", async () => {
    const canEnter = (d: string) => !d.endsWith(".polpo");
    for (const pattern of ["*.mjs", "*.md", "**/*.md", "annunci/*.md", "annunci/**/*.md", "annunci/**", "annunci/*/scheda.md", "./note.md", "*", "**",
      "{note,annunci/catalogo}.md", "giro[12].mjs", "giro[!1].mjs", "gir?1.mjs", "node_modules/**/*.md", "è*", "a**scheda.md", "missing/*.md"]) {
      const here = await globFiles(new NodeFileSystem(), dir, pattern, { canEnter });
      expect(await globFiles(remote, dir, pattern, { canEnter }), pattern).toEqual(here);
      expect(await globFiles(remote, dir, pattern, { canEnter, limit: 2 }), pattern).toEqual(here.slice(0, 2));
    }
  });

  test("a machine that cannot list everything at once is walked", async () => {
    const fs = Object.assign(new NodeFileSystem(), { listFiles: async () => undefined });
    expect(await globFiles(fs, dir, "*.mjs")).toEqual(["giro1.mjs", "giro2.mjs"]);
  });

  test("a search that takes too long says so", async () => {
    const slow = new WorkspaceFileSystem({ exec: async () => ({ exitCode: 124, stdout: "", stderr: "", timedOut: true, durationMs: 1 }) } as unknown as Workspace);
    await expect(globFiles(slow, dir, "*.mjs")).rejects.toThrow(/timed out/);
  });

  test("what a pattern leaves out of the listing", () => {
    expect(listOptionsFor("*.mjs")).toEqual({ skipDirs: ["node_modules", ".git"], name: "*.mjs" });
    expect(listOptionsFor("annunci/*/scheda.md")).toEqual({ skipDirs: ["node_modules", ".git"], name: "scheda.md", maxDepth: 3 });
    expect(listOptionsFor("node_modules/**/*.md")).toEqual({ skipDirs: [".git"], name: "*.md" });
    expect(listOptionsFor("{a,b/c}.md")).toEqual({ skipDirs: ["node_modules", ".git"] });
  });
});
