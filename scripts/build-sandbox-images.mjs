#!/usr/bin/env node
/**
 * Build the Polpo runner image for the remote sandbox providers (like open Polpo's
 * docker/runner/Dockerfile): the tools agents use in a VM are preinstalled, so nothing is
 * downloaded at run time. The recipe (what the image contains, step by step) and the per-provider
 * builders live in src/sandbox/runner-image.ts, shared with the server: computer images (the
 * registry in .polpo/computer-images, docs/computer-images.md) are this recipe plus their own
 * layers, built by the same builders.
 *
 * Daytona v0: a snapshot built from the SDK's declarative Image, named "polpo-runner-<version>".
 * Daytona v2: an image (Linux VM) built with the 2.x SDK's ImageBuilder in the project the key
 *   belongs to, named DAYTONA_V2_IMAGE ("polpo-runner-vm-<recipe revision>", the default of
 *   providers.daytona.image when api is "v2": nothing to set when you keep that name).
 * E2B: a template built with the SDK's Template builder, named "polpo-runner-<version with dashes>".
 *
 * Idempotent: an image that already exists (and is usable) is left alone; --force rebuilds it.
 * Then set, per instance, settings.sandbox.providers.daytona.snapshot (v0) / .e2b.template to the
 * name.
 *
 * Keys come from the environment (DAYTONA_API_KEY, DAYTONA_API_URL, DAYTONA_TARGET for v0;
 * DAYTONA_V2_API_KEY, a v2 project API key, and optionally DAYTONA_V2_REGION for v2; E2B_API_KEY,
 * E2B_DOMAIN) or from --env-file <path> (KEY=value lines). They are never printed.
 *
 *   node scripts/build-sandbox-images.mjs [--provider daytona|daytona-v2|e2b|all] [--force] [--env-file f]
 *   node scripts/build-sandbox-images.mjs --dockerfile     # the equivalent Dockerfile, nothing built
 *
 * Daytona v2 only (what switching an instance to v2 needs):
 *   DAYTONA_V2_API_KEY=dtn_... node scripts/build-sandbox-images.mjs --provider daytona-v2
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BASE_IMAGE, DAYTONA_V2_IMAGE, ROOT_STEPS, USER_STEPS, buildDaytonaSnapshot, buildDaytonaV2Image, buildE2BTemplate, dockerfileOf,
  runnerDaytonaSnapshot, runnerE2BTemplate, runnerSteps,
} from "../src/sandbox/runner-image.ts";

export {
  APT_PACKAGES, BASE_IMAGE, CHROME_DEB_URL, DAYTONA_V2_IMAGE, DESKTOP_PACKAGES, PNPM_VERSION, ROOT_STEPS, TAILSCALE_SHA256, TAILSCALE_VERSION, TUN2SOCKS_SHA256, TUN2SOCKS_VERSION, USER_STEPS,
} from "../src/sandbox/runner-image.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

export const DAYTONA_SNAPSHOT = runnerDaytonaSnapshot(version);
export const E2B_TEMPLATE = runnerE2BTemplate(version);

/** The same image as a Dockerfile (for docker, other providers, or review). */
export function dockerfile() {
  return dockerfileOf({ baseImage: BASE_IMAGE, root: ROOT_STEPS, user: USER_STEPS }, { title: "polpo-runner", version });
}

function parseArgs(argv) {
  const out = { provider: "all", force: false, envFile: undefined, dockerfile: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force") out.force = true;
    else if (a === "--dockerfile") out.dockerfile = true;
    else if (a === "--provider") out.provider = argv[++i];
    else if (a === "--env-file") out.envFile = argv[++i];
    else throw new Error(`Unknown argument ${a}`);
  }
  if (!["all", "daytona", "daytona-v2", "e2b"].includes(out.provider)) throw new Error(`--provider must be daytona, daytona-v2, e2b or all`);
  return out;
}

function loadEnvFile(path) {
  const env = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#") || !t.includes("=")) continue;
    const key = t.slice(0, t.indexOf("=")).trim();
    const value = t.slice(t.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
    if (value) env[key] = value;
  }
  return env;
}

const log = (msg) => console.log(`[build-sandbox-images] ${msg}`);
const buildLogs = (provider) => (process.env.POLPO_BUILD_LOGS ? (line) => log(`${provider}: | ${line}`) : undefined);

async function buildDaytona(env, force) {
  return buildDaytonaSnapshot(
    { apiKey: env.DAYTONA_API_KEY, apiUrl: env.DAYTONA_API_URL, target: env.DAYTONA_TARGET },
    { name: DAYTONA_SNAPSHOT, steps: runnerSteps(), force, log: (m) => log(`daytona: ${m}`), onBuildLog: buildLogs("daytona") },
  );
}

/**
 * Daytona v2: the runner steps as an ImageBuilder, built as the named image DAYTONA_V2_IMAGE in
 * the project of DAYTONA_V2_API_KEY. `daytona` is injectable for tests (a v2 client:
 * images.get/build/delete).
 */
export async function buildDaytonaV2(env, force, daytona) {
  return buildDaytonaV2Image(
    { apiKey: env.DAYTONA_V2_API_KEY, region: env.DAYTONA_V2_REGION },
    { name: DAYTONA_V2_IMAGE, steps: runnerSteps(), force, log: (m) => log(`daytona-v2: ${m}`) },
    daytona,
  );
}

async function buildE2B(env, force) {
  return buildE2BTemplate(
    { apiKey: env.E2B_API_KEY, domain: env.E2B_DOMAIN },
    { name: E2B_TEMPLATE, steps: runnerSteps(), force, log: (m) => log(`e2b: ${m}`), onBuildLog: buildLogs("e2b") },
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.dockerfile) {
    process.stdout.write(dockerfile());
    return;
  }
  const env = { ...(args.envFile ? loadEnvFile(args.envFile) : {}), ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v)) };
  const wanted = args.provider === "all" ? ["daytona", "daytona-v2", "e2b"] : [args.provider];
  const KEYS = { daytona: "DAYTONA_API_KEY", "daytona-v2": "DAYTONA_V2_API_KEY", e2b: "E2B_API_KEY" };
  const BUILD = { daytona: buildDaytona, "daytona-v2": buildDaytonaV2, e2b: buildE2B };
  const results = {};
  let failed = false;
  for (const provider of wanted) {
    if (!env[KEYS[provider]]) {
      log(`${provider}: no API key in the environment (${KEYS[provider]}), skipped`);
      continue;
    }
    try {
      results[provider] = await BUILD[provider](env, args.force);
    } catch (err) {
      failed = true;
      log(`${provider}: failed: ${err?.message ?? err}`);
    }
  }
  if (results.daytona) log(`set settings.sandbox.providers.daytona.snapshot = "${results.daytona}"`);
  if (results["daytona-v2"]) log(`Daytona v2: image "${results["daytona-v2"]}" is the default with providers.daytona.api = "v2" (set providers.daytona.image only to use another one)`);
  if (results.e2b) log(`set settings.sandbox.providers.e2b.template = "${results.e2b}"`);
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(`[build-sandbox-images] ${err?.message ?? err}`);
    process.exit(1);
  });
}
