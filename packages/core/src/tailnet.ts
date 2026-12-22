/**
 * Tailscale inside remote computers (settings.tailscale): a remote computer (Daytona, E2B) joins
 * the tailnet from inside its VM so its browser can go out through a proxy that only the tailnet
 * reaches (settings.egressProxies, e.g. "home" = socks5://100.101.55.7:1080 on a machine at home).
 *
 * The auth key is never in the settings: they hold a vault reference (owner + service), as the
 * remote providers' API keys do. The key should be ephemeral (the node disappears when the VM
 * goes away), reusable (every computer and every restart uses it), pre-approved and tagged
 * (tag:polpo-sandbox by default), so an ACL can let sandboxes reach the proxy port and nothing else.
 * An auth key expires after at most 90 days; an OAuth client secret (tskey-client-…, scope Auth
 * Keys: write, same tag) in its place does not: the server makes a single-use key with it for each
 * join (src/sandbox/tailscale-auth.ts), and the secret never reaches a computer.
 *
 * The rules shared by the config file, the API and the agents' tools live here; the runtime in the
 * VM is src/sandbox/tailnet-egress.ts.
 */
import { normalizeVaultRef, type VaultRef } from "./vault-ref.js";

export interface TailscaleSettings {
  /** Vault entry holding the auth key or the OAuth client secret (any of authKey, auth_key, key, token). */
  authKey: VaultRef;
  /** Tags the sandbox nodes advertise (the auth key must be allowed to use them). Default ["tag:polpo-sandbox"]. */
  tags?: string[];
  /** Node names: `<hostnamePrefix>-<instance>-<computer>`. Default "polpo-sbx". */
  hostnamePrefix?: string;
}

export const DEFAULT_TAILSCALE_TAGS: readonly string[] = ["tag:polpo-sandbox"];
export const DEFAULT_TAILSCALE_HOSTNAME_PREFIX = "polpo-sbx";
/** Names an auth key may have in its vault entry. */
export const TAILSCALE_AUTH_KEY_NAMES = ["authKey", "auth_key", "authkey", "key", "token", "apiKey", "secret"];

const TAG = /^tag:[a-z0-9][a-z0-9-]{0,62}$/i;
const PREFIX = /^[a-z0-9][a-z0-9-]{0,29}$/;

/** settings.tailscale from raw input (config file or API), or an error naming the field. */
export function parseTailscaleSettings(raw: unknown): TailscaleSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("settings.tailscale must be an object { authKey: { owner, service }, tags?, hostnamePrefix? }");
  const r = raw as Record<string, unknown>;
  if (typeof r.authKey === "string") {
    throw new Error("settings.tailscale.authKey must be a vault reference { owner, service }, never the key itself: store the key in an agent's vault and point to that entry");
  }
  const authKey = normalizeVaultRef(r.authKey);
  if (!authKey) throw new Error("settings.tailscale.authKey must be a vault reference { owner: <agent>, service: <entry> } (the entry holds the auth key)");
  const out: TailscaleSettings = { authKey };
  if (r.tags !== undefined && r.tags !== null) {
    if (!Array.isArray(r.tags) || r.tags.some((t) => typeof t !== "string" || !TAG.test(t.trim()))) {
      throw new Error("settings.tailscale.tags must be a list of tags like \"tag:polpo-sandbox\"");
    }
    const tags = [...new Set((r.tags as string[]).map((t) => t.trim().toLowerCase()))];
    if (tags.length) out.tags = tags;
  }
  if (r.hostnamePrefix !== undefined && r.hostnamePrefix !== null && r.hostnamePrefix !== "") {
    const prefix = typeof r.hostnamePrefix === "string" ? r.hostnamePrefix.trim().toLowerCase() : "";
    if (!PREFIX.test(prefix)) throw new Error("settings.tailscale.hostnamePrefix must be lowercase letters, digits and - (up to 30), e.g. \"polpo-sbx\"");
    out.hostnamePrefix = prefix;
  }
  return out;
}

/** The parsed settings, or undefined when absent or malformed (runtime paths never throw on them). */
export function tailscaleSettingsOf(settings: { tailscale?: unknown } | undefined): TailscaleSettings | undefined {
  if (!settings?.tailscale) return undefined;
  try { return parseTailscaleSettings(settings.tailscale); } catch { return undefined; }
}

/** 100.64.0.0/10: the addresses Tailscale gives its nodes. */
export function isTailnetIPv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number) as [number, number, number, number];
  if ([a, b, c, d].some((n) => n > 255)) return false;
  return a === 100 && b >= 64 && b <= 127;
}

/**
 * A host only the tailnet reaches: a Tailscale address (100.64.0.0/10) or a MagicDNS name (a
 * machine name such as "ahp0", or "<machine>.<tailnet>.ts.net").
 */
export function isTailnetHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, "");
  if (isTailnetIPv4(h)) return true;
  if (/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(h) && !/^\d+$/.test(h) && h !== "localhost") return true;
  return /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/.test(h);
}

/** Host and port of a proxy URL (socks default 1080, http 8080). */
export function proxyEndpoint(url: string): { scheme: string; host: string; port: number } | undefined {
  try {
    const u = new URL(url);
    const scheme = u.protocol.replace(/:$/, "");
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (!host) return undefined;
    return { scheme, host, port: Number(u.port) || (scheme.startsWith("socks") ? 1080 : 8080) };
  } catch {
    return undefined;
  }
}

/**
 * Why a remote computer cannot go out through this proxy (null: it can): Tailscale must be set up
 * (settings.tailscale), and the proxy must be a SOCKS5 proxy on a tailnet address.
 */
export function remoteEgressProblem(proxyName: string, proxyUrl: string | undefined, settings: { tailscale?: unknown } | undefined): string | null {
  if (!proxyUrl) return `There is no egress proxy "${proxyName}" (settings.egressProxies)`;
  if (!settings?.tailscale) {
    return `A remote computer reaches the "${proxyName}" proxy through Tailscale inside its VM: set up settings.tailscale first `
      + "(an auth key in the vault: ephemeral, reusable, tagged tag:polpo-sandbox; see docs/residential-egress.md)";
  }
  try { parseTailscaleSettings(settings.tailscale); } catch (err) { return (err as Error).message; }
  const ep = proxyEndpoint(proxyUrl);
  if (!ep) return `The "${proxyName}" proxy URL cannot be read: ${proxyUrl}`;
  if (ep.scheme !== "socks5" && ep.scheme !== "socks5h") {
    return `The "${proxyName}" proxy is ${ep.scheme}: remote computers go out through SOCKS5 proxies only for now (socks5://<tailnet address>:<port>)`;
  }
  if (!isTailnetHost(ep.host)) {
    return `The "${proxyName}" proxy (${ep.host}) is not a tailnet address: remote computers reach only Tailscale addresses (100.64.0.0/10) or MagicDNS names through their tailnet`;
  }
  return null;
}

/** A remote computer's tailnet egress, as a run carries it (no secret: the key's vault reference). */
export interface TailnetEgressRef {
  computerId: string;
  /** Node name in the tailnet: `<prefix>-<instance>-<computer>`. */
  hostname: string;
  tags: string[];
  authKey: VaultRef;
  /** The proxy behind the tailnet. */
  proxyHost: string;
  proxyPort: number;
  /** Tailscale SSH is on for this node (settings.computers[].ssh.enabled): every `tailscale up` keeps it. */
  ssh?: boolean;
  /**
   * "full": all the machine's traffic goes out through the proxy (a TUN device + tun2socks in the
   * VM, src/sandbox/egress-tunnel.ts). Absent: only the browser does.
   */
  mode?: "full";
  /** What happens while the proxy does not answer (absent: "direct", the browser-only default). */
  failurePolicy?: EgressFailurePolicy;
  /**
   * Full mode only (settings.computers[].egressDirect): destinations that go out directly from the
   * provider's address, never through the proxy (hostnames, or "*.example.com"). Absent: none.
   */
  direct?: string[];
}

/** Most entries in a computer's egressDirect. */
export const EGRESS_DIRECT_MAX = 50;

/**
 * One egressDirect entry, normalised (lowercase, no trailing dot): a hostname ("sitoinchat.it",
 * "api.sitoinchat.it") or a domain suffix ("*.sitoinchat.it"; ".sitoinchat.it" is read as that).
 * At least two labels, letters / digits / "-" only: no IP address, port, path or scheme.
 * undefined: not a hostname or suffix.
 */
export function normalizeEgressDirectEntry(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let s = raw.trim().toLowerCase().replace(/\.$/, "");
  let wild = false;
  if (s.startsWith("*.")) { wild = true; s = s.slice(2); } else if (s.startsWith(".")) { wild = true; s = s.slice(1); }
  if (!s || s.length > 253) return undefined;
  const labels = s.split(".");
  if (labels.length < 2) return undefined;
  if (!labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return undefined;
  // a dotted quad is an address, not a hostname
  if (/^\d+$/.test(labels[labels.length - 1]!)) return undefined;
  return wild ? `*.${s}` : s;
}

/**
 * A computer's egressDirect, validated: the normalised entries without duplicates, or a message
 * saying what is wrong. Empty input: an empty list.
 */
export function parseEgressDirect(raw: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "must be a list of hostnames or domain suffixes, e.g. [\"sitoinchat.it\", \"*.sitoinchat.it\"]" };
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && !entry.trim()) continue;
    const n = normalizeEgressDirectEntry(entry);
    if (!n) return { ok: false, error: `"${String(entry).slice(0, 80)}" is not a hostname or domain suffix (e.g. "sitoinchat.it" or "*.sitoinchat.it"; no address, port, path or scheme)` };
    if (!out.includes(n)) out.push(n);
  }
  if (out.length > EGRESS_DIRECT_MAX) return { ok: false, error: `has ${out.length} entries: at most ${EGRESS_DIRECT_MAX}` };
  return { ok: true, value: out };
}

/**
 * The NO_PROXY entries for egressDirect: "*.example.com" becomes ".example.com" (its subdomains),
 * a hostname stays as it is (curl, wget, git and Python also match its subdomains).
 */
export function egressDirectNoProxy(direct: ReadonlyArray<string> | undefined): string[] {
  return (direct ?? []).map((d) => (d.startsWith("*.") ? d.slice(1) : d));
}

/**
 * What goes out through a remote computer's egress proxy (settings.computers[].egressMode):
 *   - "browser" (default): only its agents' browsers (socks5://127.0.0.1:1081 in the VM);
 *   - "full": everything on the machine (harnesses, shell, git, npm, scripts, the browser),
 *     transparently, through a TUN device and tun2socks.
 */
export type EgressMode = "browser" | "full";
export const EGRESS_MODES: readonly EgressMode[] = ["browser", "full"];

/**
 * What a remote computer does while its egress proxy does not answer
 * (settings.computers[].egressFailurePolicy, default settings.egressFailurePolicy):
 *   - "block": fail closed: nothing goes out (only the tailnet, DNS and the provider's control
 *     traffic) until the proxy answers again; the browser does not run;
 *   - "direct": out from the provider's own address until the proxy answers again (a browser
 *     profile signed in through the proxy still pauses);
 *   - "pause": like "block", and the tasks running on (or pinned to) the computer are paused,
 *     then resumed when the proxy answers again.
 * Default: "block" for egressMode "full", "direct" for "browser" (as before).
 */
export type EgressFailurePolicy = "block" | "direct" | "pause";
export const EGRESS_FAILURE_POLICIES: readonly EgressFailurePolicy[] = ["block", "direct", "pause"];

export function isEgressFailurePolicy(v: unknown): v is EgressFailurePolicy {
  return typeof v === "string" && (EGRESS_FAILURE_POLICIES as readonly string[]).includes(v);
}

/** A computer's egress mode ("browser" when it sets none). */
export function computerEgressMode(c: { egressMode?: EgressMode } | undefined): EgressMode {
  return c?.egressMode === "full" ? "full" : "browser";
}

/**
 * The failure policy that applies to a computer: its own, else settings.egressFailurePolicy,
 * else "block" in full mode and "direct" in browser mode.
 */
export function effectiveEgressFailurePolicy(
  c: { egressMode?: EgressMode; egressFailurePolicy?: EgressFailurePolicy } | undefined,
  settings: { egressFailurePolicy?: unknown } | undefined,
): EgressFailurePolicy {
  if (isEgressFailurePolicy(c?.egressFailurePolicy)) return c!.egressFailurePolicy!;
  if (isEgressFailurePolicy(settings?.egressFailurePolicy)) return settings!.egressFailurePolicy as EgressFailurePolicy;
  return computerEgressMode(c) === "full" ? "block" : "direct";
}

/** A DNS label from free text: lowercase letters, digits and -. */
function label(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** `<prefix>-<instance>-<computer>`, at most 63 characters (the computer id is kept whole). */
export function tailnetHostname(prefix: string | undefined, instance: string | undefined, computerId: string): string {
  const head = label(prefix || DEFAULT_TAILSCALE_HOSTNAME_PREFIX) || DEFAULT_TAILSCALE_HOSTNAME_PREFIX;
  const id = label(computerId).slice(0, 40);
  const room = 63 - head.length - id.length - 2;
  const inst = room > 0 ? label(instance ?? "").slice(0, room).replace(/-+$/, "") : "";
  return [head, inst, id].filter(Boolean).join("-");
}

/**
 * The tailnet egress of a remote computer with `egress`, or undefined (host computer, no egress,
 * Tailscale not set up, or a proxy remote computers cannot use: see remoteEgressProblem).
 */
export function tailnetEgressFor(
  computer: { id: string; kind: string; egress?: string; ssh?: { enabled?: boolean }; egressMode?: EgressMode; egressFailurePolicy?: EgressFailurePolicy; egressDirect?: string[] } | undefined,
  settings: { tailscale?: unknown; egressProxies?: Record<string, string>; egressFailurePolicy?: unknown } | undefined,
  instance?: string,
): { name: string; url: string; tailnet: TailnetEgressRef } | undefined {
  if (!computer?.egress || (computer.kind !== "daytona" && computer.kind !== "e2b" && computer.kind !== "ssh")) return undefined;
  const url = settings?.egressProxies?.[computer.egress];
  if (remoteEgressProblem(computer.egress, url, settings)) return undefined;
  const ts = parseTailscaleSettings(settings!.tailscale);
  const ep = proxyEndpoint(url!)!;
  const full = computerEgressMode(computer) === "full";
  const policy = effectiveEgressFailurePolicy(computer, settings);
  return {
    name: computer.egress,
    url: url!,
    tailnet: {
      computerId: computer.id,
      hostname: tailnetHostname(ts.hostnamePrefix, instance, computer.id),
      tags: ts.tags ?? [...DEFAULT_TAILSCALE_TAGS],
      authKey: ts.authKey,
      proxyHost: ep.host,
      proxyPort: ep.port,
      ...(computer.ssh?.enabled === true ? { ssh: true } : {}),
      // browser mode with the "direct" default: the reference stays as it was before egress modes
      ...(full ? { mode: "full" as const } : {}),
      ...(full || policy !== "direct" ? { failurePolicy: policy } : {}),
      // only the full tunnel routes anything else: in browser mode egressDirect is kept, unused
      ...(full && computer.egressDirect?.length ? { direct: [...computer.egressDirect] } : {}),
    },
  };
}
