/**
 * Reading an account's usage with the official programs, on the computer where its sign-in lives.
 * Polpo reads only what they print:
 * - Claude Code: `claude -p "/usage" --output-format json` (a local command: no model call, no tokens);
 * - Codex: its app server, `account/rateLimits/read` (no model call), through a small script that
 *   prints the result and nothing of the sign-in.
 */
import { CLI_BINARIES, parseClaudeUsageOutput, parseCodexRateLimits, type CliAccount, type SubscriptionUsage, type UsageAccountKey } from "@polpo-ai/core";

export type CommandResult = { exitCode: number; stdout: string; stderr: string };
/** Runs a shell command (with this prefix already applied by the caller) where the account lives. */
export type UsageCommandRunner = (command: string, opts: { timeoutMs: number }) => Promise<CommandResult>;

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The `claude -p "/usage"` command (the account's CLAUDE_CONFIG_DIR comes from the prefix). */
export const CLAUDE_USAGE_COMMAND = `${CLI_BINARIES.claude} -p /usage --output-format json`;

export async function readClaudeUsage(run: UsageCommandRunner, account: UsageAccountKey, command = CLAUDE_USAGE_COMMAND): Promise<SubscriptionUsage> {
  const r = await run(command, { timeoutMs: 60_000 });
  if (r.exitCode !== 0 && !r.stdout.trim()) {
    const notFound = r.exitCode === 127 || /not found/i.test(r.stderr);
    throw new Error(notFound ? "Claude Code is not installed there" : `Claude Code's /usage failed: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.exitCode}`}`);
  }
  return parseClaudeUsageOutput(r.stdout, account);
}

/**
 * A Node script that starts `codex app-server` (CODEX_HOME from the environment), asks
 * account/rateLimits/read and prints one line: {"ok":true,"result":…} or {"ok":false,"error":…}.
 * The binary: $POLPO_CODEX_JS (a codex.js run with node), else `codex` on PATH.
 */
export const CODEX_RATE_LIMITS_SCRIPT = `
const {spawn}=require("child_process"),fs=require("fs");
const js=(process.env.POLPO_CODEX_JS||"").split(":").map(f=>f.replace(/^\\$HOME/,process.env.HOME||"")).find(f=>f&&fs.existsSync(f));
const p=js?spawn(process.execPath,[js,"app-server"],{stdio:["pipe","pipe","ignore"]}):spawn("codex",["app-server"],{stdio:["pipe","pipe","ignore"]});
let buf="",done=false;const out=o=>{if(done)return;done=true;process.stdout.write(JSON.stringify(o)+"\\n");try{p.kill()}catch{};process.exit(0)};
const send=o=>{try{p.stdin.write(JSON.stringify(o)+"\\n")}catch{}};
p.on("error",e=>out({ok:false,error:String(e&&e.message||e)}));
p.on("exit",c=>out({ok:false,error:"codex app-server exited ("+c+")"}));
p.stdout.on("data",d=>{buf+=d;let i;while((i=buf.indexOf("\\n"))>=0){const l=buf.slice(0,i);buf=buf.slice(i+1);let m;try{m=JSON.parse(l)}catch{continue}
 if(m.id===0){send({method:"initialized"});send({method:"account/rateLimits/read",id:1})}
 else if(m.id===1){if(m.error)out({ok:false,error:String(m.error.message||JSON.stringify(m.error))});else{const r=m.result||{};out({ok:true,result:{rateLimits:r.rateLimits,rateLimitsByLimitId:r.rateLimitsByLimitId,rateLimitResetCredits:r.rateLimitResetCredits?{availableCount:r.rateLimitResetCredits.availableCount}:undefined}})}}}});
send({method:"initialize",id:0,params:{clientInfo:{name:"polpo_usage",title:"Polpo usage",version:"1.0.0"}}});
setTimeout(()=>out({ok:false,error:"no answer from codex app-server in 40 s"}),40000);
`;

/** The shell command that runs the script with this CODEX_HOME (a shell expression, e.g. "$HOME/…"). */
export function codexRateLimitsCommand(codexHome: string | undefined, codexJs: string[] = []): string {
  const b64 = Buffer.from(CODEX_RATE_LIMITS_SCRIPT, "utf8").toString("base64");
  const env = [
    ...(codexHome ? [`export CODEX_HOME=${codexHome.startsWith("$HOME") ? `"${codexHome}"` : q(codexHome)};`] : []),
    `export POLPO_CODEX_JS=${q(codexJs.join(":"))};`,
    `export PATH="$HOME/.local/bin:$PATH";`,
  ].join(" ");
  return `${env} node -e "$(printf %s ${b64} | base64 -d)"`;
}

export async function readCodexUsage(run: UsageCommandRunner, account: UsageAccountKey, command: string): Promise<SubscriptionUsage> {
  const r = await run(command, { timeoutMs: 60_000 });
  const line = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith("{")).pop();
  if (!line) {
    const notFound = r.exitCode === 127 || /node: not found|command not found/i.test(r.stderr);
    throw new Error(notFound ? "Node.js or Codex is not installed there" : `Codex gave no answer: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.exitCode}`}`);
  }
  let o: { ok?: boolean; result?: unknown; error?: string };
  try { o = JSON.parse(line); } catch { throw new Error("Codex's answer was not understood"); }
  if (!o.ok) throw new Error(`Codex: ${o.error ?? "no rate limits"}`);
  const u = parseCodexRateLimits(o.result, account, { source: "read" });
  if (!u) throw new Error("Codex returned no rate limits (is the account signed in with ChatGPT?)");
  return u;
}

/** The Codex the AI SDK harness installs in a computer (run with node), tried before `codex` on PATH. */
export const HARNESS_CODEX_JS = "$HOME/.ai-sdk-harness/.harness-bootstrap/codex/node_modules/@openai/codex/bin/codex.js";

/** The command that reads a CLI account's usage (`prefix` points the CLI at its config directory). */
export function cliAccountUsageCommand(account: Pick<CliAccount, "cli">, prefix: string): string {
  if (account.cli === "claude") return `${prefix}${CLAUDE_USAGE_COMMAND}`;
  return `${prefix}${codexRateLimitsCommand(undefined)}`;
}
