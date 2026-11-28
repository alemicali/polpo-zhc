/**
 * Language detection for the file viewer: from the file name (extension or well-known names such as
 * Dockerfile / Makefile / .env), the MIME type and, when those are ambiguous (no extension, .txt,
 * text/plain, application/octet-stream), the content (shebang, JSON, XML / HTML, diff, log lines).
 *
 * Returns a Shiki language id ("text" = no highlighting) and the viewer kind: a few formats get a
 * rendered view next to the highlighted source (markdown, csv / tsv, svg, html).
 */

export type ViewerKind = "code" | "markdown" | "csv" | "tsv" | "svg" | "html";

export interface DetectedLanguage {
  /** Shiki language id; "text" when nothing matches (plain text). */
  lang: string;
  /** Which viewer renders it. */
  kind: ViewerKind;
  /** A short human label for the toolbar ("TypeScript", "YAML"…). */
  label: string;
}

const EXT: Record<string, string> = {
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx",
  json: "json", jsonc: "jsonc", json5: "json5", jsonl: "json", ndjson: "json", geojson: "json",
  webmanifest: "json", map: "json",
  yaml: "yaml", yml: "yaml",
  toml: "toml", lock: "toml",
  ini: "ini", cfg: "ini", conf: "ini", properties: "properties",
  env: "dotenv",
  md: "markdown", markdown: "markdown", mdx: "mdx",
  html: "html", htm: "html", xhtml: "html",
  xml: "xml", xsd: "xml", xsl: "xml", plist: "xml", rss: "xml", atom: "xml", svg: "xml",
  css: "css", scss: "scss", sass: "sass", less: "less",
  py: "python", pyw: "python", pyi: "python",
  sh: "bash", bash: "bash", zsh: "zsh", ksh: "bash", fish: "fish",
  ps1: "powershell",
  sql: "sql",
  go: "go", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin", swift: "swift",
  c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp",
  cs: "csharp", php: "php", rb: "ruby", rake: "ruby", gemspec: "ruby",
  lua: "lua", pl: "perl", pm: "perl", r: "r", dart: "dart", scala: "scala",
  ex: "elixir", exs: "elixir", erl: "erlang", hs: "haskell", clj: "clojure",
  vue: "vue", svelte: "svelte", astro: "astro",
  graphql: "graphql", gql: "graphql", prisma: "prisma", proto: "proto",
  tf: "hcl", tfvars: "hcl", hcl: "hcl",
  dockerfile: "dockerfile", containerfile: "dockerfile",
  mk: "makefile", make: "makefile", cmake: "cmake",
  diff: "diff", patch: "diff",
  log: "log",
  csv: "csv", tsv: "tsv",
  tex: "latex", nginx: "nginx",
};

/** Whole file names (lower-cased) and name prefixes that carry a language without an extension. */
const NAMES: Record<string, string> = {
  dockerfile: "dockerfile", containerfile: "dockerfile",
  makefile: "makefile", gnumakefile: "makefile", "cmakelists.txt": "cmake",
  gemfile: "ruby", rakefile: "ruby", podfile: "ruby", vagrantfile: "ruby", brewfile: "ruby",
  procfile: "yaml", jenkinsfile: "groovy",
  ".env": "dotenv", ".npmrc": "ini", ".editorconfig": "ini", ".gitconfig": "ini",
  ".bashrc": "bash", ".bash_profile": "bash", ".profile": "bash", ".zshrc": "zsh",
  "tsconfig.json": "jsonc", "jsconfig.json": "jsonc", ".eslintrc": "jsonc", ".babelrc": "jsonc",
  "package-lock.json": "json", "pnpm-lock.yaml": "yaml", "yarn.lock": "yaml",
  "cargo.lock": "toml", "poetry.lock": "toml",
};

const MIME: Record<string, string> = {
  "text/typescript": "typescript", "application/typescript": "typescript",
  "text/javascript": "javascript", "application/javascript": "javascript",
  "application/json": "json", "application/x-ndjson": "json", "application/ld+json": "json",
  "application/manifest+json": "json",
  "text/yaml": "yaml", "text/x-yaml": "yaml", "application/yaml": "yaml", "application/x-yaml": "yaml",
  "application/toml": "toml", "text/x-toml": "toml",
  "text/markdown": "markdown", "text/x-markdown": "markdown", "text/mdx": "mdx",
  "text/html": "html", "application/xhtml+xml": "html",
  "application/xml": "xml", "text/xml": "xml", "image/svg+xml": "xml",
  "text/css": "css", "text/x-scss": "scss",
  "text/x-python": "python", "application/x-python": "python",
  "text/x-shellscript": "bash", "application/x-sh": "bash",
  "text/x-sql": "sql", "application/sql": "sql",
  "text/x-go": "go", "text/x-rust": "rust", "text/x-java": "java", "text/x-kotlin": "kotlin",
  "text/x-swift": "swift", "text/x-c": "c", "text/x-c++": "cpp", "text/x-csrc": "c",
  "text/x-c++src": "cpp", "text/x-php": "php", "application/x-httpd-php": "php",
  "text/x-ruby": "ruby", "text/x-lua": "lua",
  "text/x-diff": "diff", "text/x-patch": "diff",
  "application/graphql": "graphql",
  "text/csv": "csv", "text/tab-separated-values": "tsv",
  "text/x-log": "log",
};

const SHEBANG: Array<[RegExp, string]> = [
  [/\b(?:python[\d.]*|pypy[\d.]*)\b/, "python"],
  [/\b(?:deno|bun|ts-node|tsx)\b/, "typescript"],
  [/\bnode\b/, "javascript"],
  [/\bzsh\b/, "zsh"],
  [/\bfish\b/, "fish"],
  [/\b(?:bash|sh|dash|ksh|ash)\b/, "bash"],
  [/\bruby\b/, "ruby"],
  [/\bperl\b/, "perl"],
  [/\bphp\b/, "php"],
  [/\blua\b/, "lua"],
  [/\bRscript\b/, "r"],
  [/\bpwsh\b/, "powershell"],
];

const LABELS: Record<string, string> = {
  typescript: "TypeScript", tsx: "TSX", javascript: "JavaScript", jsx: "JSX",
  json: "JSON", jsonc: "JSON with comments", json5: "JSON5", yaml: "YAML", toml: "TOML",
  ini: "INI", properties: "Properties", dotenv: ".env", markdown: "Markdown", mdx: "MDX",
  html: "HTML", xml: "XML", css: "CSS", scss: "SCSS", sass: "Sass", less: "Less",
  python: "Python", bash: "Shell", zsh: "Zsh", fish: "Fish", powershell: "PowerShell",
  sql: "SQL", go: "Go", rust: "Rust", java: "Java", kotlin: "Kotlin", swift: "Swift",
  c: "C", cpp: "C++", csharp: "C#", php: "PHP", ruby: "Ruby", lua: "Lua", perl: "Perl",
  dockerfile: "Dockerfile", makefile: "Makefile", cmake: "CMake", diff: "Diff", log: "Log",
  csv: "CSV", tsv: "TSV", graphql: "GraphQL", prisma: "Prisma", hcl: "HCL", text: "Plain text",
};

function kindFor(lang: string, name: string, mime?: string): ViewerKind {
  if (lang === "markdown" || lang === "mdx") return "markdown";
  if (lang === "csv") return "csv";
  if (lang === "tsv") return "tsv";
  if (/\.svg$/i.test(name) || mime === "image/svg+xml") return "svg";
  if (lang === "html") return "html";
  return "code";
}

function baseName(path: string): string {
  return (path.split(/[\\/]/).pop() ?? path).toLowerCase();
}

/** The language a file name alone gives (extension or well-known name), or undefined. */
export function languageFromPath(path?: string): string | undefined {
  if (!path) return undefined;
  const name = baseName(path);
  if (NAMES[name]) return NAMES[name];
  if (/^\.env(\.|$)/.test(name)) return "dotenv";
  if (/^(docker|container)file[.-]/.test(name)) return "dockerfile";
  if (/^makefile[.-]/.test(name)) return "makefile";
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return undefined;
  const ext = name.slice(dot + 1);
  if (ext === "txt") return undefined;
  return EXT[ext];
}

/** The language a MIME type alone gives, or undefined (text/plain and octet-stream are ambiguous). */
export function languageFromMime(mime?: string): string | undefined {
  if (!mime) return undefined;
  return MIME[mime.split(";")[0]!.trim().toLowerCase()];
}

/** The language the content gives (shebang, JSON, XML / HTML, diff, log lines), or undefined. */
export function languageFromContent(content?: string): string | undefined {
  if (!content) return undefined;
  const head = content.slice(0, 4096);
  const first = head.split("\n", 1)[0]!;
  if (first.startsWith("#!")) {
    for (const [re, lang] of SHEBANG) if (re.test(first)) return lang;
  }
  const trimmed = head.trimStart();
  if (/^<\?xml\b/i.test(trimmed)) return "xml";
  if (/^<!doctype html|^<html\b/i.test(trimmed)) return "html";
  if (/^<svg\b/i.test(trimmed)) return "xml";
  if (/^(?:diff --git |Index: |--- \S.*\n\+\+\+ \S)/m.test(head) && /^@@ .* @@/m.test(head)) return "diff";
  if (/^[[{]/.test(trimmed) && content.length < 2_000_000) {
    try { JSON.parse(content); return "json"; } catch { /* not JSON */ }
  }
  // Log files: most of the first lines start with a timestamp and/or carry a level.
  const lines = head.split("\n").filter((l) => l.trim()).slice(0, 20);
  if (lines.length >= 2) {
    const logish = lines.filter((l) =>
      /^\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|^\[?\d{2}:\d{2}:\d{2}|^\w{3} +\d{1,2} \d{2}:\d{2}:\d{2}/.test(l) ||
      /\b(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL|CRITICAL)\b/.test(l),
    ).length;
    if (logish / lines.length >= 0.6) return "log";
  }
  return undefined;
}

/**
 * Detect the language of a file: its name first (a known extension or name), then a specific MIME
 * type, then the content when both are ambiguous.
 */
export function detectLanguage(input: { path?: string; mime?: string; content?: string }): DetectedLanguage {
  const name = input.path ?? "";
  const lang = languageFromPath(name) ?? languageFromMime(input.mime) ?? languageFromContent(input.content) ?? "text";
  return { lang, kind: kindFor(lang, name, input.mime), label: LABELS[lang] ?? lang.charAt(0).toUpperCase() + lang.slice(1) };
}

/** True when the file name or MIME names a text format the viewer can show (even as octet-stream). */
export function isKnownTextFile(path?: string, mime?: string): boolean {
  return languageFromPath(path) !== undefined || languageFromMime(mime) !== undefined;
}
