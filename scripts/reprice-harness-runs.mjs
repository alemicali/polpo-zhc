#!/usr/bin/env node
/**
 * Re-price harness runs (OpenCode by default) from the token counts their run logs recorded, and
 * compare with the cost Polpo recorded (neurons metered by the model relay, or the price list).
 * READ-ONLY: it reads .polpo/logs/run-*.jsonl and prints; it writes nothing, anywhere.
 *
 * Each `usage` event of a run log carries the turn's tokens as the runtime reported them
 * (uncached input, output, cache read, cache write), the recorded costUsd and its costSource.
 * The price-list cost is input × inputPerM + output × outputPerM + cache read × cacheReadPerM
 * (+ cache write × cacheWritePerM, else the input price), per million tokens.
 *
 *   node scripts/reprice-harness-runs.mjs --logs /data/sitoinchat/.polpo/logs [options]
 *
 * Options:
 *   --logs <dir>             the instance's logs directory (required)
 *   --engine <id>            harness to re-price: opencode (default), codex, claude-code, all
 *   --agent <name>           only this agent's runs
 *   --run <id>               only this run
 *   --since <ISO date>       only runs started at or after this date
 *   --price <model>=<in>,<out>[,<cacheRead>[,<cacheWrite>]]
 *                            USD per million tokens for a model (repeatable; the model as the run
 *                            recorded it, with or without the "provider/" prefix).
 *                            Default: @cf/zai-org/glm-5.3=1.4,4.4,0.26 (Workers AI, GLM-5.3)
 *   --json                   one JSON object per run instead of the table
 *
 * Exit code 0; runs whose model has no price are listed with "no price".
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const all = (name) => args.flatMap((a, i) => (a === `--${name}` && args[i + 1] ? [args[i + 1]] : []));
const logs = opt("logs");
if (!logs) { console.error("usage: node scripts/reprice-harness-runs.mjs --logs <instance>/.polpo/logs [--engine opencode|codex|claude-code|all] [--agent name] [--run id] [--since ISO] [--price model=in,out,cacheRead[,cacheWrite]] [--json]"); process.exit(2); }
const engine = opt("engine") ?? "opencode";
const agent = opt("agent");
const runFilter = opt("run");
const since = opt("since") ? Date.parse(opt("since")) : undefined;
const asJson = args.includes("--json");

const prices = new Map([["@cf/zai-org/glm-5.3", { inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26 }]]);
for (const p of all("price")) {
  const [model, nums] = p.split("=");
  const [i, o, cr, cw] = (nums ?? "").split(",").map(Number);
  if (!model || !Number.isFinite(i) || !Number.isFinite(o)) { console.error(`bad --price ${p}`); process.exit(2); }
  prices.set(model.toLowerCase().trim(), { inputPerM: i, outputPerM: o, ...(Number.isFinite(cr) ? { cacheReadPerM: cr } : {}), ...(Number.isFinite(cw) ? { cacheWritePerM: cw } : {}) });
}
const priceOf = (model) => {
  if (!model) return undefined;
  const id = model.toLowerCase().trim();
  return prices.get(id) ?? prices.get(id.replace(/^[a-z0-9-]+[:/]/, ""));
};
const usd = (u, p) => (u.inputTokens * p.inputPerM + u.outputTokens * p.outputPerM
  + u.cacheReadTokens * (p.cacheReadPerM ?? p.inputPerM) + u.cacheWriteTokens * (p.cacheWritePerM ?? p.inputPerM)) / 1e6;

const rows = [];
for (const file of readdirSync(logs).filter((f) => /^run-.*\.jsonl$/.test(f))) {
  let text;
  try { text = readFileSync(join(logs, file), "utf8"); } catch { continue; }
  if (!text.includes('"type":"usage"')) continue;
  let meta = {};
  let model;
  const u = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, neurons: 0 };
  let recorded = 0;
  let turns = 0;
  const sources = new Set();
  let harness;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e._run) { meta = e; continue; }
    const m = e.data?.runContext?.model;
    if (m) model = m;
    if (e.type !== "usage") continue;
    harness = e.harness;
    turns++;
    u.inputTokens += e.inputTokens ?? 0; u.outputTokens += e.outputTokens ?? 0;
    u.cacheReadTokens += e.cacheReadTokens ?? 0; u.cacheWriteTokens += e.cacheWriteTokens ?? 0;
    u.neurons += e.neurons ?? 0;
    recorded += e.costUsd ?? 0;
    if (e.costSource) sources.add(e.costSource);
  }
  if (!turns) continue;
  if (engine !== "all" && harness !== engine) continue;
  if (agent && meta.agentName !== agent) continue;
  if (runFilter && meta.runId !== runFilter) continue;
  if (since !== undefined && !(Date.parse(meta.startedAt ?? "") >= since)) continue;
  const p = priceOf(model);
  const repriced = p ? usd(u, p) : undefined;
  rows.push({
    runId: meta.runId ?? file.slice(4, -6), agent: meta.agentName, startedAt: meta.startedAt, harness, model, turns, ...u,
    recordedUsd: +recorded.toFixed(6), costSource: [...sources].join("+"),
    ...(repriced !== undefined ? { priceListUsd: +repriced.toFixed(6), deltaUsd: +(repriced - recorded).toFixed(6) } : {}),
  });
}
rows.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));

if (asJson) {
  for (const r of rows) console.log(JSON.stringify(r));
} else {
  const k = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(0)}k` : String(n));
  const pad = (s, n) => String(s).padEnd(n);
  const lpad = (s, n) => String(s).padStart(n);
  console.log(`${pad("run", 22)} ${pad("agent", 12)} ${pad("started", 17)} ${lpad("in", 7)} ${lpad("out", 7)} ${lpad("cached", 8)} ${lpad("recorded", 9)} ${lpad("price-list", 10)} ${lpad("delta", 8)}  source`);
  for (const r of rows) {
    console.log(`${pad(r.runId, 22)} ${pad(r.agent ?? "", 12)} ${pad(String(r.startedAt ?? "").slice(0, 16), 17)} ${lpad(k(r.inputTokens), 7)} ${lpad(k(r.outputTokens), 7)} ${lpad(k(r.cacheReadTokens + r.cacheWriteTokens), 8)} `
      + `${lpad(`$${r.recordedUsd.toFixed(2)}`, 9)} ${lpad(r.priceListUsd !== undefined ? `$${r.priceListUsd.toFixed(2)}` : "no price", 10)} ${lpad(r.deltaUsd !== undefined ? `${r.deltaUsd >= 0 ? "+" : ""}${r.deltaUsd.toFixed(2)}` : "", 8)}  ${r.costSource}`);
  }
  const sum = (f) => rows.reduce((s, r) => s + (r[f] ?? 0), 0);
  const priced = rows.filter((r) => r.priceListUsd !== undefined);
  console.log(`\n${rows.length} run(s); tokens: ${k(sum("inputTokens"))} input, ${k(sum("outputTokens"))} output, ${k(sum("cacheReadTokens") + sum("cacheWriteTokens"))} cached`);
  console.log(`recorded $${sum("recordedUsd").toFixed(2)}; price list $${priced.reduce((s, r) => s + r.priceListUsd, 0).toFixed(2)} for the ${priced.length} priced run(s) (recorded for those: $${priced.reduce((s, r) => s + r.recordedUsd, 0).toFixed(2)})`);
  console.log("Read-only: nothing was changed.");
}
