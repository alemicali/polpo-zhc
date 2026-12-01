/**
 * SSH into a remote computer through the tailnet (settings.computers[].ssh, off by default).
 *
 * Remote computers already join Tailscale from inside their VM for the home egress
 * (tailnet-egress.ts). With ssh.enabled, the node turns on Tailscale SSH (`tailscale up --ssh` on
 * every join, `tailscale set --ssh` on a running node), so the owner can `ssh <user>@<node>` from his
 * tailnet devices: no public port, no key stored by Polpo (Tailscale authenticates the person by
 * their tailnet identity). Who may connect is decided by the tailnet policy's "ssh" rules: Polpo
 * shows the rule to add (src = ssh.allowed, dst = the nodes' tags), it cannot write the policy.
 *
 * A computer without an egress joins the tailnet only for SSH (same auth key, tags and node
 * name: settings.tailscale), started like the egress one: tailscaled in userspace networking, state
 * in memory (an ephemeral key: the node leaves when the VM goes away); turning SSH off then leaves
 * the tailnet. With an egress, turning SSH off only flips the setting (the egress keeps the node).
 *
 * Applied when the setting changes on a running machine and whenever the computer starts or
 * wakes (the started hook, ComputerManager.started): a hibernated or stopped machine gets it then.
 */
import type { PolpoSettings, VaultStore } from "@polpo-ai/core";
import {
  DEFAULT_TAILSCALE_TAGS, TAILSCALE_AUTH_KEY_NAMES, isRemoteComputer, tailnetEgressFor, tailnetHostname, tailscaleSettingsOf,
  type ComputerConfig,
} from "@polpo-ai/core/sandbox";
import { pickCredential, resolveVaultRef } from "@polpo-ai/core/vault-ref";
import { createSecretMasker } from "../vault/env-from-vault.js";
import {
  TAILNET_AUTH_KEY_FILE, TAILNET_DAEMON_COMMAND, TAILNET_FIND_BINARIES, TAILNET_INSTALL_COMMAND, TAILNET_LOGOUT_COMMAND,
  tailnetEgress, tailnetUpCommand, type TailnetHost,
} from "./tailnet-egress.js";

/** What a computer's SSH looks like now. */
export interface ComputerSshStatus {
  computerId: string;
  /** The setting (settings.computers[].ssh.enabled). */
  enabled: boolean;
  allowed: string[];
  /**
   * on: the node runs Tailscale SSH; off: it does not (or is not in the tailnet); machine-off: the
   * machine is not running (applied when it starts); unavailable: it cannot work here (why: error).
   */
  state: "on" | "off" | "machine-off" | "unavailable" | "error";
  /** The node's name in the tailnet (MagicDNS short name) and full DNS name. */
  node?: string;
  dnsName?: string;
  tailnetIp?: string;
  /** The user commands run as in the VM (the one to ssh as: tailscaled runs as that user). */
  user?: string;
  /** What to type on a tailnet device: `ssh <user>@<node>`. */
  command?: string;
  /** The tailnet policy rule that lets ssh.allowed in (Polpo cannot write the policy). */
  policyRule?: { action: "accept"; src: string[]; dst: string[]; users: string[] };
  /** Whether the node is in the tailnet for the egress too (turning SSH off keeps it there). */
  egress?: boolean;
  checkedAt: string;
  error?: string;
  note?: string;
}

/** Why SSH cannot be turned on for this computer (null: it can). */
export function computerSshProblem(computer: Pick<ComputerConfig, "id" | "kind" | "network">, settings: Pick<PolpoSettings, "tailscale"> | undefined): string | null {
  if (!isRemoteComputer(computer)) return `"${computer.id}" is this server: SSH into it the usual way`;
  if (!settings?.tailscale) return "SSH goes through Tailscale inside the computer's VM: set up settings.tailscale first (an auth key in the vault; see docs/residential-egress.md)";
  if (!tailscaleSettingsOf(settings)) return "settings.tailscale is not valid: fix it in Settings → Sandbox";
  if (computer.network?.mode === "deny") return `Computer "${computer.id}" has no network (network.mode "deny"): Tailscale in its VM cannot reach the tailnet`;
  return null;
}

/** The node name a computer has in the tailnet. */
export function computerNodeName(computerId: string, settings: Pick<PolpoSettings, "tailscale"> | undefined, instance?: string): string {
  return tailnetHostname(tailscaleSettingsOf(settings)?.hostnamePrefix, instance, computerId);
}

/** The policy rule to add to the tailnet's ACL "ssh" list. */
export function computerSshPolicyRule(computer: Pick<ComputerConfig, "ssh">, settings: Pick<PolpoSettings, "tailscale"> | undefined, user?: string): ComputerSshStatus["policyRule"] {
  const tags = tailscaleSettingsOf(settings)?.tags ?? [...DEFAULT_TAILSCALE_TAGS];
  const users = [...new Set([user, "root", "autogroup:nonroot"].filter((u): u is string => !!u))];
  return { action: "accept", src: computer.ssh?.allowed?.length ? computer.ssh.allowed : ["autogroup:admin"], dst: tags, users };
}

/** RunSSH, the node's state and names, and the VM user, in one command. */
export const SSH_INSPECT_COMMAND = TAILNET_FIND_BINARIES
  + `echo "user=$(id -un 2>/dev/null)"; `
  + `if [ -n "$TS" ] && [ -S "$SOCK" ] && alive "$D/tailscaled.pid"; then echo daemon=1; `
  + `if "$TS" --socket="$SOCK" debug prefs 2>/dev/null | grep -q '"RunSSH": *true'; then echo ssh=1; else echo ssh=0; fi; `
  + `echo ---status---; "$TS" --socket="$SOCK" status --json 2>/dev/null; else echo daemon=0; fi; true`;

/** Turn Tailscale SSH on or off on a running node. */
export function sshSetCommand(on: boolean): string {
  return TAILNET_FIND_BINARIES
    + `[ -n "$TS" ] && [ -S "$SOCK" ] || { echo "tailscaled is not running" >&2; exit 3; }; `
    + `"$TS" --socket="$SOCK" set --ssh=${on ? "true" : "false"} 2>&1 || exit 4`;
}

interface Inspected { user?: string; daemon: boolean; ssh: boolean; backend?: string; node?: string; dnsName?: string; ip?: string }

export function parseSshInspect(stdout: string): Inspected {
  const at = stdout.indexOf("---status---");
  const head = at >= 0 ? stdout.slice(0, at) : stdout;
  const user = /^user=(\S+)$/m.exec(head)?.[1];
  let status: { BackendState?: string; Self?: { HostName?: string; DNSName?: string; TailscaleIPs?: string[] } } | undefined;
  if (at >= 0) {
    const text = stdout.slice(at + "---status---".length).trim();
    try { status = text ? JSON.parse(text) : undefined; } catch { status = undefined; }
  }
  const dns = status?.Self?.DNSName?.replace(/\.$/, "");
  return {
    ...(user ? { user } : {}), daemon: /^daemon=1$/m.test(head), ssh: /^ssh=1$/m.test(head),
    ...(status?.BackendState ? { backend: status.BackendState } : {}),
    ...(dns ? { node: dns.split(".")[0], dnsName: dns } : status?.Self?.HostName ? { node: status.Self.HostName } : {}),
    ...(status?.Self?.TailscaleIPs?.[0] ? { ip: status.Self.TailscaleIPs[0] } : {}),
  };
}

export interface ComputerSshDeps {
  settings: PolpoSettings | undefined;
  instance?: string;
  vault?: VaultStore;
  now?: () => number;
}

function base(computer: ComputerConfig, d: ComputerSshDeps): Omit<ComputerSshStatus, "state" | "checkedAt"> {
  const egress = !!tailnetEgressFor(computer, d.settings, d.instance);
  return {
    computerId: computer.id, enabled: computer.ssh?.enabled === true, allowed: computer.ssh?.allowed ?? [],
    node: computerNodeName(computer.id, d.settings, d.instance), egress,
  };
}

function describe(computer: ComputerConfig, d: ComputerSshDeps, ins: Inspected, checkedAt: string): ComputerSshStatus {
  const b = base(computer, d);
  const node = ins.node ?? b.node;
  const on = ins.daemon && ins.ssh && ins.backend === "Running";
  const user = ins.user;
  const notes = [
    b.enabled && !on ? (ins.daemon ? "Tailscale runs in its VM but SSH is not on yet: save the setting again, or restart the computer" : "Tailscale is not running in its VM yet") : "",
    user && user !== "root" ? `tailscaled runs as ${user} (not root): SSH logs in only as ${user}` : "",
  ].filter(Boolean);
  return {
    ...b, node, ...(ins.dnsName ? { dnsName: ins.dnsName } : {}), ...(ins.ip ? { tailnetIp: ins.ip } : {}), ...(user ? { user } : {}),
    state: on ? "on" : "off",
    ...(on && user ? { command: `ssh ${user}@${node}` } : {}),
    policyRule: computerSshPolicyRule(computer, d.settings, user),
    checkedAt,
    ...(notes.length ? { note: notes.join(". ") } : {}),
  };
}

/** Look at a running machine (never starts anything). */
export async function inspectComputerSsh(host: TailnetHost, computer: ComputerConfig, d: ComputerSshDeps): Promise<ComputerSshStatus> {
  const checkedAt = new Date((d.now ?? Date.now)()).toISOString();
  const problem = computerSshProblem(computer, d.settings);
  if (problem) return { ...base(computer, d), state: "unavailable", checkedAt, error: problem };
  try {
    const r = await host.exec(SSH_INSPECT_COMMAND, { timeoutMs: 30_000 });
    return describe(computer, d, parseSshInspect(r.stdout), checkedAt);
  } catch (err) {
    return { ...base(computer, d), state: "error", checkedAt, error: (err as Error).message };
  }
}

/**
 * Apply the setting on a running machine: on → the node is in the tailnet (joined with --ssh, or
 * `tailscale set --ssh=true` when it already is); off → `set --ssh=false`, and a node that was in
 * the tailnet only for SSH leaves it. Never throws: the status says what happened.
 */
export async function applyComputerSsh(host: TailnetHost, computer: ComputerConfig, d: ComputerSshDeps): Promise<ComputerSshStatus> {
  const checkedAt = new Date((d.now ?? Date.now)()).toISOString();
  const enabled = computer.ssh?.enabled === true;
  const problem = enabled ? computerSshProblem(computer, d.settings) : null;
  if (problem) return { ...base(computer, d), state: "unavailable", checkedAt, error: problem };
  let key: string | undefined;
  const mask = (t: string) => (key ? createSecretMasker([key])(t) : t);
  const why = (r: { exitCode: number; stdout: string; stderr: string }) => mask((r.stderr || r.stdout).trim().slice(-400)) || `exit ${r.exitCode}`;
  const fail = (error: string): ComputerSshStatus => ({ ...base(computer, d), state: "error", checkedAt, error });
  try {
    const egress = tailnetEgressFor(computer, d.settings, d.instance);
    let ins = parseSshInspect((await host.exec(SSH_INSPECT_COMMAND, { timeoutMs: 30_000 })).stdout);
    if (!enabled) {
      if (ins.daemon && ins.ssh) {
        const r = await host.exec(sshSetCommand(false), { timeoutMs: 30_000 });
        if (r.exitCode !== 0) return fail(`Tailscale SSH could not be turned off: ${why(r)}`);
      }
      // in the tailnet only for SSH: it leaves (the egress keeps its node)
      if (!egress && ins.daemon) {
        await host.exec(TAILNET_LOGOUT_COMMAND, { timeoutMs: 30_000 }).catch(() => undefined);
        tailnetEgress.invalidate(computer.id);
      }
      ins = parseSshInspect((await host.exec(SSH_INSPECT_COMMAND, { timeoutMs: 30_000 })).stdout);
      return describe(computer, d, ins, checkedAt);
    }
    if (egress) {
      // the egress runtime joins (with --ssh: the ref carries it) or finds the node up
      const st = await tailnetEgress.ensure(host, egress.tailnet);
      if (st.tailnet !== "up" && st.error) return fail(`The tailnet is not up: ${st.error}`);
      ins = parseSshInspect((await host.exec(SSH_INSPECT_COMMAND, { timeoutMs: 30_000 })).stdout);
    } else if (!ins.daemon || ins.backend !== "Running") {
      const ts = tailscaleSettingsOf(d.settings)!;
      if (!/^bin=1$/m.test((await host.exec(`${TAILNET_FIND_BINARIES}if [ -n "$TS" ] && [ -n "$TSD" ]; then echo bin=1; fi`, { timeoutMs: 15_000 })).stdout)) {
        const r = await host.exec(TAILNET_INSTALL_COMMAND, { timeoutMs: 240_000 });
        if (r.exitCode !== 0) return fail(`Tailscale could not be installed in the VM: ${why(r)}`);
      }
      const daemon = await host.exec(TAILNET_DAEMON_COMMAND, { timeoutMs: 30_000 });
      if (daemon.exitCode !== 0) return fail(`tailscaled could not start: ${why(daemon)}`);
      key = pickCredential(await resolveVaultRef(d.vault, ts.authKey), TAILSCALE_AUTH_KEY_NAMES);
      if (!key) return fail(`No Tailscale auth key in the vault entry ${ts.authKey.owner} / ${ts.authKey.service} (settings.tailscale.authKey)`);
      const hostname = computerNodeName(computer.id, d.settings, d.instance);
      let failed: string | undefined;
      try {
        await host.writeFile(TAILNET_AUTH_KEY_FILE, new TextEncoder().encode(key));
        const r = await host.exec(tailnetUpCommand(hostname, ts.tags ?? [...DEFAULT_TAILSCALE_TAGS], true), { timeoutMs: 90_000 });
        if (r.exitCode !== 0) failed = `tailscale up failed: ${why(r)}`;
      } finally {
        await host.exec(`rm -f ${TAILNET_AUTH_KEY_FILE}`, { timeoutMs: 15_000 }).catch(() => undefined);
      }
      if (failed) return fail(`${failed} (check the auth key: reusable, not expired, allowed to use the tags)`);
      ins = parseSshInspect((await host.exec(SSH_INSPECT_COMMAND, { timeoutMs: 30_000 })).stdout);
    }
    if (!ins.ssh) {
      const r = await host.exec(sshSetCommand(true), { timeoutMs: 30_000 });
      if (r.exitCode !== 0) {
        return { ...base(computer, d), state: "unavailable", checkedAt, error: `Tailscale SSH could not be turned on in this VM: ${why(r)}` };
      }
      ins = parseSshInspect((await host.exec(SSH_INSPECT_COMMAND, { timeoutMs: 30_000 })).stdout);
    }
    return describe(computer, d, ins, checkedAt);
  } catch (err) {
    return fail(mask((err as Error).message ?? String(err)));
  }
}

// ── The started hook ─────────────────────────────────────────────────

let started: { deps: () => ComputerSshDeps; onResult?: (computer: ComputerConfig, status: ComputerSshStatus) => void } | undefined;

/** Called once by the server: settings, instance and vault for the started hook, and where results go (the computer's activity). */
export function configureComputerSsh(o: typeof started): void {
  started = o;
}

/**
 * A computer started, resumed or woke: SSH on is applied again in the background (a node that
 * joined for the egress has it from `up --ssh`; one that joins only for SSH joins now).
 */
export function onComputerSshStarted(computer: ComputerConfig, host: TailnetHost): void {
  if (!started || computer.ssh?.enabled !== true) return;
  const deps = started.deps();
  void applyComputerSsh(host, computer, deps)
    .then((status) => started?.onResult?.(computer, status))
    .catch(() => undefined);
}
