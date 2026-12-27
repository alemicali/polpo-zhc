/**
 * Glob for the agents' glob tool, on the FileSystem port (this machine or a remote sandbox).
 * It replaced `find -name <pattern>`, which matches file names only (so "src/*.ts", "**\/*.md" or
 * "docs/report.md" never matched) and needs a Unix shell (on Windows without bash every search
 * answered "No files found").
 */

import { join } from "node:path";
import type { FileSystem, ListFilesOptions } from "@polpo-ai/core/filesystem";

/** Directories walked only when the pattern names them: huge, and almost never what is looked for. */
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);

/**
 * A glob pattern as a regular expression over "/"-separated relative paths:
 * `**` any number of directories, `*` and `?` within one name, `{a,b}` alternatives, `[abc]` classes.
 * A pattern without "/" matches the file name at any depth (as `find -name` did).
 */
export function globToRegExp(pattern: string): RegExp {
  let p = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!p.includes("/")) p = `**/${p}`;
  let re = "";
  let inGroup = 0;
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*") {
      if (p[i + 1] === "*") {
        // "**/" → zero or more directories; a trailing "**" → anything
        if (p[i + 2] === "/") { re += "(?:[^/]*/)*"; i += 2; }
        else { re += ".*"; i += 1; }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") re += "[^/]";
    else if (c === "{") { re += "(?:"; inGroup++; }
    else if (c === "}" && inGroup > 0) { re += ")"; inGroup--; }
    else if (c === "," && inGroup > 0) re += "|";
    else if (c === "[") {
      const end = p.indexOf("]", i + 1);
      if (end > i) { re += `[${p.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`; i = end; }
      else re += "\\[";
    } else re += c.replace(/[.+^$()|\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** What a pattern lets a single listing leave out: directories, other names, deeper levels. */
export function listOptionsFor(pattern: string): ListFilesOptions {
  const p = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  const skipDirs = [...SKIPPED_DIRS].filter((dir) => !pattern.includes(dir));
  // alternatives may hold a "/" ("{a,b/c}.md"): nothing is left out on names or depth
  if (/[{}]/.test(p)) return { skipDirs };
  const parts = p.split("/");
  const name = parts[parts.length - 1]!;
  return {
    skipDirs,
    // classes and "**" inside a name keep to the regular expression: find reads them its own way
    ...(name && !name.includes("[") && !name.includes("**") && name !== "*" ? { name } : {}),
    ...(parts.length > 1 && !p.includes("**") ? { maxDepth: parts.length } : {}),
  };
}

/** The order of a walk that reads each directory sorted by name. */
function byPath(a: string, b: string): number {
  const x = a.split("/");
  const y = b.split("/");
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.localeCompare(y[i]!);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/**
 * Files under `root` whose path relative to it (with "/") matches `pattern`, sorted, at most
 * `limit`. `canEnter(dir)` decides which directories are walked (the sandbox). On another machine
 * the files are listed there with one command; here, directory by directory.
 */
export async function globFiles(
  fs: FileSystem,
  root: string,
  pattern: string,
  opts: { limit?: number; canEnter?: (dir: string) => boolean } = {},
): Promise<string[]> {
  const limit = opts.limit ?? 200;
  const re = globToRegExp(pattern);
  const named = (dir: string) => pattern.includes(dir);
  const listed = await fs.listFiles?.(root, listOptionsFor(pattern));
  if (listed) {
    const entered = new Map<string, boolean>([["", true]]);
    const mayEnter = (dir: string): boolean => {
      let ok = entered.get(dir);
      if (ok === undefined) {
        const up = dir.lastIndexOf("/");
        ok = mayEnter(up === -1 ? "" : dir.slice(0, up)) && (!opts.canEnter || opts.canEnter(join(root, dir)));
        entered.set(dir, ok);
      }
      return ok;
    };
    return listed
      .filter((path) => re.test(path) && mayEnter(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""))
      .sort(byPath)
      .slice(0, limit);
  }
  const found: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries: Array<{ name: string; isDirectory: boolean }>;
    try {
      entries = fs.readdirWithTypes
        ? await fs.readdirWithTypes(dir)
        : await Promise.all((await fs.readdir(dir)).map(async (name) => ({ name, isDirectory: (await fs.stat(join(dir, name))).isDirectory })));
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.length >= limit) return;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory) {
        if (SKIPPED_DIRS.has(entry.name) && !named(entry.name)) continue;
        const abs = join(dir, entry.name);
        if (opts.canEnter && !opts.canEnter(abs)) continue;
        await walk(abs, path);
      } else if (re.test(path)) {
        found.push(path);
      }
    }
  };
  await walk(root, "");
  return found;
}
