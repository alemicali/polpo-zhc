/**
 * Provider secrets in the vault's application sections (docs/engine-profiles.md, "Secrets"):
 *
 * - "$gateways" / <gateway id> { apiKey, envVar }: a provider key this server used to read from
 *   its environment (.polpo/.env, the process env), e.g. env-anthropic { apiKey, envVar:
 *   "ANTHROPIC_API_KEY" }.
 * - "$oauth" / <provider> { profiles }: the OAuth sign-ins of a provider (auth-profiles.json), as JSON.
 *
 * Only Polpo reads these sections (agents' references refuse "$" owners; gateway and harness
 * credentials resolve them through resolveGatewayVaultRef). The old places keep working until a
 * migration moved them, and after it as a fallback:
 *
 * - env: at start (and after a migration) a "$gateways" key fills its environment variable when
 *   the environment does not set it, so the model layer (process.env) reads the vault's key.
 * - OAuth: the auth-profiles file stays the working copy (tokens refresh there); every change is
 *   mirrored into "$oauth", and a sign-in missing from the file is restored from the vault at start.
 *
 * migrateProviderSecrets copies env keys and OAuth sign-ins into the vault: idempotent (an entry
 * with the same value is left alone), non-destructive (the env file and the profiles stay).
 */
import { GATEWAYS_VAULT_OWNER, OAUTH_VAULT_OWNER, gatewayOfDetectedProvider, type DetectedProviderInput, type VaultStore } from "@polpo-ai/core";
import { getAllProfiles, saveProfile, setProfileMirror } from "../auth/store.js";
import type { OAuthProfile } from "../auth/types.js";

export interface SecretMigrationItem {
  kind: "env" | "oauth";
  /** env: the gateway id (env-<provider>); oauth: the provider. */
  id: string;
  provider: string;
  envVar?: string;
  /** OAuth: how many sign-ins. */
  profiles?: number;
  target: { owner: string; service: string };
  status: "moved" | "updated" | "already" | "missing" | "would-move" | "would-update";
}

export interface SecretMigrationResult {
  dryRun: boolean;
  items: SecretMigrationItem[];
  moved: number;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The OAuth sign-ins of each provider (auth-profiles.json), by provider. */
function oauthByProvider(): Map<string, Record<string, OAuthProfile>> {
  const out = new Map<string, Record<string, OAuthProfile>>();
  let all: Array<{ id: string; profile: OAuthProfile }> = [];
  try { all = getAllProfiles(); } catch { all = []; }
  for (const { id, profile } of all) {
    const m = out.get(profile.provider) ?? {};
    m[id] = profile;
    out.set(profile.provider, m);
  }
  return out;
}

/**
 * Copy env provider keys into "$gateways" and OAuth sign-ins into "$oauth" (dryRun: report only).
 * Idempotent and non-destructive.
 */
export async function migrateProviderSecrets(vault: VaultStore, detected: readonly DetectedProviderInput[], opts: { dryRun?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<SecretMigrationResult> {
  const env = opts.env ?? process.env;
  const dryRun = !!opts.dryRun;
  const items: SecretMigrationItem[] = [];
  for (const d of detected) {
    if (d.source !== "env" || !d.envVar) continue;
    const g = gatewayOfDetectedProvider(d);
    if (!g) continue;
    const target = { owner: GATEWAYS_VAULT_OWNER, service: g.id };
    const value = env[d.envVar]?.trim();
    if (!value) { items.push({ kind: "env", id: g.id, provider: d.name, envVar: d.envVar, target, status: "missing" }); continue; }
    const existing = await vault.get(target.owner, target.service).catch(() => undefined);
    const same = existing?.credentials?.apiKey === value && existing?.credentials?.envVar === d.envVar;
    if (same) { items.push({ kind: "env", id: g.id, provider: d.name, envVar: d.envVar, target, status: "already" }); continue; }
    if (!dryRun) {
      await vault.set(target.owner, target.service, {
        type: "api_key", label: `${d.name} (from ${d.envVar})`, credentials: { apiKey: value, envVar: d.envVar },
        metadata: { source: "env-migration", provider: d.name },
      } as never);
    }
    items.push({ kind: "env", id: g.id, provider: d.name, envVar: d.envVar, target, status: dryRun ? (existing ? "would-update" : "would-move") : existing ? "updated" : "moved" });
  }
  for (const [provider, profiles] of oauthByProvider()) {
    const target = { owner: OAUTH_VAULT_OWNER, service: provider };
    const existing = await vault.get(target.owner, target.service).catch(() => undefined);
    let stored: unknown;
    try { stored = existing?.credentials?.profiles ? JSON.parse(existing.credentials.profiles) : undefined; } catch { stored = undefined; }
    const count = Object.keys(profiles).length;
    if (sameJson(stored, profiles)) { items.push({ kind: "oauth", id: provider, provider, profiles: count, target, status: "already" }); continue; }
    if (!dryRun) await writeOAuthMirror(vault, provider, profiles);
    items.push({ kind: "oauth", id: provider, provider, profiles: count, target, status: dryRun ? (existing ? "would-update" : "would-move") : existing ? "updated" : "moved" });
  }
  if (!dryRun) await loadGatewayEnvSecrets(vault, env);
  return { dryRun, items, moved: items.filter((i) => i.status === "moved" || i.status === "updated").length };
}

async function writeOAuthMirror(vault: VaultStore, provider: string, profiles: Record<string, OAuthProfile>): Promise<void> {
  if (!Object.keys(profiles).length) {
    await vault.remove(OAUTH_VAULT_OWNER, provider).catch(() => false);
    return;
  }
  await vault.set(OAUTH_VAULT_OWNER, provider, {
    type: "custom", label: `${provider} OAuth sign-ins`, credentials: { profiles: JSON.stringify(profiles) },
    metadata: { source: "oauth-mirror", provider },
  } as never);
}

/**
 * The read path of "$gateways": each key fills its environment variable when the environment does
 * not set it (the vault's key wins over nothing; an explicit env value is left as it is). Returns
 * the variables filled.
 */
export async function loadGatewayEnvSecrets(vault: VaultStore, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const filled: string[] = [];
  let all: Record<string, { credentials?: Record<string, string> }> = {};
  try { all = await vault.getAllForAgent(GATEWAYS_VAULT_OWNER); } catch { return filled; }
  for (const entry of Object.values(all)) {
    const envVar = entry?.credentials?.envVar;
    const key = entry?.credentials?.apiKey;
    if (!envVar || !key || !/^[A-Z_][A-Z0-9_]{0,127}$/.test(envVar)) continue;
    if (env[envVar]?.trim()) continue;
    env[envVar] = key;
    filled.push(envVar);
  }
  return filled;
}

/** Sign-ins kept in "$oauth" but missing from auth-profiles.json go back into it. Returns the ids restored. */
export async function restoreOAuthProfiles(vault: VaultStore): Promise<string[]> {
  const restored: string[] = [];
  let all: Record<string, { credentials?: Record<string, string> }> = {};
  try { all = await vault.getAllForAgent(OAUTH_VAULT_OWNER); } catch { return restored; }
  const have = new Set((() => { try { return getAllProfiles().map((p) => p.id); } catch { return [] as string[]; } })());
  for (const entry of Object.values(all)) {
    let profiles: Record<string, OAuthProfile> = {};
    try { profiles = JSON.parse(entry?.credentials?.profiles ?? "{}"); } catch { continue; }
    for (const [id, profile] of Object.entries(profiles)) {
      if (have.has(id)) continue;
      try { saveProfile(id, profile); restored.push(id); } catch { /* invalid: skipped */ }
    }
  }
  return restored;
}

/**
 * Mirror every OAuth sign-in change into "$oauth" (only for providers already moved: a provider with
 * no "$oauth" entry keeps living in the file alone until the migration runs).
 */
export function startOAuthMirror(vault: () => VaultStore | undefined): void {
  setProfileMirror((provider) => {
    const v = vault();
    if (!v) return;
    void (async () => {
      const existing = await v.get(OAUTH_VAULT_OWNER, provider).catch(() => undefined);
      if (!existing) return;
      await writeOAuthMirror(v, provider, oauthByProvider().get(provider) ?? {});
    })().catch(() => undefined);
  });
}

/** At start: fill env variables from "$gateways", restore missing sign-ins from "$oauth", mirror changes. */
export async function initApplicationSecrets(vault: VaultStore | undefined): Promise<void> {
  if (!vault) return;
  await loadGatewayEnvSecrets(vault).catch(() => undefined);
  await restoreOAuthProfiles(vault).catch(() => undefined);
  startOAuthMirror(() => vault);
}
