/**
 * Reading an account's usage with the official programs, on the computer where its sign-in lives.
 * Polpo reads only what they print:
 * - Claude Code: `claude -p "/usage" --output-format json` (a local command: no model call, no tokens);
 * - Codex: its app server, `account/rateLimits/read` (no model call), through a small script that
 *   prints the result and nothing of the sign-in.
 * - Codex reset credits: the same script, with POLPO_CODEX_CONSUME set, first spends one
 *   (`account/rateLimitResetCredit/consume` { creditId?, idempotencyKey }) and then reads the limits.
 */
import { CLI_BINARIES, parseClaudeUsageOutput, parseCodexRateLimits, parseResetCreditOutcome, type CliAccount, type ResetCreditOutcome, type SubscriptionUsage, type UsageAccountKey } from "@polpo-ai/core";

export type CommandResult = { exitCode: number; stdout: string; stderr: string };
/** Runs a shell command (with this prefix already applied by the caller) where the account lives. */
export type UsageCommandRunner = (command: string, opts: { timeoutMs: number }) => Promise<CommandResult>;

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The `claude -p "/usage"` command (the account's CLAUDE_CONFIG_DIR comes from the prefix). */
export const CLAUDE_USAGE_COMMAND = `${CLI_BINARIES.claude} -p /usage --output-format json`;

export async function readClaudeUsage(run: UsageCommandRunner, account: UsageAccountKey, command = CLAUDE_USAGE_COMMAND, now: Date = new Date()): Promise<SubscriptionUsage> {
  const r = await run(command, { timeoutMs: 60_000 });
  if (r.exitCode !== 0 && !r.stdout.trim()) {
    const notFound = r.exitCode === 127 || /not found/i.test(r.stderr);
    throw new Error(notFound ? "Claude Code is not installed there" : `Claude Code's /usage failed: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.exitCode}`}`);
  }
  // "resets Dec 5, 3pm" has no year: it is read against the service's clock
  return parseClaudeUsageOutput(r.stdout, account, now);
}

/**
 * A Node script that starts `codex app-server` (CODEX_HOME from the environment), asks
 * account/rateLimits/read and prints one line: {"ok":true,"result":…} or {"ok":false,"error":…}.
 * The binary: $POLPO_CODEX_JS (a codex.js run with node), else `codex` on PATH.
 * With $POLPO_CODEX_CONSUME (base64 of the JSON params { creditId?, idempotencyKey }) it first
 * spends a reset credit and adds "outcome" (or "consumeError", and then no read: ok false).
 */
export const CODEX_RATE_LIMITS_SCRIPT = `
const {spawn}=require("child_process"),fs=require("fs");
const js=(process.env.POLPO_CODEX_JS||"").split(":").map(f=>f.replace(/^\\$HOME/,process.env.HOME||"")).find(f=>f&&fs.existsSync(f));
const p=js?spawn(process.execPath,[js,"app-server"],{stdio:["pipe","pipe","ignore"]}):spawn("codex",["app-server"],{stdio:["pipe","pipe","ignore"]});
let buf="",done=false;const out=o=>{if(done)return;done=true;process.stdout.write(JSON.stringify(o)+"\\n");try{p.kill()}catch{};process.exit(0)};
const send=o=>{try{p.stdin.write(JSON.stringify(o)+"\\n")}catch{}};
p.on("error",e=>out({ok:false,error:String(e&&e.message||e)}));
p.on("exit",c=>out({ok:false,error:"codex app-server exited ("+c+")"}));
const consume=process.env.POLPO_CODEX_CONSUME?JSON.parse(Buffer.from(process.env.POLPO_CODEX_CONSUME,"base64").toString("utf8")):null;let outcome;
const pick=c=>({id:c.id,status:c.status,resetType:c.resetType,grantedAt:c.grantedAt,expiresAt:c.expiresAt,title:c.title});
p.stdout.on("data",d=>{buf+=d;let i;while((i=buf.indexOf("\\n"))>=0){const l=buf.slice(0,i);buf=buf.slice(i+1);let m;try{m=JSON.parse(l)}catch{continue}
 if(m.id===0){send({method:"initialized"});if(consume)send({method:"account/rateLimitResetCredit/consume",id:2,params:consume});else send({method:"account/rateLimits/read",id:1})}
 else if(m.id===2){if(m.error){out({ok:false,consumeError:String(m.error.message||JSON.stringify(m.error))});}else{outcome=(m.result||{}).outcome;send({method:"account/rateLimits/read",id:1})}}
 else if(m.id===1){if(m.error)out({ok:false,outcome,error:String(m.error.message||JSON.stringify(m.error))});else{const r=m.result||{};const rc=r.rateLimitResetCredits;out({ok:true,outcome,result:{rateLimits:r.rateLimits,rateLimitsByLimitId:r.rateLimitsByLimitId,rateLimitResetCredits:rc?{availableCount:rc.availableCount,credits:Array.isArray(rc.credits)?rc.credits.map(pick):undefined}:undefined}})}}}});
send({method:"initialize",id:0,params:{clientInfo:{name:"polpo_usage",title:"Polpo usage",version:"1.0.0"}}});
setTimeout(()=>out({ok:false,error:"no answer from codex app-server in 40 s"}),40000);
`;

/** Spend a reset credit before the read: the consume params ({ creditId?, idempotencyKey }). */
export interface CodexConsumeParams { creditId?: string; idempotencyKey: string }

/** The shell command that runs the script with this CODEX_HOME (a shell expression, e.g. "$HOME/…"). */
export function codexRateLimitsCommand(codexHome: string | undefined, codexJs: string[] = [], consume?: CodexConsumeParams): string {
  const b64 = Buffer.from(CODEX_RATE_LIMITS_SCRIPT, "utf8").toString("base64");
  const env = [
    ...(codexHome ? [`export CODEX_HOME=${codexHome.startsWith("$HOME") ? `"${codexHome}"` : q(codexHome)};`] : []),
    `export POLPO_CODEX_JS=${q(codexJs.join(":"))};`,
    ...(consume ? [`export POLPO_CODEX_CONSUME=${q(Buffer.from(JSON.stringify({ ...(consume.creditId ? { creditId: consume.creditId } : {}), idempotencyKey: consume.idempotencyKey }), "utf8").toString("base64"))};`] : []),
    `export PATH="$HOME/.local/bin:$PATH";`,
  ].join(" ");
  return `${env} node -e "$(printf %s ${b64} | base64 -d)"`;
}

interface CodexScriptAnswer { ok?: boolean; result?: unknown; error?: string; outcome?: unknown; consumeError?: string }

function codexAnswer(r: CommandResult): CodexScriptAnswer {
  const line = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith("{")).pop();
  if (!line) {
    const notFound = r.exitCode === 127 || /node: not found|command not found/i.test(r.stderr);
    throw new Error(notFound ? "Node.js or Codex is not installed there" : `Codex gave no answer: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.exitCode}`}`);
  }
  try { return JSON.parse(line) as CodexScriptAnswer; } catch { throw new Error("Codex's answer was not understood"); }
}

export async function readCodexUsage(run: UsageCommandRunner, account: UsageAccountKey, command: string): Promise<SubscriptionUsage> {
  const o = codexAnswer(await run(command, { timeoutMs: 60_000 }));
  if (!o.ok) throw new Error(`Codex: ${o.error ?? "no rate limits"}`);
  const u = parseCodexRateLimits(o.result, account, { source: "read" });
  if (!u) throw new Error("Codex returned no rate limits (is the account signed in with ChatGPT?)");
  return u;
}

/** Spending a reset credit failed before Codex answered (transport, not signed in…): the same idempotency key is reused next time. */
export class ResetCreditConsumeError extends Error {
  constructor(message: string) { super(message); this.name = "ResetCreditConsumeError"; }
}

/**
 * Spend a reset credit (the command was built with consume params), then the limits as Codex reads
 * them right after. A consume error throws ResetCreditConsumeError; a read error after an outcome
 * returns the outcome without usage (it is read again later).
 */
export async function consumeCodexResetCredit(run: UsageCommandRunner, account: UsageAccountKey, command: string): Promise<{ outcome: ResetCreditOutcome; usage?: SubscriptionUsage; readError?: string }> {
  const o = codexAnswer(await run(command, { timeoutMs: 90_000 }));
  if (o.consumeError) throw new ResetCreditConsumeError(`Codex could not spend a reset credit: ${o.consumeError}`);
  const outcome = parseResetCreditOutcome({ outcome: o.outcome });
  if (!outcome) throw new ResetCreditConsumeError(o.error ? `Codex: ${o.error}` : "Codex gave no outcome for the reset credit (is this Codex recent enough?)");
  const usage = o.ok ? parseCodexRateLimits(o.result, account, { source: "read" }) : undefined;
  return { outcome, ...(usage ? { usage } : {}), ...(!o.ok && o.error ? { readError: o.error } : {}) };
}

/** The Codex the AI SDK harness installs in a computer (run with node), tried before `codex` on PATH. */
export const HARNESS_CODEX_JS = "$HOME/.ai-sdk-harness/.harness-bootstrap/codex/node_modules/@openai/codex/bin/codex.js";

/** The command that reads a CLI account's usage (`prefix` points the CLI at its config directory). */
export function cliAccountUsageCommand(account: Pick<CliAccount, "cli">, prefix: string): string {
  if (account.cli === "claude") return `${prefix}${CLAUDE_USAGE_COMMAND}`;
  return `${prefix}${codexRateLimitsCommand(undefined)}`;
}
