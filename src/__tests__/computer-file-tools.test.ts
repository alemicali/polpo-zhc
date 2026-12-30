/**
 * Files between Polpo's server and an agent's remote computer: what people send in chat is saved on
 * the server, the agent's browser and files are on the computer. copy_to_computer / copy_from_computer
 * move a file across, browser_upload attaches chat files to a page (copied to the computer first).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FileEntry, FileStat, FileSystem } from "@polpo-ai/core/filesystem";
import type { Shell, ShellOptions, ShellResult } from "@polpo-ai/core/shell";

vi.mock("node:child_process", async (orig) => {
  const actual = await orig<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn() };
});

import { COMPUTER_INBOX, createComputerFileTools, serverAttachmentsDir } from "../tools/computer-file-tools.js";
import { AGENT_BROWSER_CHECK_COMMAND, createBrowserTools } from "../tools/browser-tools.js";
import { createAllTools } from "../tools/system-tools.js";

/** The remote computer's files (in memory). */
class MemoryFs implements FileSystem {
  files = new Map<string, Uint8Array>();
  dirs = new Set<string>(["/", "/tmp", "/home", "/home/daytona"]);
  async readFile(path: string) { return new TextDecoder().decode(await this.readFileBuffer(path)); }
  async writeFile(path: string, content: string) { await this.writeFileBuffer(path, new TextEncoder().encode(content)); }
  async readFileBuffer(path: string) {
    const data = this.files.get(path);
    if (!data) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return data;
  }
  async writeFileBuffer(path: string, data: Uint8Array) {
    if (!this.dirs.has(dirname(path))) throw new Error(`ENOENT: parent of ${path}`);
    this.files.set(path, new Uint8Array(data));
  }
  async exists(path: string) { return this.files.has(path) || this.dirs.has(path); }
  async readdir(path: string) { return (await this.readdirWithTypes(path)).map((e) => e.name); }
  async readdirWithTypes(path: string): Promise<FileEntry[]> {
    return [...this.files.keys()].filter((f) => dirname(f) === path).map((f) => ({ name: f.slice(path.length + 1), isDirectory: false, isFile: true }));
  }
  async mkdir(path: string) { for (let p = path; p !== "/"; p = dirname(p)) this.dirs.add(p); }
  async remove(path: string) { this.files.delete(path); }
  async stat(path: string): Promise<FileStat> {
    const data = this.files.get(path);
    if (data) return { size: data.byteLength, isFile: true, isDirectory: false };
    if (this.dirs.has(path)) return { size: 0, isFile: false, isDirectory: true };
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  }
  async rename(a: string, b: string) { this.files.set(b, this.files.get(a)!); this.files.delete(a); }
}

/** The remote computer's shell: agent-browser answers success and the commands are kept. */
class FakeVmShell implements Shell {
  commands: string[] = [];
  async isRemote() { return true; }
  async execute(command: string, _opts?: ShellOptions): Promise<ShellResult> {
    this.commands.push(command);
    if (command === AGENT_BROWSER_CHECK_COMMAND) return { stdout: "/usr/bin/agent-browser\n", stderr: "", exitCode: 0 };
    return { stdout: JSON.stringify({ success: true, data: {} }), stderr: "", exitCode: 0 };
  }
}

const text = (r: any) => r.content.map((c: any) => c.text ?? "").join("\n");
const tool = (tools: any[], name: string) => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};

let root: string;
let workDir: string;
let attachments: string;
let photo: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "polpo-xfer-"));
  workDir = join(root, "workspace");
  attachments = join(workDir, "attachments");
  mkdirSync(join(attachments, "session1"), { recursive: true });
  mkdirSync(join(root, ".polpo"), { recursive: true });
  photo = join(attachments, "session1", "abc.jpg");
  writeFileSync(photo, Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]));
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("copy_to_computer / copy_from_computer", () => {
  test("a chat attachment goes to the computer, byte for byte", async () => {
    const fs = new MemoryFs();
    const tools = createComputerFileTools({ fs, roots: { cwd: workDir, attachmentsDir: attachments } });
    const r = await tool(tools, "copy_to_computer").execute("1", { path: photo });
    const target = /Copied to your computer: (\S+) /.exec(text(r))![1]!;
    expect(target.startsWith(`${COMPUTER_INBOX}/`)).toBe(true);
    expect(target.endsWith("/abc.jpg")).toBe(true);
    expect(Buffer.from(fs.files.get(target)!)).toEqual(readFileSync(photo));

    // a destination of the computer, relative to the working directory on the server
    const r2 = await tool(tools, "copy_to_computer").execute("2", { path: "attachments/session1/abc.jpg", to: "/home/daytona/Downloads/cappotto.jpg" });
    expect(text(r2)).toContain("/home/daytona/Downloads/cappotto.jpg");
    expect(fs.files.has("/home/daytona/Downloads/cappotto.jpg")).toBe(true);
  });

  test("only the server's working directory and attachments, only the computer's usable folders", async () => {
    const fs = new MemoryFs();
    const tools = createComputerFileTools({ fs, roots: { cwd: workDir, attachmentsDir: attachments } });
    writeFileSync(join(root, "secret.txt"), "x");
    expect(text(await tool(tools, "copy_to_computer").execute("1", { path: join(root, "secret.txt") }))).toMatch(/not a file on Polpo's server you can use/);
    expect(text(await tool(tools, "copy_to_computer").execute("2", { path: "/etc/passwd" }))).toMatch(/not a file on Polpo's server you can use/);
    expect(text(await tool(tools, "copy_to_computer").execute("3", { path: photo, to: "/etc/x.jpg" }))).toMatch(/outside the computer's folders/);
    expect(text(await tool(tools, "copy_to_computer").execute("4", { path: photo, to: "relative.jpg" }))).toMatch(/absolute path of the computer/);
    expect(fs.files.size).toBe(0);
  });

  test("a computer file comes back with the attachments, where $file: reads it", async () => {
    const fs = new MemoryFs();
    await fs.mkdir("/home/daytona/Downloads");
    await fs.writeFileBuffer("/home/daytona/Downloads/fattura.pdf", new Uint8Array([37, 80, 68, 70]));
    const tools = createComputerFileTools({ fs, roots: { cwd: workDir, attachmentsDir: attachments } });
    const r = await tool(tools, "copy_from_computer").execute("1", { path: "/home/daytona/Downloads/fattura.pdf" });
    const target = /Copied to Polpo's server: (\S+) /.exec(text(r))![1]!;
    expect(target.startsWith(join(attachments, "computer"))).toBe(true);
    expect(readFileSync(target)).toEqual(Buffer.from([37, 80, 68, 70]));
    expect(text(await tool(tools, "copy_from_computer").execute("2", { path: "/home/daytona/Downloads/nope.pdf" }))).toMatch(/^Error: ENOENT/);
  });

  test("the attachments folder is <workDir>/workspace/attachments, workDir being .polpo's parent", () => {
    expect(serverAttachmentsDir(workDir, join(root, ".polpo"))).toBe(attachments);
  });
});

describe("a file from one agent to another, each on its own computer", () => {
  const shared = () => ({ cwd: workDir, attachmentsDir: attachments, outputsDir: join(root, ".polpo", "output") });
  let delivered: string;
  beforeEach(() => {
    mkdirSync(join(root, ".polpo", "output", "chat", "whatsapp"), { recursive: true });
    delivered = join(root, ".polpo", "output", "chat", "whatsapp", "suole.jpg");
    writeFileSync(delivered, "sole");
    writeFileSync(join(root, ".polpo", "vault-suole.json"), "secret");
  });

  test("the path of a registered outcome can be copied, and a search finds it", async () => {
    const fs = new MemoryFs();
    const tools = createComputerFileTools({ fs, roots: shared() });
    const to = join(workDir, "annunci", "suole.jpg");
    expect(text(await tool(tools, "copy_to_computer").execute("1", { path: delivered, to }))).toContain(`Copied to your computer: ${to}`);
    expect(await fs.readFile(to)).toBe("sole");
    const found = text(await tool(tools, "server_files").execute("2", { query: "suole" }));
    expect(found).toContain(delivered);
    expect(found).not.toContain("vault");
  });

  test("the rest of .polpo stays out of reach, links included", async () => {
    symlinkSync(join(root, ".polpo", "vault-suole.json"), join(root, ".polpo", "output", "link-suole.json"));
    const fs = new MemoryFs();
    const tools = createComputerFileTools({ fs, roots: shared() });
    for (const path of [join(root, ".polpo", "vault-suole.json"), join(root, ".polpo", "output", "..", "vault-suole.json"), join(root, ".polpo", "output", "link-suole.json"), join(root, ".polpo")]) {
      expect(text(await tool(tools, "copy_to_computer").execute("1", { path }))).toMatch(/^Error/);
    }
    expect(text(await tool(tools, "server_files").execute("2", { query: "suole" }))).not.toMatch(/link-suole|vault/);
    expect(fs.files.size).toBe(0);
  });

  test("copy_from_computer takes a file of the agent's working directory on the computer", async () => {
    const fs = new MemoryFs();
    await fs.mkdir(workDir);
    await fs.writeFileBuffer(join(workDir, "suole.jpg"), new Uint8Array([1, 2]));
    const tools = createComputerFileTools({ fs, roots: shared() });
    expect(text(await tool(tools, "copy_from_computer").execute("1", { path: join(workDir, "suole.jpg") }))).toContain("Copied to Polpo's server: ");
  });

  test("an agent limited to some folders does not reach the others' deliveries", async () => {
    const make = (extra: object) => createAllTools({ cwd: workDir, polpoDir: join(root, ".polpo"), allowedTools: ["copy_to_computer"], shell: new FakeVmShell(), fs: new MemoryFs(), ...extra } as any);
    expect(text(await tool(await make({}), "copy_to_computer").execute("1", { path: delivered }))).toContain("Copied to your computer");
    expect(text(await tool(await make({ browseServerFiles: false }), "copy_to_computer").execute("2", { path: delivered }))).toMatch(/^Error/);
  });
});

describe("server_files", () => {
  const make = (extra: object = {}) => {
    const fs = new MemoryFs();
    return { fs, tools: createComputerFileTools({ fs, roots: { cwd: workDir, attachmentsDir: attachments }, ...extra }) };
  };
  beforeEach(() => {
    mkdirSync(join(workDir, "bigo", "sub"), { recursive: true });
    writeFileSync(join(workDir, "bigo", "Spillo-Film.mp4"), "it");
    writeFileSync(join(workDir, "bigo", "Spillo-Film-EN.mp4"), "eng");
    writeFileSync(join(workDir, "bigo", "sub", "note.txt"), "n");
    mkdirSync(join(workDir, ".polpo"), { recursive: true });
    writeFileSync(join(workDir, ".polpo", "vault.json"), "secret film");
    writeFileSync(join(root, "outside-film.txt"), "x");
  });

  test("a person's folder is listed whatever the case, and files are found by words of their name", async () => {
    const { tools } = make();
    const listed = text(await tool(tools, "server_files").execute("1", { path: "BIGO" }));
    expect(listed).toContain(join(workDir, "bigo", "Spillo-Film-EN.mp4"));
    expect(listed).toContain(`${join(workDir, "bigo", "sub")}/`);
    expect(listed).not.toContain("note.txt"); // one level

    const found = text(await tool(tools, "server_files").execute("2", { query: "spillo film" }));
    expect(found).toContain("Spillo-Film.mp4");
    expect(found).toContain("Spillo-Film-EN.mp4");
    expect(found).not.toContain("note.txt");
    expect(text(await tool(tools, "server_files").execute("3", { query: "bigo english" }))).toMatch(/Nothing named "bigo english"/);
    expect(text(await tool(tools, "server_files").execute("4", { path: "missing" }))).toMatch(/There is no "missing" on Polpo's server/);
    expect(text(await tool(tools, "server_files").execute("5", { query: "film", limit: 1 }))).toContain("[1 of 2 shown");
  });

  test("never Polpo's own data nor anything outside the workspace, links included", async () => {
    symlinkSync(root, join(workDir, "up"));
    symlinkSync(join(root, "outside-film.txt"), join(workDir, "film-link.txt"));
    const { fs, tools } = make();
    const all = text(await tool(tools, "server_files").execute("1", { query: "film" }));
    expect(all).not.toMatch(/outside-film|film-link|vault/);
    expect(text(await tool(tools, "server_files").execute("2", {}))).not.toMatch(/\.polpo|film-link|\/up/);
    for (const path of ["..", root, ".polpo", "/etc"]) {
      expect(text(await tool(tools, "server_files").execute("3", { path }))).toMatch(/not a file on Polpo's server you can use/);
    }
    for (const path of ["up", "up/outside-film.txt", "film-link.txt", ".polpo/vault.json"]) {
      expect(text(await tool(tools, "copy_to_computer").execute("4", { path }))).toMatch(/^Error/);
    }
    expect(fs.files.size).toBe(0);
  });

  test("copy_to_computer copies a whole folder, subfolders included", async () => {
    const { fs, tools } = make();
    const r = text(await tool(tools, "copy_to_computer").execute("1", { path: "Bigo", to: "/home/daytona/bigo" }));
    expect(r).toContain("Copied to your computer: /home/daytona/bigo (3 files)");
    expect(await fs.readFile("/home/daytona/bigo/Spillo-Film-EN.mp4")).toBe("eng");
    expect(await fs.readFile("/home/daytona/bigo/sub/note.txt")).toBe("n");
    mkdirSync(join(workDir, "empty"));
    expect(text(await tool(tools, "copy_to_computer").execute("2", { path: "empty" }))).toMatch(/has no files/);
  });

  test("who may copy may look; an agent limited to some folders does not browse", () => {
    expect(make({ allowedTools: ["copy_to_computer"] }).tools.map((t) => t.name)).toEqual(["server_files", "copy_to_computer"]);
    expect(make({ allowedTools: ["read"] }).tools).toEqual([]);
    expect(make({ browse: false }).tools.map((t) => t.name)).toEqual(["copy_to_computer", "copy_from_computer"]);
  });

  test("read and ls on the computer say when the file is on the server instead", async () => {
    const fs = new MemoryFs();
    fs.readdirWithTypes = async (path) => { throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" }); };
    const tools = await createAllTools({ cwd: workDir, polpoDir: join(root, ".polpo"), allowedTools: ["read", "ls", "read_attachment"], shell: new FakeVmShell(), fs } as any);
    expect(text(await tool(tools, "ls").execute("1", { path: "BIGO" }))).toContain(`It is on Polpo's server: ${join(workDir, "bigo")}. copy_to_computer`);
    expect(text(await tool(tools, "read").execute("2", { path: "bigo/sub/note.txt" }))).toContain("copy_to_computer copies it");
    expect(text(await tool(tools, "read").execute("3", { path: "nothing.txt" }))).toContain("look for it with server_files");
    expect(text(await tool(tools, "read_attachment").execute("4", { path: "bigo/Spillo Film.pdf" }))).toContain("server_files");
  });
});

describe("browser_upload", () => {
  test("on a remote computer, chat files are copied there and attached with agent-browser upload", async () => {
    const fs = new MemoryFs();
    await fs.mkdir("/home/daytona/Pictures");
    await fs.writeFileBuffer("/home/daytona/Pictures/pacco.jpg", new Uint8Array([9]));
    const shell = new FakeVmShell();
    const tools = createBrowserTools(workDir, "atlas", ["browser_upload"], undefined, "/vm/out", undefined, undefined, {
      shell, fs, headed: false, serverFiles: { cwd: workDir, attachmentsDir: attachments },
    });
    const r = await tool(tools, "browser_upload").execute("1", { selector: "input[type=file]", files: [photo, "/home/daytona/Pictures/pacco.jpg"] });
    expect(text(r)).toMatch(/^Attached 2 files to input\[type=file\]/);
    const copied = [...fs.files.keys()].find((f) => f.startsWith(`${COMPUTER_INBOX}/`))!;
    expect(copied.endsWith("/abc.jpg")).toBe(true);
    const upload = shell.commands.find((c) => c.includes("'upload'"))!;
    expect(upload).toContain(`'upload' 'input[type=file]' '${copied}' '/home/daytona/Pictures/pacco.jpg'`);
  });

  test("a file that is neither on the computer nor among the server's files is refused before the browser", async () => {
    const shell = new FakeVmShell();
    const tools = createBrowserTools(workDir, "atlas", ["browser_upload"], undefined, "/vm/out", undefined, undefined, {
      shell, fs: new MemoryFs(), headed: false, serverFiles: { cwd: workDir, attachmentsDir: attachments },
    });
    const r = await tool(tools, "browser_upload").execute("1", { selector: "@e3", files: ["/home/daytona/missing.jpg"] });
    expect(text(r)).toMatch(/not a file on Polpo's server you can use|There is no file/);
    expect(shell.commands.some((c) => c.includes("'upload'"))).toBe(false);
  });
});

describe("createAllTools", () => {
  test("an agent on a remote computer gets the copy tools and browser_upload with browser_*; one on this server does not", async () => {
    const remote = await createAllTools({ cwd: workDir, polpoDir: join(root, ".polpo"), allowedTools: ["read", "browser_*"], shell: new FakeVmShell(), fs: new MemoryFs() } as any);
    const names = remote.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["server_files", "copy_to_computer", "copy_from_computer", "browser_upload"]));
    const local = await createAllTools({ cwd: workDir, polpoDir: join(root, ".polpo"), allowedTools: ["read", "browser_*"] } as any);
    expect(local.map((t) => t.name)).not.toContain("copy_to_computer");
    expect(local.map((t) => t.name)).toContain("browser_upload");
  });
});
