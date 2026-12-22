/**
 * The key a remote computer joins the tailnet with, from the vault entry of settings.tailscale.authKey:
 *   - an auth key (tskey-auth-…): used as it is; Tailscale expires it after at most 90 days;
 *   - an OAuth client secret (tskey-client-…, scope Auth Keys: write, with the nodes' tags): it does
 *     not expire. It never leaves the server: each join gets its own auth key, minted here, single
 *     use, ephemeral, pre-approved, tagged and valid for a few minutes. (`tailscale up` could take the
 *     secret itself, but then every computer would hold a credential that mints keys, and its CLI
 *     would have to reach Tailscale's API from a machine whose egress is blocked until it joined.)
 */
import type { VaultStore } from "@polpo-ai/core";
import { DEFAULT_TAILSCALE_TAGS, TAILSCALE_AUTH_KEY_NAMES } from "@polpo-ai/core/sandbox";
import { pickCredential, resolveVaultRef, type VaultRef } from "@polpo-ai/core/vault-ref";

export const TAILSCALE_API_URL = "https://api.tailscale.com/api/v2";
export const TAILSCALE_MINTED_KEY_TTL_SECONDS = 600;
const TIMEOUT_MS = 20_000;

export function isTailscaleOAuthSecret(value: string): boolean {
  return value.startsWith("tskey-client-");
}

async function call(path: string, init: RequestInit, what: string): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(`${TAILSCALE_API_URL}${path}`, { ...init, method: "POST", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new Error(`Tailscale's API did not answer (${what}): ${(err as Error).name === "TimeoutError" ? "timeout" : "network error"}`);
  }
  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) {
    const reason = typeof body.message === "string" ? `: ${body.message.slice(0, 200)}` : "";
    throw new Error(`Tailscale refused ${what} (HTTP ${res.status})${reason}`);
  }
  return body;
}

/** A single-use, ephemeral, pre-approved, tagged auth key made with an OAuth client secret. */
export async function mintTailscaleAuthKey(secret: string, tags: readonly string[], hostname?: string): Promise<string> {
  // the CLI's form "tskey-client-…?ephemeral=…" is accepted: the options are fixed here
  const clientSecret = secret.split("?")[0]!;
  const token = await call("/oauth/token", {
    // the secret identifies the client: Tailscale does not read client_id
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: "polpo", client_secret: clientSecret }),
  }, "the OAuth client secret (revoked?)");
  if (typeof token.access_token !== "string" || !token.access_token) throw new Error("Tailscale returned no access token for the OAuth client secret");
  const made = await call("/tailnet/-/keys", {
    headers: { authorization: `Bearer ${token.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({
      // letters, digits, spaces and hyphens only, at most 50 characters
      description: `polpo ${hostname ?? "computer"}`.replace(/[^A-Za-z0-9 -]/g, "-").slice(0, 50),
      expirySeconds: TAILSCALE_MINTED_KEY_TTL_SECONDS,
      capabilities: { devices: { create: { reusable: false, ephemeral: true, preauthorized: true, tags: tags.length ? [...tags] : [...DEFAULT_TAILSCALE_TAGS] } } },
    }),
  }, `a new auth key (the OAuth client needs the scope Auth Keys: write with ${tags.join(", ") || DEFAULT_TAILSCALE_TAGS.join(", ")})`);
  if (typeof made.key !== "string" || !made.key) throw new Error("Tailscale returned no auth key");
  return made.key;
}

/**
 * The key for one `tailscale up`: the vault's auth key, or one minted now with its OAuth client
 * secret. Undefined without a value in the vault; throws (never naming the secret) when Tailscale refuses.
 */
export async function tailscaleJoinKey(store: VaultStore | undefined, ref: VaultRef, tags: readonly string[], hostname?: string): Promise<string | undefined> {
  const value = pickCredential(await resolveVaultRef(store, ref), TAILSCALE_AUTH_KEY_NAMES)?.trim();
  if (!value) return undefined;
  return isTailscaleOAuthSecret(value) ? mintTailscaleAuthKey(value, tags, hostname) : value;
}
