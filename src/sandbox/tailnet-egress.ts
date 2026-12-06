/**
 * Tailscale inside a remote computer (Daytona v0/v2, E2B), so the browser there goes out through
 * a proxy that only the tailnet reaches (settings.egressProxies, e.g. "home" =
 * socks5://100.101.55.7:1080 on a machine at home). Settings and rules: packages/core/src/tailnet.ts.
 *
 * In the VM, everything lives in TAILNET_DIR (0700, /tmp: nothing survives a delete):
 *   - tailscale + tailscaled: in the runner images (scripts/build-sandbox-images.mjs); otherwise a
 *     pinned release is downloaded and its SHA-256 checked;
 *   - tailscaled in userspace networking (no TUN, no root), its SOCKS5 server on 127.0.0.1:1055,
 *     state in memory (with an ephemeral key the node leaves the tailnet when the VM goes away);
 *   - `tailscale up` with the auth key from a 0600 file uploaded through the provider's file API
 *     (never on a command line, never in a log), deleted right after; hostname
 *     `<prefix>-<instance>-<computer>`, the settings' tags, --accept-dns=false;
 *   - a small forwarder on 127.0.0.1:1081: each connection opens a SOCKS5 CONNECT to the proxy
 *     through tailscaled's SOCKS5 server and then pipes bytes, so 1081 behaves as the proxy itself
 *     and the browser runs with `--proxy socks5://127.0.0.1:1081`.
 *
 * ensure() is idempotent: it looks at what runs (one command when all is up), starts only what is
 * missing (after a resume or a container restart the daemons may be gone), and checks the proxy
 * answers end to end through the tailnet. A stale node is restarted and joins again: a tailscaled
 * still alive after a start or resume (it came back from a memory snapshot, with an ephemeral node
 * the tailnet has likely removed), or one that says "Running" while the proxy does not answer and
 * it is offline / has no network map / cannot reach the coordination server. The result is cached
 * briefly per computer. When the proxy is not reachable the browser behaves as on the server
 * (browser-egress.ts): directly from the VM, except a profile signed in through the proxy, which
 * pauses (or, with a failure policy "block" / "pause" on the computer, it does not run).
 *
 * A computer with egressMode "full" (the reference's mode) also gets the full tunnel after every
 * check (egress-tunnel.ts): all its traffic through the proxy while it answers, and, while it does
 * not, its failure policy: blocked ("block", "pause") or direct ("direct"). The status's `tunnel`
 * says which. A tailscaled (re)started while the tunnel is there joins its direct cgroup at once.
 * The computer's direct destinations (egressDirect, ref.direct) are sent to the VM's tunnel.sh on
 * every check (`direct`): resolved there and routed outside the tunnel, active or blocked.
 */
import { FREE_DAEMON_FN, FREE_PORT_FN } from "./port-strays.js";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { VaultStore } from "@polpo-ai/core";
import { TAILSCALE_AUTH_KEY_NAMES, egressDirectNoProxy, type EgressMode, type TailnetEgressRef } from "@polpo-ai/core/sandbox";
import {
  blockKeepsExemption, EGRESS_FETCH_FN, EGRESS_IP_URL, EGRESS_NET_USER, EGRESS_TUNNEL_INSTALL_COMMAND, EGRESS_TUNNEL_SCRIPT, EGRESS_TUNNEL_SCRIPT_FILE, EGRESS_TUNNEL_SCRIPT_VERSION,
  EGRESS_TUNNEL_TABLE, EGRESS_VERIFY_TTL_MS, desiredTunnel, egressTunnelCommand, observedTunnelState, parseDirectSync, parseEgressProbe, parseExitIps,
  parseTunnelInspection, refFailurePolicy, tunnelHealthy, tunnelNeedsExempt, tunnelNeedsTailnetRestart, tunnelPresent,
  type EgressTunnelStatus, type TunnelInspection,
} from "./egress-tunnel.js";
import { pickCredential, resolveVaultRef } from "@polpo-ai/core/vault-ref";
import { createSecretMasker } from "../vault/env-from-vault.js";

/** Pinned Tailscale release for VMs without it (the runner images install the same one). */
export const TAILSCALE_VERSION = "1.104.7";
/** SHA-256 of tailscale_<version>_<arch>.tgz from pkgs.tailscale.com/stable. */
export const TAILSCALE_SHA256: Readonly<Record<"amd64" | "arm64", string>> = {
  amd64: "e56693ff74a64f2591b7e819c280635a100aae1ddfb0ef058fcd052b7cd8d16c",
  arm64: "d6bed2720310b328b861f943d7b4016c5358a9bad60575eb51e8143b79068484",
};
export const TAILNET_DIR = "/tmp/polpo-tailnet";
export const TAILNET_SOCKET = `${TAILNET_DIR}/tailscaled.sock`;
export const TAILNET_AUTH_KEY_FILE = `${TAILNET_DIR}/authkey`;
export const TAILNET_FORWARDER_FILE = `${TAILNET_DIR}/forwarder.mjs`;
/** tailscaled's own SOCKS5 server (any tailnet destination). */
export const TAILNET_SOCKS_PORT = 1055;
/** The forwarder: behaves as the egress proxy. */
export const TAILNET_FORWARD_PORT = 1081;
/** The full tunnel's direct cgroup (egress-tunnel.ts: net_cls, classid 0x00770001). */
export const TAILNET_DIRECT_CGROUP = "/sys/fs/cgroup/net_cls/polpo-direct";
/** What the browser in the VM is started with when it goes out through the tailnet. */
export const TAILNET_BROWSER_PROXY = `socks5://127.0.0.1:${TAILNET_FORWARD_PORT}`;
/** The same forwarder for commands (socks5h: names are resolved at the proxy, as the browser's are). */
export const TAILNET_COMMAND_PROXY = `socks5h://127.0.0.1:${TAILNET_FORWARD_PORT}`;

/**
 * The environment that sends a VM's commands through the tailnet forwarder (sandbox.egressScope
 * "all"): HTTP_PROXY, HTTPS_PROXY and ALL_PROXY (both cases) at the forwarder, and NO_PROXY for
 * this machine and `direct` hosts (the model relay, the model's API: model calls never go out
 * through a person's home connection), plus the computer's egressDirect (egressDirectNoProxy:
 * "*.x" as ".x"). Programs that honour these variables (curl, wget, git, pip, Python requests with
 * SOCKS support…) go out through the proxy; others go out directly.
 */
export function tailnetCommandProxyEnv(direct: ReadonlyArray<string | undefined> = [], egressDirect?: ReadonlyArray<string>): Record<string, string> {
  const noProxy = [...new Set(["localhost", "127.0.0.1", "::1", ...[...direct, ...egressDirectNoProxy(egressDirect)].filter((h): h is string => !!h && /^[A-Za-z0-9.:_-]+$/.test(h))])].join(",");
  const env: Record<string, string> = {};
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    env[k] = TAILNET_COMMAND_PROXY;
    env[k.toLowerCase()] = TAILNET_COMMAND_PROXY;
  }
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
  return env;
}
/** How long a check of a computer's tailnet is trusted. */
export const TAILNET_STATUS_TTL_MS = 30_000;
/**
 * How long a healthy check recorded by another process (the shared state file: the server, an
 * earlier task run) is trusted. Task runs are separate processes: without it each run's first
 * browser call looked at the tailnet again from scratch.
 */
export const TAILNET_SHARED_TTL_MS = 120_000;
/** The shared state file, under the project's .polpo directory. */
export const TAILNET_STATE_FILE = "tailnet-egress.json";
/** Without a network map from the coordination server for longer than this, a node is stale. */
export const TAILNET_NETMAP_STALE_MS = 10 * 60_000;

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Where the binaries are: the image's (PATH), else the downloaded ones. With the full tunnel's uid
 * exemption (TAILNET_DIR/netuser, written by tunnel.sh where the net_cls classid does not reach
 * the sockets: E2B), tailscaled runs as that system user (ASNU), the CLI runs as root (TSC: root
 * is always tailscaled's admin) and tailscaled is stopped as root (KILLTS). alive() also counts a
 * process of another user (kill -0 says EPERM there).
 */
export const TAILNET_FIND_BINARIES =
  `D=${TAILNET_DIR}; SOCK=${TAILNET_SOCKET}; `
  + `TS=$(command -v tailscale 2>/dev/null || { [ -x "$D/bin/tailscale" ] && echo "$D/bin/tailscale"; }); `
  + `TSD=$(command -v tailscaled 2>/dev/null || { [ -x "$D/bin/tailscaled" ] && echo "$D/bin/tailscaled"; }); `
  + `alive() { [ -f "$1" ] && _p=$(cat "$1" 2>/dev/null) && [ -n "$_p" ] && { kill -0 "$_p" 2>/dev/null || [ -d "/proc/$_p" ]; }; }; `
  + `NU=$(cat "$D/netuser" 2>/dev/null); ROOT=""; [ "$(id -u)" = 0 ] || ROOT="sudo -n"; TSC="$TS"; KILLTS=kill; ASNU=""; `
  + `if [ -n "$NU" ] && id -u "$NU" >/dev/null 2>&1; then TSC="$ROOT $TS"; KILLTS="$ROOT kill"; `
  + `if [ -z "$ROOT" ] && command -v runuser >/dev/null 2>&1; then ASNU="runuser -u $NU --"; elif [ -z "$ROOT" ]; then ASNU="setpriv --reuid=$(id -u "$NU") --regid=$(id -g "$NU") --clear-groups --"; else ASNU="sudo -n -u $NU --"; fi; `
  + `else NU=""; fi; `;

/**
 * What runs now, and (when everything does) whether the proxy answers. Two end-to-end probes, each
 * a SOCKS5 greeting answered by the proxy itself at home:
 *   - probe: through the forwarder on 127.0.0.1:1081 (it relays the greeting only once tailscaled
 *     connected it to the proxy, so a forwarder that merely listens does not pass);
 *   - tunnel: straight through tailscaled's SOCKS5 server on 127.0.0.1:1055 to the proxy
 *     (fwd.target), without the forwarder: tells a broken forwarder from a broken tailnet.
 * fwdv2: whether the VM's forwarder.mjs knows the tunnel probe (an older one is rewritten).
 */
export const TAILNET_INSPECT_COMMAND = TAILNET_FIND_BINARIES
  + `if [ -n "$TS" ] && [ -n "$TSD" ]; then echo bin=1; else echo bin=0; fi; `
  + `if alive "$D/tailscaled.pid" && [ -S "$SOCK" ]; then echo daemon=1; else echo daemon=0; fi; `
  + `if alive "$D/fwd.pid"; then echo forwarder=1; else echo forwarder=0; fi; `
  + `T=$(cat "$D/fwd.target" 2>/dev/null); echo "target=$T"; `
  + `if [ -f "$D/forwarder.mjs" ]; then if grep -q probe-via "$D/forwarder.mjs" 2>/dev/null; then echo fwdv2=1; else echo fwdv2=0; fi; fi; `
  // the full egress tunnel (egress-tunnel.ts): whether its script is current, and what up / block left
  + `if [ -f "$D/tunnel.sh" ]; then if grep -q '${EGRESS_TUNNEL_SCRIPT_VERSION}' "$D/tunnel.sh" 2>/dev/null; then echo tunv=1; else echo tunv=0; fi; fi; `
  + `if [ -f "$D/tunnel.mode" ]; then echo "fullmode=$(cat "$D/tunnel.mode" 2>/dev/null)"; fi; `
  // the uid exemption: whether tailscaled runs as the network user (one running as anyone else is restarted)
  + `if [ -n "$NU" ] && alive "$D/tailscaled.pid"; then if [ "$(awk '/^Uid:/ {print $2}' "/proc/$(cat "$D/tailscaled.pid")/status" 2>/dev/null)" = "$(id -u "$NU")" ]; then echo tsuser=1; else echo tsuser=0; fi; fi; `
  + `if alive "$D/fwd.pid" && command -v node >/dev/null 2>&1; then if node "$D/forwarder.mjs" probe 127.0.0.1 ${TAILNET_FORWARD_PORT} >/dev/null 2>&1; then echo probe=1; else echo probe=0; fi; fi; `
  + `if [ -n "$T" ] && alive "$D/tailscaled.pid" && [ -S "$SOCK" ] && command -v node >/dev/null 2>&1 && grep -q probe-via "$D/forwarder.mjs" 2>/dev/null; then `
  + `if node "$D/forwarder.mjs" probe-via ${TAILNET_SOCKS_PORT} "\${T%:*}" "\${T##*:}" >/dev/null 2>&1; then echo tunnel=1; else echo tunnel=0; fi; fi; `
  + `echo ---status---; `
  + `if [ -n "$TS" ] && [ -S "$SOCK" ]; then $TSC --socket="$SOCK" status --json 2>/dev/null; fi; true`;

/**
 * Download the pinned release into TAILNET_DIR/bin, checking its SHA-256. On a machine the full
 * tunnel blocks (a fail-closed start: blocked before anything was downloaded) the download goes
 * through the exemption (EGRESS_FETCH_FN: as the network user, or from the direct cgroup), never by
 * unblocking. TAILNET_DIR/bin and the binaries are 0755: with the uid exemption tailscaled runs as
 * the network user (TAILNET_DIR is group-accessible for it), the CLI as root.
 */
export const TAILNET_INSTALL_COMMAND =
  `set -e; D=${TAILNET_DIR}; mkdir -p "$D/bin"; chmod 755 "$D/bin" 2>/dev/null || true; [ -f "$D/netuser" ] || chmod 700 "$D"; `
  + EGRESS_FETCH_FN
  + `case "$(uname -m)" in x86_64|amd64) A=amd64; SUM=${TAILSCALE_SHA256.amd64};; aarch64|arm64) A=arm64; SUM=${TAILSCALE_SHA256.arm64};; `
  + `*) echo "Tailscale: unsupported architecture $(uname -m)" >&2; exit 2;; esac; `
  + `F=tailscale_${TAILSCALE_VERSION}_$A; `
  + `if ! pfetch "https://pkgs.tailscale.com/stable/$F.tgz" >"$D/ts.tgz"; then rm -f "$D/ts.tgz"; echo "Tailscale ${TAILSCALE_VERSION} could not be downloaded" >&2; exit 4; fi; `
  + `if ! echo "$SUM  $D/ts.tgz" | sha256sum -c - >/dev/null 2>&1; then rm -f "$D/ts.tgz"; echo "Tailscale download: checksum mismatch" >&2; exit 3; fi; `
  + `tar xzf "$D/ts.tgz" -C "$D"; mv "$D/$F/tailscale" "$D/$F/tailscaled" "$D/bin/"; chmod 755 "$D/bin/tailscale" "$D/bin/tailscaled"; rm -rf "$D/$F" "$D/ts.tgz"; "$D/bin/tailscale" version | head -1`;

/**
 * tailscaled's environment knob that makes it treat the network as up whatever its interfaces look
 * like (envknob.AssumeNetworkUp, read by the control client's pause and by magicsock). Needed on
 * E2B: eth0 has only a link-local address (169.254.0.21/30, NAT by the provider), which Tailscale's
 * netmon does not count as a usable IPv4 (`v4=false`), so tailscaled paused its control client
 * (`control: setPaused(true)`), never logged in and `tailscale up` timed out. Where an interface
 * has a routable address (Daytona) it changes nothing.
 */
export const TAILNET_ASSUME_NETWORK_UP_ENV = "TS_ASSUME_NETWORK_UP_FOR_TEST=1";

/**
 * Strays of tailscaled, run (inside TAILNET_DAEMON_COMMAND, after TAILNET_FIND_BINARIES) only when
 * the pid file's process is not alive. FREE_DAEMON_FN stops whatever listens on 1055 or on the
 * socket path that is not the pid file's process, by pid only. It runs as root where it can (as
 * root, or with `sudo -n` when that works without a password): with the uid exemption the stray
 * may run as the network user or as root, and another user's /proc entries are not readable
 * otherwise. When it stopped something, what the stray left is cleared before the start: its
 * socket and log (possibly another user's files: the log redirect would fail), and with the uid
 * exemption the state directory TAILNET_DIR/net goes back to the network user (700). The pids it
 * stopped are reported on stdout (and in TAILNET_DIR/strays.log).
 */
export const TAILNET_FREE_STRAYS =
  `R=""; [ "$(id -u)" = 0 ] || ! sudo -n true 2>/dev/null || R="sudo -n"; `
  + `ST=$($R env D="$D" SOCK="$SOCK" sh -c ${q(FREE_DAEMON_FN + `freedaemon ${TAILNET_SOCKS_PORT} "$SOCK" "$D/tailscaled.pid"`)} 2>/dev/null || true); `
  + `if [ -n "$ST" ]; then $R rm -f "$SOCK" "$D/tailscaled.log" 2>/dev/null; `
  + `if [ -n "$NU" ] && [ -d "$D/net" ]; then $R chown -R "$NU" "$D/net" 2>/dev/null; $R chmod 700 "$D/net" 2>/dev/null; fi; `
  + `echo "tailscaled: stopped a stray holding port ${TAILNET_SOCKS_PORT} or its socket (pid(s)$ST)"; fi; `;

/**
 * tailscaled in userspace networking, SOCKS5 on 127.0.0.1:1055, state in memory (once), with
 * TAILNET_ASSUME_NETWORK_UP_ENV. With the uid exemption it runs as the network user (TAILNET_DIR
 * is group-writable for it: its pid file, written by itself before the exec, its socket; its HOME
 * is TAILNET_DIR/net).
 *
 * With the full tunnel's cgroup exemption (TAILNET_DIR/exempt.method "cgroup", and the direct
 * cgroup writable: root), tailscaled joins the direct cgroup before its exec: its very first
 * connections (control key, bootstrap DNS, DERP) are exempt from a block already in place, instead
 * of waiting for `tunnel.sh exempt` after the start. Its pid file is written by the process itself
 * before the exec (the pid tailscaled keeps), as with the network user.
 *
 * Before a start, TAILNET_FREE_STRAYS stops a tailscaled that outlived its pid file (a Daytona v2
 * memory-snapshot wake, an older Polpo, a manual run): it holds 1055 and the socket, and every
 * start died with "address already in use".
 */
export const TAILNET_DAEMON_COMMAND = TAILNET_FIND_BINARIES
  + `mkdir -p "$D"; [ -n "$NU" ] || chmod 700 "$D"; `
  + `[ -n "$TSD" ] || { echo "tailscaled is not installed" >&2; exit 2; }; `
  + `if ! alive "$D/tailscaled.pid"; then ` + TAILNET_FREE_STRAYS
  + `rm -f "$SOCK" "$D/tailscaled.pid"; S=$(command -v setsid 2>/dev/null || true); `
  + `if [ -n "$NU" ]; then `
  + `$S nohup $ASNU env HOME="$D/net" STATE_DIRECTORY="$D/net" ${TAILNET_ASSUME_NETWORK_UP_ENV} sh -c 'echo $$ > "$1"; exec "$2" --tun=userspace-networking --socks5-server=127.0.0.1:${TAILNET_SOCKS_PORT} --state=mem: --socket="$3"' tailscaled "$D/tailscaled.pid" "$TSD" "$SOCK" >"$D/tailscaled.log" 2>&1 </dev/null & `
  + `i=0; while [ $i -lt 25 ] && ! [ -s "$D/tailscaled.pid" ]; do sleep 0.2; i=$((i+1)); done; `
  + `else CGP=${TAILNET_DIRECT_CGROUP}/cgroup.procs; JOIN=""; `
  + `if [ "$(cat "$D/exempt.method" 2>/dev/null)" = cgroup ] && [ -w "$CGP" ]; then JOIN="$CGP"; fi; `
  + `$S nohup env ${TAILNET_ASSUME_NETWORK_UP_ENV} sh -c 'echo $$ > "$1"; [ -z "$4" ] || echo $$ > "$4" 2>/dev/null; exec "$2" --tun=userspace-networking --socks5-server=127.0.0.1:${TAILNET_SOCKS_PORT} --state=mem: --socket="$3"' tailscaled "$D/tailscaled.pid" "$TSD" "$SOCK" "$JOIN" >"$D/tailscaled.log" 2>&1 </dev/null & `
  + `i=0; while [ $i -lt 25 ] && ! [ -s "$D/tailscaled.pid" ]; do sleep 0.2; i=$((i+1)); done; fi; fi; `
  + `i=0; while [ $i -lt 50 ]; do [ -S "$SOCK" ] && exit 0; sleep 0.2; i=$((i+1)); done; `
  + `echo "tailscaled did not start: $(tail -c 400 "$D/tailscaled.log" 2>/dev/null)" >&2; exit 1`;

/** `tailscale up` with the key file (removed whatever happens). */
export function tailnetUpCommand(hostname: string, tags: string[], ssh = false): string {
  return TAILNET_FIND_BINARIES
    + `chmod 600 "$D/authkey" 2>/dev/null; `
    + `$TSC --socket="$SOCK" up --reset --auth-key=file:"$D/authkey" --hostname=${q(hostname)}`
    + `${tags.length ? ` --advertise-tags=${q(tags.join(","))}` : ""}${ssh ? " --ssh" : ""} --accept-dns=false --timeout=60s >"$D/up.log" 2>&1; rc=$?; `
    + `rm -f "$D/authkey"; [ $rc -eq 0 ] || tail -c 600 "$D/up.log" >&2; exit $rc`;
}

/** The forwarder on 127.0.0.1:1081 to the proxy (restarted when the proxy changed). */
export function tailnetForwarderCommand(host: string, port: number): string {
  const target = `${host}:${port}`;
  return TAILNET_FIND_BINARIES
    + `T=${q(target)}; `
    + `if alive "$D/fwd.pid" && [ "$(cat "$D/fwd.target" 2>/dev/null)" = "$T" ]; then exit 0; fi; `
    + `command -v node >/dev/null 2>&1 || { echo "node is not installed: the tailnet forwarder needs it" >&2; exit 2; }; `
    + `if alive "$D/fwd.pid"; then kill "$(cat "$D/fwd.pid")" 2>/dev/null; sleep 0.3; fi; S=$(command -v setsid 2>/dev/null || true); `
    // a forwarder that outlived its pid file (a snapshot wake, an older Polpo) holds 1081: ours would die with EADDRINUSE
    + FREE_PORT_FN + `freeport ${TAILNET_FORWARD_PORT} "$D/fwd.pid"; `
    + `$S nohup node "$D/forwarder.mjs" serve ${TAILNET_FORWARD_PORT} ${TAILNET_SOCKS_PORT} ${q(host)} ${port} >"$D/forwarder.log" 2>&1 </dev/null & echo $! >"$D/fwd.pid"; `
    + `printf '%s' "$T" >"$D/fwd.target"; sleep 0.3; `
    + `alive "$D/fwd.pid" || { echo "the tailnet forwarder did not start: $(tail -c 400 "$D/forwarder.log" 2>/dev/null)" >&2; exit 1; }`;
}

/**
 * A clean restart of the tailnet in the VM (a stale node: restored from a memory snapshot, removed
 * from the tailnet, no network map for a long time): leave the tailnet if the coordination server
 * still answers (best effort, bounded), stop the forwarder and tailscaled (SIGKILL when they do
 * not go), remove the socket, pid files and the forwarder's target. TAILNET_DAEMON_COMMAND then
 * starts tailscaled again with fresh in-memory state, `tailscale up` joins with the auth key, and
 * the forwarder starts again.
 */
export const TAILNET_RESTART_COMMAND = TAILNET_FIND_BINARIES
  + `if [ -n "$TS" ] && [ -S "$SOCK" ]; then timeout 5 $TSC --socket="$SOCK" logout >/dev/null 2>&1 || true; fi; `
  + `for p in fwd tailscaled; do K=kill; [ $p = tailscaled ] && K=$KILLTS; if alive "$D/$p.pid"; then P=$(cat "$D/$p.pid"); $K "$P" 2>/dev/null; i=0; `
  + `while [ -d "/proc/$P" ] && [ $i -lt 25 ]; do sleep 0.2; i=$((i+1)); done; $K -9 "$P" 2>/dev/null; fi; rm -f "$D/$p.pid"; done; `
  + `rm -f "$SOCK" "$D/fwd.target" "$D/authkey"; true`;

/** Stop the forwarder only (its tunnel works but it does not relay): it is started again. */
export const TAILNET_FORWARDER_STOP_COMMAND = TAILNET_FIND_BINARIES
  + `if alive "$D/fwd.pid"; then kill "$(cat "$D/fwd.pid")" 2>/dev/null; sleep 0.3; fi; rm -f "$D/fwd.pid" "$D/fwd.target"; true`;

/** Leave the tailnet (computer reset or deleted): best effort. */
export const TAILNET_LOGOUT_COMMAND = TAILNET_FIND_BINARIES
  + `if [ -n "$TS" ] && [ -S "$SOCK" ]; then timeout 15 $TSC --socket="$SOCK" logout >/dev/null 2>&1 || true; fi; `
  + `alive "$D/fwd.pid" && kill "$(cat "$D/fwd.pid")" 2>/dev/null; alive "$D/tailscaled.pid" && $KILLTS "$(cat "$D/tailscaled.pid")" 2>/dev/null; rm -f "$D/authkey"; true`;

/**
 * The forwarder, run with node in the VM (no dependencies).
 *   serve <listenPort> <socksPort> <host> <port>: 127.0.0.1:<listenPort> → SOCKS5 CONNECT host:port
 *     through 127.0.0.1:<socksPort>, then raw bytes both ways;
 *   probe <host> <port>: a SOCKS5 greeting answered by a SOCKS5 server (exit 0);
 *   probe-via <socksPort> <host> <port>: through the SOCKS5 server on 127.0.0.1:<socksPort>
 *     (tailscaled's), CONNECT host:port, then a SOCKS5 greeting answered there (exit 0).
 */
export const TAILNET_FORWARDER_SCRIPT = `// Polpo tailnet forwarder (src/sandbox/tailnet-egress.ts)
import net from "node:net";
const [mode, ...a] = process.argv.slice(2);
function connectRequest(host, port) {
  const v4 = net.isIPv4(host);
  const addr = v4 ? Buffer.from(host.split(".").map(Number)) : Buffer.concat([Buffer.from([Buffer.byteLength(host)]), Buffer.from(host)]);
  return Buffer.concat([Buffer.from([5, 1, 0, v4 ? 1 : 3]), addr, Buffer.from([(port >> 8) & 255, port & 255])]);
}
if (mode === "probe") {
  const s = net.connect({ host: a[0], port: Number(a[1]) });
  const timer = setTimeout(() => { s.destroy(); process.exit(2); }, 8000);
  s.on("connect", () => s.write(Buffer.from([5, 2, 0, 2])));
  s.once("data", (d) => { clearTimeout(timer); s.destroy(); process.exit(d[0] === 5 && (d[1] === 0 || d[1] === 2) ? 0 : 3); });
  s.on("error", () => process.exit(1));
  s.on("close", () => process.exit(4));
} else if (mode === "probe-via") {
  const [socksPort, host, port] = [Number(a[0]), a[1], Number(a[2])];
  const s = net.connect({ host: "127.0.0.1", port: socksPort });
  const timer = setTimeout(() => { s.destroy(); process.exit(2); }, 6000);
  let stage = 0;
  let buf = Buffer.alloc(0);
  const done = (code) => { clearTimeout(timer); s.destroy(); process.exit(code); };
  s.on("connect", () => s.write(Buffer.from([5, 1, 0])));
  s.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    if (stage === 0) {
      if (buf.length < 2) return;
      if (buf[0] !== 5 || buf[1] !== 0) return done(3);
      buf = buf.subarray(2);
      stage = 1;
      s.write(connectRequest(host, port));
    }
    if (stage === 1) {
      if (buf.length < 5) return;
      if (buf[1] !== 0) return done(5);
      const len = buf[3] === 1 ? 10 : buf[3] === 4 ? 22 : 7 + buf[4];
      if (buf.length < len) return;
      buf = buf.subarray(len);
      stage = 2;
      s.write(Buffer.from([5, 2, 0, 2]));
    }
    if (stage === 2) {
      if (buf.length < 2) return;
      done(buf[0] === 5 && (buf[1] === 0 || buf[1] === 2) ? 0 : 6);
    }
  });
  s.on("error", () => process.exit(1));
  s.on("close", () => process.exit(4));
} else if (mode === "serve") {
  const [listenPort, socksPort, host, port] = [Number(a[0]), Number(a[1]), a[2], Number(a[3])];
  const server = net.createServer((client) => {
    client.pause();
    const up = net.connect({ host: "127.0.0.1", port: socksPort });
    let stage = 0;
    let buf = Buffer.alloc(0);
    const fail = () => { client.destroy(); up.destroy(); };
    up.setTimeout(30000, fail);
    up.on("connect", () => up.write(Buffer.from([5, 1, 0])));
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 5 || buf[1] !== 0) return fail();
        buf = buf.subarray(2);
        stage = 1;
        up.write(connectRequest(host, port));
      }
      if (stage === 1) {
        if (buf.length < 5) return;
        if (buf[1] !== 0) return fail();
        const len = buf[3] === 1 ? 10 : buf[3] === 4 ? 22 : 7 + buf[4];
        if (buf.length < len) return;
        const rest = buf.subarray(len);
        stage = 2;
        up.off("data", onData);
        up.setTimeout(0);
        if (rest.length) client.write(rest);
        client.pipe(up);
        up.pipe(client);
        client.resume();
      }
    };
    up.on("data", onData);
    up.on("error", fail);
    client.on("error", fail);
    up.on("close", () => client.destroy());
    client.on("close", () => up.destroy());
  });
  server.on("error", (err) => { console.error(String(err && err.message || err)); process.exit(1); });
  server.listen(listenPort, "127.0.0.1");
} else {
  console.error("usage: forwarder.mjs serve <listenPort> <socksPort> <host> <port> | probe <host> <port> | probe-via <socksPort> <host> <port>");
  process.exit(64);
}
`;

// ── Where the commands run ─────────────────────────────────────────────

/** A machine to run commands on and upload files to (a computer's driver, or a run's shell + fs). */
export interface TailnetHost {
  exec(command: string, opts?: { timeoutMs?: number; env?: Record<string, string> }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** Through the provider's file API (keys never go through a command line). */
  writeFile(path: string, data: Uint8Array): Promise<void>;
}

export interface TailnetStatus {
  computerId: string;
  /** up: logged in and running; down: not running (or not logged in); starting: logging in. */
  tailnet: "up" | "down" | "starting";
  /** The node's name in the tailnet. */
  node?: string;
  tailnetIp?: string;
  /** How this node reaches the proxy's machine: directly (peer to peer) or through a DERP relay. */
  path?: "direct" | "derp" | "unknown";
  /** The DERP region relaying, when known ("fra", "nyc"…). */
  relay?: string;
  /** The proxy answered through the tailnet. */
  proxyReachable: boolean;
  checkedAt: string;
  /** Why the tailnet or the proxy is not usable. */
  error?: string;
  /** The node was stale (restored from a snapshot, removed from the tailnet): it is re-joining now. */
  rejoining?: boolean;
  /**
   * Full mode (egressMode "full"), or a "block" / "pause" failure policy: the egress mode, the
   * policy in effect and the state (active, blocked, direct-fallback, paused, off) with the exit
   * address. Absent for browser-only egress with the default "direct" policy (as before).
   */
  tunnel?: EgressTunnelStatus;
}

interface Inspection {
  bin: boolean;
  daemon: boolean;
  forwarder: boolean;
  target: string;
  /** The proxy answered a greeting through the forwarder (only when the forwarder runs). */
  probe?: boolean;
  /** The proxy answered a greeting straight through tailscaled's SOCKS5 server (when known). */
  tunnel?: boolean;
  /** The VM's forwarder.mjs knows the tunnel probe (undefined: no file). */
  fwdv2?: boolean;
  /** The VM's tunnel.sh is the current one (undefined: no file). */
  tunv?: boolean;
  /** What the full tunnel's last up / block left ("full", "block"; undefined: none, or taken down). */
  fullmode?: string;
  /** uid exemption: tailscaled runs as the network user (undefined: no network user, or no tailscaled). */
  tsuser?: boolean;
  status?: TailscaleStatusJson;
}

interface TailscalePeerJson {
  HostName?: string;
  DNSName?: string;
  TailscaleIPs?: string[];
  CurAddr?: string;
  Relay?: string;
  Online?: boolean;
}

interface TailscaleStatusJson {
  BackendState?: string;
  Self?: TailscalePeerJson;
  Peer?: Record<string, TailscalePeerJson>;
  /** tailscaled's health warnings ("Unable to connect to the Tailscale coordination server…"). */
  Health?: string[] | null;
}

export function parseInspection(stdout: string): Inspection {
  const at = stdout.indexOf("---status---");
  const head = at < 0 ? stdout : stdout.slice(0, at);
  const kv = Object.fromEntries(head.split("\n").map((l) => l.trim()).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  let status: TailscaleStatusJson | undefined;
  if (at >= 0) {
    const json = stdout.slice(at + "---status---".length).trim();
    if (json) { try { status = JSON.parse(json) as TailscaleStatusJson; } catch { /* not ready */ } }
  }
  return {
    bin: kv.bin === "1",
    daemon: kv.daemon === "1",
    forwarder: kv.forwarder === "1",
    target: kv.target ?? "",
    ...(kv.probe !== undefined ? { probe: kv.probe === "1" } : {}),
    ...(kv.tunnel !== undefined ? { tunnel: kv.tunnel === "1" } : {}),
    ...(kv.fwdv2 !== undefined ? { fwdv2: kv.fwdv2 === "1" } : {}),
    ...(kv.tunv !== undefined ? { tunv: kv.tunv === "1" } : {}),
    ...(kv.fullmode ? { fullmode: kv.fullmode } : {}),
    ...(kv.tsuser !== undefined ? { tsuser: kv.tsuser === "1" } : {}),
    ...(status ? { status } : {}),
  };
}

/** The node, and how it reaches the proxy's machine, from `tailscale status --json`. */
export function describeTailnet(status: TailscaleStatusJson | undefined, proxyHost: string): Pick<TailnetStatus, "tailnet" | "node" | "tailnetIp" | "path" | "relay"> {
  const state = status?.BackendState ?? "";
  const tailnet: TailnetStatus["tailnet"] = state === "Running" ? "up" : state === "Starting" ? "starting" : "down";
  const self = status?.Self;
  // before login Self.HostName is the VM's own name, not a tailnet node
  const node = (self?.DNSName || (tailnet === "up" ? self?.HostName : "") || "").replace(/\.$/, "") || undefined;
  const host = proxyHost.toLowerCase();
  const peer = Object.values(status?.Peer ?? {}).find((p) => p.TailscaleIPs?.includes(proxyHost)
    || p.HostName?.toLowerCase() === host
    || (p.DNSName ?? "").toLowerCase().replace(/\.$/, "") === host
    || (p.DNSName ?? "").toLowerCase().startsWith(`${host}.`));
  let path: TailnetStatus["path"];
  let relay: string | undefined;
  if (peer) {
    if (peer.CurAddr) path = "direct";
    else if (peer.Relay) { path = "derp"; relay = peer.Relay; }
    else path = "unknown";
  }
  return { tailnet, ...(node ? { node } : {}), ...(self?.TailscaleIPs?.[0] ? { tailnetIp: self.TailscaleIPs[0] } : {}), ...(path ? { path } : {}), ...(relay ? { relay } : {}) };
}

/** A Go duration ("63h", "1h2m3.5s", "45s", "250ms") in milliseconds; undefined when it is not one. */
export function goDurationMs(text: string): number | undefined {
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|ms|h|m|s)/g)];
  if (!parts.length || parts.map((p) => p[0]).join("") !== text) return undefined;
  const unit: Record<string, number> = { ns: 1e-6, us: 1e-3, "µs": 1e-3, ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
  return parts.reduce((ms, p) => ms + Number(p[1]) * unit[p[2]!]!, 0);
}

/**
 * Why a node that says it runs is stale, from `tailscale status --json`, when it is: offline in
 * the tailnet (an ephemeral node removed while its VM slept), no network map for longer than
 * TAILNET_NETMAP_STALE_MS, or no contact with the coordination server. Only BackendState
 * "Running" is looked at (any other state goes through `tailscale up` anyway).
 */
export function tailnetStaleReason(status: TailscaleStatusJson | undefined): string | undefined {
  if (status?.BackendState !== "Running") return undefined;
  const reasons: string[] = [];
  if (status.Self?.Online === false) reasons.push("the node is offline in the tailnet (an ephemeral node is removed while its VM sleeps)");
  const health = (status.Health ?? []).filter((h) => typeof h === "string");
  const netmap = health.map((h) => /network map from the coordination server in ([0-9.a-zµ]+)/i.exec(h)?.[1]).find(Boolean);
  const age = netmap ? goDurationMs(netmap.replace(/\.$/, "")) : undefined;
  if (age !== undefined && age > TAILNET_NETMAP_STALE_MS) reasons.push(`no network map from the coordination server for ${netmap!.replace(/\.$/, "")}`);
  else if (health.some((h) => /coordination server/i.test(h) && !/network map/i.test(h))) reasons.push("it cannot reach the Tailscale coordination server");
  return reasons.length ? reasons.join("; ") : undefined;
}

/**
 * A check other processes (and ensure()) may trust for a while instead of looking again: the proxy
 * answers and, with the full tunnel or a block / pause policy, the egress is active without an
 * error. A status read (inspect) of a machine still blocked while the proxy answers (the tunnel
 * comes up on the next check) once counted: a status page polled more often than
 * TAILNET_SHARED_TTL_MS kept the health check from ever bringing the tunnel up (seen live).
 */
function settled(ref: TailnetEgressRef, status: TailnetStatus): boolean {
  if (!status.proxyReachable) return false;
  if (ref.mode !== "full" && !ref.failurePolicy) return true;
  return status.tunnel?.state === "active" && !status.tunnel.error;
}

/** The proxy answered end to end (through the forwarder, and through the tunnel when that was probed). */
const answers = (ins: Inspection) => ins.probe === true && ins.tunnel !== false;

// ── Settings in this process ───────────────────────────────────────────

let vaultStore: VaultStore | undefined;
let egressFor: ((computer: { id: string; kind: string; egress?: string }) => { name: string; url: string; tailnet?: TailnetEgressRef } | undefined) | undefined;
let sharedStateFile: string | undefined;
let restoredRestart: RestoredRestart = "always";

/**
 * What a tailscaled found alive right after a start or resume gets:
 *   - "always": restarted (it came back from a memory snapshot; the process that woke the computer);
 *   - "when-probe-fails": restarted only when the proxy does not answer end to end through it
 *     (task runners: the server, or the run that woke it, already re-joined it; restarting a
 *     healthy node from every run costs a full re-join).
 */
export type RestoredRestart = "always" | "when-probe-fails";

/**
 * Where to read auth keys (the vault) and, for computers starting or resuming, their tailnet
 * egress (the server: from the settings; a task runner: from its run), the state file the server
 * and the task runners share (healthy checks, resumes) and the restart policy after a resume.
 * Called once per process.
 */
export function configureTailnetEgress(opts: {
  vaultStore?: VaultStore;
  egressFor?: (computer: { id: string; kind: string; egress?: string }) => { name: string; url: string; tailnet?: TailnetEgressRef } | undefined;
  /** .polpo/tailnet-egress.json: shared by the server and its task runners (null: none, tests). */
  stateFile?: string | null;
  restoredRestart?: RestoredRestart;
}): void {
  if (opts.vaultStore) vaultStore = opts.vaultStore;
  if (opts.egressFor) egressFor = opts.egressFor;
  if (opts.stateFile !== undefined) sharedStateFile = opts.stateFile ?? undefined;
  if (opts.restoredRestart) restoredRestart = opts.restoredRestart;
}

/** One computer in the shared state file. */
interface SharedTailnetEntry {
  target: string;
  /** When a check found the proxy answering end to end (epoch ms), and what it found. */
  healthyAt?: number;
  status?: TailnetStatus;
  /** When a process saw the computer start or resume (its daemons may be from a snapshot). */
  restoredAt?: number;
  /** The full tunnel was set up on it once (a leftover is taken down when its egress changes). */
  tunnelUsed?: boolean;
}

type SharedTailnetState = { version: 1; computers: Record<string, SharedTailnetEntry> };

function readSharedState(file: string): SharedTailnetState {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as SharedTailnetState;
    if (parsed && typeof parsed === "object" && parsed.computers && typeof parsed.computers === "object") return parsed;
  } catch { /* none yet, or unreadable: nothing shared */ }
  return { version: 1, computers: {} };
}

/** Read, change and write the shared state (best effort: a failure only loses the sharing). */
function updateSharedState(file: string, fn: (state: SharedTailnetState) => void): void {
  try {
    const state = readSharedState(file);
    fn(state);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, file);
  } catch { /* best effort */ }
}

/** The auth key from its vault entry (only in memory, on its way to the VM's 0600 file). */
async function readAuthKey(ref: TailnetEgressRef, store: VaultStore | undefined): Promise<string | undefined> {
  return pickCredential(await resolveVaultRef(store, ref.authKey), TAILSCALE_AUTH_KEY_NAMES);
}

// ── The runtime ─────────────────────────────────────────────────────────

export interface TailnetEgressOptions {
  /** Tests: the vault, the clock. */
  vaultStore?: VaultStore;
  now?: () => number;
  /** The shared state file (default: configureTailnetEgress's). */
  stateFile?: string;
  /** After a start or resume (default: configureTailnetEgress's, else "always"). */
  restoredRestart?: RestoredRestart;
  /** Progress for the agent or the logs ("joining the tailnet…"); never holds a secret. */
  onProgress?: (message: string) => void;
  /** Tests: the wait between end-to-end verifications of the full tunnel (default 1.5 s). */
  tunnelRetryMs?: number;
}

const enc = (s: string) => new TextEncoder().encode(s);
/**
 * What a check is cached and shared under: the proxy, plus the egress mode and failure policy when
 * they are not the browser-only default (a check made for another mode is not reused).
 */
const checkKey = (ref: TailnetEgressRef) => `${ref.proxyHost}:${ref.proxyPort}${ref.mode || ref.failurePolicy ? `#${ref.mode ?? "browser"}/${ref.failurePolicy ?? ""}` : ""}${ref.direct?.length ? `+${ref.direct.join(",")}` : ""}`;
const sleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); });
/** Take a leftover full tunnel down (no script: nothing was ever set up). */
export const EGRESS_TUNNEL_DOWN_IF_PRESENT_COMMAND = `if [ -f ${EGRESS_TUNNEL_SCRIPT_FILE} ]; then ${egressTunnelCommand("down")}; fi`;

export class TailnetEgress {
  /**
   * The last status of each computer. `observed`: read by inspect() (nothing started or applied):
   * shown by last(), never reused by ensure() (a status page polled more often than the TTL kept
   * the health check from ever bringing the tailnet or the tunnel up).
   */
  private readonly cache = new Map<string, { status: TailnetStatus; at: number; target: string; observed?: boolean }>();
  private readonly inflight = new Map<string, Promise<TailnetStatus>>();
  /** Computers started or resumed since their last check (and when): a tailscaled still alive there came back from a memory snapshot. */
  private readonly restored = new Map<string, number>();
  /** Computers re-joining the tailnet now, and why. */
  private readonly rejoining = new Map<string, string>();
  /** What the last look found of each computer's full tunnel: left by up / block (fullmode), script current (tunv). */
  private readonly tunnelSeen = new Map<string, { fullmode: boolean; tunv?: boolean }>();
  /** The last end-to-end verification of each full tunnel (exit address through it = through the proxy). */
  private readonly verified = new Map<string, { at: number; target: string; exitIp?: string; directIp?: string }>();
  /** The last check of what a blocked / direct machine goes out from (after the policy was applied). */
  private readonly applied = new Map<string, { at: number; state: EgressTunnelStatus["state"]; target: string; ip?: string }>();
  /** Computers blocked (or found tunnelled) before anything ran on them, since they last started. */
  private readonly failClosedDone = new Map<string, number>();
  private readonly failClosedInflight = new Map<string, Promise<{ state: "blocked" | "tunnel" | "direct" | "skipped" | "off"; error?: string }>>();
  /** Computers the full tunnel was set up on (when there is no shared state file). */
  private readonly tunnelUsedHere = new Set<string>();
  /**
   * The last failed download of each computer's binaries (Tailscale, the tunnel's tun2socks), until
   * one succeeds: the status says it, instead of only "blocked".
   */
  private readonly installFailed = new Map<string, Partial<Record<"tailscale" | "tunnel", string>>>();

  private setInstallError(computerId: string, what: "tailscale" | "tunnel", error?: string): void {
    const cur = { ...this.installFailed.get(computerId) };
    if (error) cur[what] = error; else delete cur[what];
    if (cur.tailscale || cur.tunnel) this.installFailed.set(computerId, cur); else this.installFailed.delete(computerId);
  }

  /** The last failed download of a computer's binaries (undefined: none since the last success). */
  installError(computerId: string): string | undefined {
    const f = this.installFailed.get(computerId);
    return f ? [f.tailscale, f.tunnel].filter(Boolean).join("; ") || undefined : undefined;
  }

  constructor(private readonly opts: TailnetEgressOptions = {}) {}

  private now(): number { return (this.opts.now ?? Date.now)(); }

  private stateFile(): string | undefined { return this.opts.stateFile ?? sharedStateFile; }

  private restoredRestart(): RestoredRestart { return this.opts.restoredRestart ?? restoredRestart; }

  /**
   * A healthy check of the computer another process (or this one) recorded in the shared state
   * file: fresh (TAILNET_SHARED_TTL_MS), for the same proxy, and newer than any start or resume
   * seen since (by any process). Undefined otherwise: the computer is looked at. With the full
   * tunnel (or a block / pause policy) only a check that found it active counts.
   */
  private sharedHealthy(ref: TailnetEgressRef, target: string): TailnetStatus | undefined {
    const computerId = ref.computerId;
    const file = this.stateFile();
    if (!file) return undefined;
    const entry = readSharedState(file).computers[computerId];
    if (!entry?.healthyAt || !entry.status || !settled(ref, entry.status) || entry.target !== target) return undefined;
    const now = this.now();
    if (now - entry.healthyAt >= TAILNET_SHARED_TTL_MS || entry.healthyAt > now + 5_000) return undefined;
    if (entry.restoredAt && entry.restoredAt >= entry.healthyAt) return undefined;
    const local = this.restored.get(computerId);
    if (local !== undefined && local >= entry.healthyAt) return undefined;
    return entry.status;
  }

  /** Record a check in the shared state file: healthy (trusted by other processes for a while) or not. */
  private share(ref: TailnetEgressRef, target: string, status: TailnetStatus): void {
    const computerId = ref.computerId;
    const file = this.stateFile();
    if (!file) return;
    updateSharedState(file, (state) => {
      const cur = state.computers[computerId];
      if (settled(ref, status)) state.computers[computerId] = { ...cur, target, healthyAt: this.now(), status };
      else if (cur) { delete cur.healthyAt; delete cur.status; cur.target = target; }
    });
  }

  /** The last check of a computer (no command run); while it re-joins, says so. */
  last(computerId: string): TailnetStatus | undefined {
    const status = this.cache.get(computerId)?.status;
    const why = this.rejoining.get(computerId);
    if (!why) return status;
    return { ...(status ?? { computerId, proxyReachable: false, checkedAt: new Date(this.now()).toISOString() }), tailnet: "starting", proxyReachable: false, rejoining: true, error: `Re-joining the tailnet (${why})` };
  }

  /**
   * Forget a computer's check (it started, resumed or was reset: the daemons may be gone).
   * `restored`: it was started or resumed, maybe from a memory snapshot: a tailscaled found alive on
   * the next ensure() came back from that snapshot and is restarted (see ensureNow).
   */
  invalidate(computerId?: string, o: { restored?: boolean } = {}): void {
    if (computerId) {
      this.cache.delete(computerId);
      this.applied.delete(computerId);
      const at = this.now();
      this.failClosedDone.delete(computerId);
      this.installFailed.delete(computerId);
      if (o.restored) this.restored.set(computerId, at);
      // every process forgets its healthy check too (the VM went, or came back from a snapshot)
      const file = this.stateFile();
      if (file) {
        updateSharedState(file, (state) => {
          const cur = state.computers[computerId];
          if (!cur && !o.restored) return;
          const next: SharedTailnetEntry = {
            target: cur?.target ?? "", ...(o.restored ? { restoredAt: at } : cur?.restoredAt ? { restoredAt: cur.restoredAt } : {}),
            ...(cur?.tunnelUsed ? { tunnelUsed: true } : {}),
          };
          state.computers[computerId] = next;
        });
      }
    } else this.cache.clear();
  }

  /** Drop what is known of a machine that is gone for good (an ephemeral machine deleted with its run). */
  forget(computerId: string): void {
    this.cache.delete(computerId);
    this.restored.delete(computerId);
    this.installFailed.delete(computerId);
    const file = this.stateFile();
    if (file) updateSharedState(file, (state) => { delete state.computers[computerId]; });
  }

  /**
   * The computer is in the tailnet and the proxy answers through it: start whatever is missing,
   * re-join when the node is stale. Never throws: a failure is a status with `error` (and
   * proxyReachable false).
   */
  ensure(host: TailnetHost, ref: TailnetEgressRef, o: { force?: boolean } = {}): Promise<TailnetStatus> {
    const target = checkKey(ref);
    // a check (or a re-join) on its way is newer than any cached one
    const running = this.inflight.get(ref.computerId);
    if (running) return running;
    const hit = this.cache.get(ref.computerId);
    // a restored computer is always looked at again (never the cached steady state)
    if (!o.force && !this.restored.has(ref.computerId) && hit && !hit.observed && hit.target === target && this.now() - hit.at < TAILNET_STATUS_TTL_MS) return Promise.resolve(hit.status);
    // a fresh healthy check by another process (the server, an earlier run), newer than any resume
    const shared = o.force ? undefined : this.sharedHealthy(ref, target);
    if (shared) {
      this.restored.delete(ref.computerId);
      this.cache.set(ref.computerId, { status: shared, at: this.now(), target });
      return Promise.resolve(shared);
    }
    const run = this.ensureNow(host, ref).then((status) => this.withTunnel(host, ref, status)).then((status) => {
      this.cache.set(ref.computerId, { status, at: this.now(), target });
      this.share(ref, target, status);
      return status;
    }).finally(() => {
      this.inflight.delete(ref.computerId);
      this.rejoining.delete(ref.computerId);
    });
    this.inflight.set(ref.computerId, run);
    return run;
  }

  /**
   * What runs now, without starting anything (status for people and Polpo). A stale node is
   * re-joined in the background (the status says "re-joining the tailnet").
   */
  async inspect(host: TailnetHost, ref: TailnetEgressRef): Promise<TailnetStatus> {
    const checkedAt = new Date(this.now()).toISOString();
    if (this.rejoining.has(ref.computerId)) return this.last(ref.computerId)!;
    try {
      const r = await host.exec(TAILNET_INSPECT_COMMAND, { timeoutMs: 30_000 });
      const ins = parseInspection(r.stdout);
      const desc = describeTailnet(ins.status, ref.proxyHost);
      const targetOk = ins.target === `${ref.proxyHost}:${ref.proxyPort}`;
      const status: TailnetStatus = {
        computerId: ref.computerId, ...desc,
        ...(ins.daemon ? {} : { tailnet: "down" as const }),
        proxyReachable: desc.tailnet === "up" && ins.forwarder && targetOk && answers(ins),
        checkedAt,
      };
      if (!ins.bin) {
        status.error = this.installFailed.get(ref.computerId)?.tailscale
          ?? (ref.mode === "full"
            ? `Tailscale is not installed in the VM yet: it is downloaded on the next check${ins.fullmode ? " (through the tailnet's exemption: the machine stays blocked meanwhile)" : ""}`
            : "Tailscale is not installed in the VM yet (it is installed on the browser's first use)");
      }
      else if (!ins.daemon) status.error = "tailscaled is not running (it starts on the browser's next use)";
      const stale = ins.daemon && !status.proxyReachable ? tailnetStaleReason(ins.status) : undefined;
      if (stale) {
        // never left as is: re-joined now, in the background (the browser waits for it on its next use)
        const running = this.inflight.has(ref.computerId);
        void this.ensure(host, ref, { force: true }).catch(() => undefined);
        if (!running) this.rejoining.set(ref.computerId, stale);
        return { ...status, tailnet: "starting", proxyReachable: false, rejoining: true, error: `The tailnet node is stale (${stale}): re-joining the tailnet` };
      }
      this.tunnelSeen.set(ref.computerId, { fullmode: !!ins.fullmode, ...(ins.tunv !== undefined ? { tunv: ins.tunv } : {}) });
      // the full tunnel (or a block / pause policy): only looked at, never changed from here
      if (ref.mode === "full" || ref.failurePolicy) {
        const tunnel = await this.observeTunnel(host, ref, status, ins).catch(() => undefined);
        // blocked (or paused) and nothing else to say: why (binaries missing, a download that failed, the tailnet down)
        if (tunnel && !tunnel.error && tunnel.state !== "active" && tunnel.state !== "off") {
          const why = this.installError(ref.computerId) ?? status.error;
          if (why) tunnel.error = why;
        }
        if (tunnel) status.tunnel = tunnel;
      }
      this.cache.set(ref.computerId, { status, at: this.now(), target: checkKey(ref), observed: true });
      if (status.proxyReachable) this.share(ref, checkKey(ref), status);
      return status;
    } catch (err) {
      return { computerId: ref.computerId, tailnet: "down", proxyReachable: false, checkedAt, error: (err as Error).message ?? String(err) };
    }
  }

  // ── The full tunnel (egress-tunnel.ts) ─────────────────────────────────

  /** The full tunnel was set up on this computer once (by any process). */
  tunnelUsed(computerId: string): boolean {
    if (this.tunnelUsedHere.has(computerId)) return true;
    const file = this.stateFile();
    return !!file && readSharedState(file).computers[computerId]?.tunnelUsed === true;
  }

  private markTunnelUsed(computerId: string): void {
    if (this.tunnelUsedHere.has(computerId)) return;
    this.tunnelUsedHere.add(computerId);
    const file = this.stateFile();
    if (file) updateSharedState(file, (state) => { state.computers[computerId] = { ...(state.computers[computerId] ?? { target: "" }), tunnelUsed: true }; });
  }

  /**
   * Take a computer's full tunnel down (its egress mode went back to "browser", or its egress was
   * removed): idempotent, and nothing happens on a machine that never had one.
   */
  async tunnelDown(host: TailnetHost, computerId: string): Promise<{ ok: boolean; error?: string }> {
    this.verified.delete(computerId);
    this.applied.delete(computerId);
    this.failClosedDone.delete(computerId);
    this.cache.delete(computerId);
    const r = await host.exec(EGRESS_TUNNEL_DOWN_IF_PRESENT_COMMAND, { timeoutMs: 60_000 }).catch((err) => ({ exitCode: 1, stdout: "", stderr: (err as Error).message }));
    if (r.exitCode === 0) this.tunnelSeen.set(computerId, { fullmode: false });
    return r.exitCode === 0 ? { ok: true } : { ok: false, error: (r.stderr || r.stdout).trim().slice(-400) || `exit ${r.exitCode}` };
  }

  /**
   * After a check: the full tunnel as the computer's mode and failure policy want it now (full
   * mode), a leftover taken down (browser mode), and the egress state in the status. Browser-only
   * egress with the default policy and nothing left over: the status as it was. Never throws.
   * The state reported is what the machine was seen doing after the change (verified), not only
   * what was asked of it.
   */
  private async withTunnel(host: TailnetHost, ref: TailnetEgressRef, status: TailnetStatus): Promise<TailnetStatus> {
    const mode: EgressMode = ref.mode === "full" ? "full" : "browser";
    const leftover = this.tunnelSeen.get(ref.computerId)?.fullmode === true;
    if (mode === "browser" && !ref.failurePolicy && !leftover) return status;
    try {
      const out = await this.applyTunnel(host, ref, status, mode, leftover);
      return out.tunnel ? { ...out.status, tunnel: out.tunnel } : out.status;
    } catch (err) {
      const checkedAt = new Date(this.now()).toISOString();
      return { ...status, tunnel: { mode, failurePolicy: refFailurePolicy(ref), state: "off", checkedAt, error: (err as Error).message ?? String(err) } };
    }
  }

  private async applyTunnel(host: TailnetHost, ref: TailnetEgressRef, statusIn: TailnetStatus, mode: EgressMode, leftover: boolean): Promise<{ status: TailnetStatus; tunnel?: EgressTunnelStatus }> {
    const id = ref.computerId;
    const target = checkKey(ref);
    let status = statusIn;
    const policy = refFailurePolicy(ref);
    const checkedAt = new Date(this.now()).toISOString();
    const run = (command: string, timeoutMs: number) => host.exec(command, { timeoutMs });
    const why = (r: { stdout: string; stderr: string; exitCode: number }) => (r.stderr || r.stdout).trim().slice(-400) || `exit ${r.exitCode}`;
    const base = { mode, failurePolicy: policy, checkedAt };
    if (mode === "browser") {
      const want = desiredTunnel(mode, policy, status.tailnet === "up" && status.proxyReachable);
      // switched back from full mode: nothing of the tunnel stays
      if (leftover) {
        const r = await run(egressTunnelCommand("down"), 60_000);
        if (r.exitCode === 0) this.tunnelSeen.set(id, { fullmode: false });
        this.verified.delete(id);
        if (r.exitCode !== 0 && ref.failurePolicy) return { status, tunnel: { ...base, state: want.state, error: `The old full tunnel could not be taken down: ${why(r)}` } };
      }
      return { status, tunnel: ref.failurePolicy ? { ...base, state: want.state } : undefined };
    }
    if (this.tunnelSeen.get(id)?.tunv !== true) {
      await host.writeFile(EGRESS_TUNNEL_SCRIPT_FILE, enc(EGRESS_TUNNEL_SCRIPT));
      this.tunnelSeen.set(id, { fullmode: leftover, tunv: true });
    }
    const look = async () => parseTunnelInspection((await run(egressTunnelCommand("inspect"), 30_000)).stdout);
    let t = await look();
    let direct: EgressTunnelStatus["direct"];
    const done = (tunnel: EgressTunnelStatus) => ({ status, tunnel: { ...tunnel, ...(t.method ? { exemption: t.method } : {}), ...(direct ? { direct } : {}) } });
    // the owner's direct destinations, resolved in the VM and routed outside the tunnel (active or
    // blocked; refreshed on every check: addresses behind CDNs change). A list emptied in the
    // settings is cleared there too. A failure is reported, never fatal to the tunnel.
    const syncDirect = async () => {
      const names = ref.direct ?? [];
      if (!names.length && !t.directRules && !t.directList) return;
      const r = await run(egressTunnelCommand("direct", names), 60_000).catch((err: Error) => ({ stdout: "", stderr: err.message ?? String(err), exitCode: 1 }));
      if (!names.length) return;
      const d = parseDirectSync(r.stdout);
      direct = { domains: [...names], addresses: d.addresses, ...(d.unresolved.length ? { unresolved: d.unresolved } : {}), ...(r.exitCode !== 0 ? { error: why(r) } : {}) };
    };
    if (!t.root) return done({ ...base, state: "off", error: "The full tunnel needs root in the VM (its commands run as another user, and sudo -n is not allowed)" });
    let want = desiredTunnel(mode, policy, status.tailnet === "up" && status.proxyReachable);
    let installError: string | undefined;
    if (want.action !== "down" && !(want.action === "up" ? t.tools : t.blockTools)) {
      this.opts.onProgress?.(`Installing the egress tunnel of computer "${id}" (${t.missing.join(", ")})…`);
      const r = await run(EGRESS_TUNNEL_INSTALL_COMMAND, 300_000);
      if (r.exitCode !== 0) {
        installError = `The full tunnel could not be installed (${t.missing.join(", ")} missing): ${why(r)}`;
        this.setInstallError(id, "tunnel", installError);
        // what block needs is there (only tun2socks is missing): the machine stays blocked
        if (!t.blockTools) return done({ ...base, state: "off", error: installError });
      } else {
        this.setInstallError(id, "tunnel");
        t = await look();
      }
    }
    // the uid exemption (no net_cls here): a tailscaled that does not run as the network user is
    // restarted as that user, and the proxy looked at again (at most once per check)
    let restartedTailnet = false;
    const restartTailnetIfNeeded = async () => {
      if (restartedTailnet || !tunnelNeedsTailnetRestart(t)) return;
      restartedTailnet = true;
      this.opts.onProgress?.(`Computer "${id}": tailscaled starts again as the network user ${EGRESS_NET_USER} (this VM exempts the tailnet by uid)…`);
      await run(TAILNET_RESTART_COMMAND, 60_000).catch(() => undefined);
      status = await this.ensureNow(host, ref);
      want = desiredTunnel(mode, policy, status.tailnet === "up" && status.proxyReachable);
      t = await look();
    };
    await restartTailnetIfNeeded();
    const exitOf = () => {
      const v = this.verified.get(id);
      return v?.directIp ? { directIp: v.directIp } : {};
    };
    // after a change (or once in a while), what an ordinary process of the VM goes out from
    const probeEgress = async (state: EgressTunnelStatus["state"], changed: boolean): Promise<{ ip?: string; checked: boolean }> => {
      const seen = this.applied.get(id);
      if (!changed && seen && seen.state === state && seen.target === target && this.now() - seen.at < EGRESS_VERIFY_TTL_MS) return { ip: seen.ip, checked: false };
      const ip = parseEgressProbe((await run(egressTunnelCommand("egress"), 30_000).catch(() => ({ stdout: "" }))).stdout);
      this.applied.set(id, { state, target, at: this.now(), ...(ip ? { ip } : {}) });
      return { ip, checked: true };
    };
    // the proxy does not answer (or the tunnel cannot carry traffic): the failure policy, applied and checked
    const failed = async (error?: string): Promise<{ status: TailnetStatus; tunnel: EgressTunnelStatus }> => {
      const state: EgressTunnelStatus["state"] = policy === "direct" ? "direct-fallback" : policy === "pause" ? "paused" : "blocked";
      const keep = { ...exitOf() };
      this.verified.delete(id);
      if (policy === "direct") {
        let changed = false;
        if (tunnelPresent(t)) {
          const r = await run(egressTunnelCommand("down"), 60_000);
          if (r.exitCode !== 0) return done({ ...base, state: "off", ...keep, error: `${error ? `${error}; ` : ""}the tunnel could not be taken down: ${why(r)}` });
          this.tunnelSeen.set(id, { fullmode: false, tunv: true });
          t = await look();
          changed = true;
        }
        if (tunnelPresent(t) && (t.rulesOk || t.route !== "none")) {
          return done({ ...base, state: "off", ...keep, error: `${error ? `${error}; ` : ""}the tunnel's routes are still there after taking it down` });
        }
        const seen = await probeEgress(state, changed);
        return done({ ...base, state, ...keep, ...(seen.ip ? { exitIp: seen.ip } : {}), ...(error ? { error } : {}) });
      }
      let changed = false;
      if (!tunnelHealthy(t, "block")) {
        const r = await run(egressTunnelCommand("block"), 90_000);
        if (r.exitCode !== 0) return done({ ...base, state: "off", ...keep, error: `${error ? `${error}; ` : ""}the machine could not be blocked: ${why(r)}` });
        this.markTunnelUsed(id);
        this.tunnelSeen.set(id, { fullmode: true, tunv: true });
        t = await look();
        changed = true;
        await restartTailnetIfNeeded();
      } else if (tunnelNeedsExempt(t)) await run(egressTunnelCommand("exempt"), 30_000);
      if (t.route !== "block" || !t.rulesOk) {
        return done({ ...base, state: "off", ...keep, error: `${error ? `${error}; ` : ""}the blocking routes are not in place (table ${EGRESS_TUNNEL_TABLE}: ${t.route}, rules ${t.rules})` });
      }
      await syncDirect();
      const seen = await probeEgress(state, changed);
      if (seen.ip) {
        return done({ ...base, state: "off", ...keep, error: `${error ? `${error}; ` : ""}blocked, but the machine still goes out from ${seen.ip}` });
      }
      return done({ ...base, state, ...keep, ...(error ? { error } : {}) });
    };
    // blocked: why (a binary download that failed, Tailscale missing, the tailnet or the proxy down)
    if (want.action !== "up") return failed(this.installError(id) ?? status.error);
    if (installError) return failed(`${installError}. The tunnel comes up once it is installed (tried again on the next check)`);
    // the proxy answers: all traffic through it
    let changed = false;
    if (!tunnelHealthy(t, "full")) {
      this.opts.onProgress?.(`Computer "${id}": all its traffic now goes out through the egress proxy (full tunnel)…`);
      const r = await run(egressTunnelCommand("up"), 90_000);
      if (r.exitCode !== 0) {
        t = await look().catch(() => t);
        return failed(`The full tunnel could not be set up: ${why(r)}`);
      }
      this.markTunnelUsed(id);
      this.tunnelSeen.set(id, { fullmode: true, tunv: true });
      changed = true;
      t = await look().catch(() => t);
      await restartTailnetIfNeeded();
      if (!(status.tailnet === "up" && status.proxyReachable)) return failed(status.error ?? "The proxy does not answer since tailscaled started again");
    } else if (tunnelNeedsExempt(t)) await run(egressTunnelCommand("exempt"), 30_000);
    await syncDirect();
    const last = this.verified.get(id);
    if (!changed && last && last.target === target && this.now() - last.at < EGRESS_VERIFY_TTL_MS) {
      return done({ ...base, state: "active", ...(last.exitIp ? { exitIp: last.exitIp } : {}), ...(last.directIp ? { directIp: last.directIp } : {}), verifiedAt: new Date(last.at).toISOString() });
    }
    // end to end: right after the switch a few connections may still go out directly (seen live),
    // so "active" only once the address seen through the tunnel is the proxy's (or at least not the provider's)
    let ips: ReturnType<typeof parseExitIps> = {};
    for (let i = 0; i < 3; i++) {
      ips = parseExitIps((await run(egressTunnelCommand("ip"), 45_000)).stdout);
      if (ips.tunnel && (ips.tunnel === ips.proxy || (!ips.proxy && ips.direct && ips.tunnel !== ips.direct))) break;
      if (i < 2) await sleep(this.opts.tunnelRetryMs ?? 1_500);
    }
    const directIp = ips.direct ? { directIp: ips.direct } : {};
    const withDirect = (out: { status: TailnetStatus; tunnel: EgressTunnelStatus }) => ({ ...out, tunnel: { ...out.tunnel, ...directIp } });
    if (ips.tunnel && ips.direct && ips.tunnel === ips.direct) {
      t = await look().catch(() => t);
      return withDirect(await failed(`Traffic still goes out from the provider's address ${ips.direct} through the tunnel`));
    }
    if (!ips.tunnel && ips.proxy) {
      t = await look().catch(() => t);
      return withDirect(await failed(`Nothing goes out through the tunnel (the proxy answers, as ${ips.proxy})`));
    }
    if (!ips.tunnel) {
      // the address service did not answer at all: the tunnel is up, its exit address not verified
      return done({ ...base, state: "active", ...directIp, error: `The exit address could not be verified (${new URL(EGRESS_IP_URL).host} did not answer)` });
    }
    const at = this.now();
    this.verified.set(id, { at, target, exitIp: ips.tunnel, ...(ips.direct ? { directIp: ips.direct } : {}) });
    return done({ ...base, state: "active", exitIp: ips.tunnel, ...directIp, verifiedAt: new Date(at).toISOString() });
  }

  /**
   * Fail closed before anything runs on a computer with egressMode "full" and a "block" / "pause"
   * policy (it started, resumed, or is used for the first time by this process): the blocking
   * routes (`tunnel.sh block`: tailscaled and DNS stay exempt), unless its tunnel is already up or
   * blocking (a memory snapshot wake brings it back). The tunnel itself comes up on the next
   * ensure(). Policy "direct": nothing (it goes out directly until the tunnel is set up, and the
   * result says so). Done once per computer per process until it starts again (invalidate with
   * restored). Never throws.
   */
  failClosed(host: TailnetHost, ref: TailnetEgressRef): Promise<{ state: "blocked" | "tunnel" | "direct" | "skipped" | "off"; error?: string }> {
    if (ref.mode !== "full") return Promise.resolve({ state: "skipped" });
    if (refFailurePolicy(ref) === "direct") return Promise.resolve({ state: "direct" });
    const id = ref.computerId;
    const until = this.failClosedDone.get(id);
    if (until !== undefined && this.now() < until) return Promise.resolve({ state: "skipped" });
    const running = this.failClosedInflight.get(id);
    if (running) return running;
    const p = this.failClosedNow(host, ref).then((r) => {
      // done: until the computer starts again; not possible (no root, install failed): looked at again in a minute
      this.failClosedDone.set(id, r.state === "blocked" || r.state === "tunnel" ? Number.POSITIVE_INFINITY : this.now() + 60_000);
      return r;
    }).finally(() => this.failClosedInflight.delete(id));
    this.failClosedInflight.set(id, p);
    return p;
  }

  private async failClosedNow(host: TailnetHost, ref: TailnetEgressRef): Promise<{ state: "blocked" | "tunnel" | "off"; error?: string }> {
    const id = ref.computerId;
    const run = (command: string, timeoutMs: number) => host.exec(command, { timeoutMs });
    const why = (r: { stdout: string; stderr: string; exitCode: number }) => (r.stderr || r.stdout).trim().slice(-400) || `exit ${r.exitCode}`;
    try {
      await host.writeFile(EGRESS_TUNNEL_SCRIPT_FILE, enc(EGRESS_TUNNEL_SCRIPT));
      this.tunnelSeen.set(id, { fullmode: this.tunnelSeen.get(id)?.fullmode === true, tunv: true });
      const look = async () => parseTunnelInspection((await run(egressTunnelCommand("inspect"), 30_000)).stdout);
      let t = await look();
      if (!t.root) return { state: "off", error: "The full tunnel needs root in the VM (its commands run as another user, and sudo -n is not allowed): the machine is NOT blocked" };
      // a block that leaves the exemption no route (tunnel.sh v4's `unreachable` with the cgroup exemption) is set up again
      if (t.rulesOk && (t.route === "full" || (t.route === "block" && blockKeepsExemption(t)))) return { state: "tunnel" };
      if (!t.blockTools) {
        this.opts.onProgress?.(`Installing the egress tunnel of computer "${id}" (${t.missing.join(", ")}); it is blocked right after…`);
        const r = await run(EGRESS_TUNNEL_INSTALL_COMMAND, 300_000);
        if (r.exitCode !== 0) return { state: "off", error: `The full tunnel could not be installed (the machine is NOT blocked): ${why(r)}` };
        t = await look();
      }
      const r = await run(egressTunnelCommand("block"), 90_000);
      if (r.exitCode !== 0) return { state: "off", error: `The machine could not be blocked: ${why(r)}` };
      // the owner's direct destinations stay reachable while blocked (best effort: the next check repeats it)
      if (ref.direct?.length) await run(egressTunnelCommand("direct", ref.direct), 60_000).catch(() => undefined);
      this.markTunnelUsed(id);
      this.tunnelSeen.set(id, { fullmode: true, tunv: true });
      this.opts.onProgress?.(`Computer "${id}": blocked until its egress proxy answers (failure policy ${refFailurePolicy(ref)})`);
      return { state: "blocked" };
    } catch (err) {
      return { state: "off", error: (err as Error).message ?? String(err) };
    }
  }

  /** The tunnel's state as it is in the VM, nothing changed (status for people and Polpo). */
  private async observeTunnel(host: TailnetHost, ref: TailnetEgressRef, status: TailnetStatus, ins: Inspection): Promise<EgressTunnelStatus> {
    const mode: EgressMode = ref.mode === "full" ? "full" : "browser";
    const policy = refFailurePolicy(ref);
    const checkedAt = new Date(this.now()).toISOString();
    const reachable = status.tailnet === "up" && status.proxyReachable;
    const base = { mode, failurePolicy: policy, checkedAt };
    if (mode === "browser") return { ...base, state: desiredTunnel(mode, policy, reachable).state };
    if (ins.tunv === undefined) {
      return policy === "direct"
        ? { ...base, state: "direct-fallback", error: "The full tunnel is not set up yet: traffic goes out directly from the provider's address until it is (failure policy direct; on the next check, or the computer's next use)" }
        : { ...base, state: "off", error: "The full tunnel is not set up yet and the machine is not blocked: traffic goes out directly until the next check" };
    }
    let t: TunnelInspection;
    try {
      t = parseTunnelInspection((await host.exec(egressTunnelCommand("inspect"), { timeoutMs: 30_000 })).stdout);
    } catch (err) {
      return { ...base, state: "off", error: (err as Error).message };
    }
    // what the machine does: a full route carries traffic as long as the forwarder answers, to
    // whatever proxy it points at (after a proxy change: the old one until the next check)
    const state = observedTunnelState(t, mode, policy, ins.probe === true);
    const wantTarget = `${ref.proxyHost}:${ref.proxyPort}`;
    const v = this.verified.get(ref.computerId);
    const verifiedHere = v && v.target === checkKey(ref);
    const pending = desiredTunnel(mode, policy, reachable).state;
    let error: string | undefined;
    if (state === "active" && ins.target && ins.target !== wantTarget) error = `Traffic still goes out via the previous proxy ${ins.target}: it switches to ${wantTarget} on the next check`;
    else if (state === "off") error = "The full tunnel is not set up and the machine is not blocked: traffic goes out directly until the next check";
    else if (state !== pending) error = `The machine is ${state} now; ${pending} (failure policy ${policy}) is applied on the next check`;
    return {
      ...base, state, ...(t.method ? { exemption: t.method } : {}),
      ...(state === "active" && verifiedHere && v?.exitIp && !error ? { exitIp: v.exitIp, verifiedAt: new Date(v.at).toISOString() } : {}),
      ...(v?.directIp ? { directIp: v.directIp } : {}),
      ...(ref.direct?.length ? { direct: { domains: [...ref.direct], addresses: t.directRules } } : {}),
      ...(error ? { error } : {}),
    };
  }

  /** Leave the tailnet and stop the daemons (best effort). */
  async logout(host: TailnetHost, computerId?: string): Promise<void> {
    if (computerId) { this.invalidate(computerId); this.restored.delete(computerId); }
    await host.exec(TAILNET_LOGOUT_COMMAND, { timeoutMs: 30_000 }).catch(() => undefined);
  }

  /**
   * Look, then bring up what is missing. A stale node (restored from a memory snapshot, or
   * tailnetStaleReason while the proxy does not answer) is restarted cleanly and joins again; a
   * `tailscale up` that fails on a daemon that was already there gets the same treatment. At most
   * one restart per call: when it still fails, the error says why (the next call tries again).
   */
  private async ensureNow(host: TailnetHost, ref: TailnetEgressRef): Promise<TailnetStatus> {
    const checkedAt = new Date(this.now()).toISOString();
    let rejoinReason: string | undefined;
    const down = (error: string, extra: Partial<TailnetStatus> = {}): TailnetStatus => ({
      computerId: ref.computerId, tailnet: "down", proxyReachable: false, checkedAt,
      error: rejoinReason ? `Re-joining the tailnet (${rejoinReason}) failed: ${error}. It is tried again on the browser's next use` : error,
      ...extra,
    });
    let key: string | undefined;
    // whatever a command prints, the key never leaves this function
    const mask = (text: string) => (key ? createSecretMasker([key])(text) : text);
    const run = async (command: string, timeoutMs: number) => {
      const r = await host.exec(command, { timeoutMs });
      return { ...r, stdout: mask(r.stdout ?? ""), stderr: mask(r.stderr ?? "") };
    };
    const why = (r: { stdout: string; stderr: string; exitCode: number }) => (r.stderr || r.stdout).trim().slice(-400) || `exit ${r.exitCode}`;
    const look = async () => {
      const found = parseInspection((await run(TAILNET_INSPECT_COMMAND, 30_000)).stdout);
      this.tunnelSeen.set(ref.computerId, { fullmode: !!found.fullmode, ...(found.tunv !== undefined ? { tunv: found.tunv } : {}) });
      return found;
    };
    // a full tunnel is there (maybe blocking): a tailscaled or forwarder just (re)started joins its
    // direct cgroup at once, or it could not reach the tailnet through a blocked machine
    const exempt = async () => {
      if (this.tunnelSeen.get(ref.computerId)?.fullmode) await run(egressTunnelCommand("exempt"), 30_000).catch(() => undefined);
    };
    const restored = this.restored.delete(ref.computerId);
    try {
      let ins = await look();
      const target = `${ref.proxyHost}:${ref.proxyPort}`;
      // a tailscaled alive right after a start or resume came back from a memory snapshot: its
      // in-memory state and ephemeral node are from before the sleep (the node is likely gone from
      // the tailnet, and right after the resume it may still look fine): restarted ("always", the
      // process that woke it), or only when the proxy does not answer through it (task runners)
      const restartRestored = restored && (this.restoredRestart() === "always" || !answers(ins));
      let stale = ins.daemon && restartRestored ? "the computer was restored from a memory snapshot" : undefined;
      // the full tunnel exempts the tailnet by uid here (no net_cls): a tailscaled running as anyone
      // but the network user has no network once the tunnel is there
      if (!stale && ins.daemon && ins.tsuser === false) stale = `tailscaled must run as the network user ${EGRESS_NET_USER} (the full tunnel exempts the tailnet's own traffic by uid on this VM)`;
      if (!stale && ins.daemon && !answers(ins)) stale = tailnetStaleReason(ins.status);
      // steady state: everything runs and the proxy answers end to end
      if (!stale && ins.daemon && ins.forwarder && ins.target === target && answers(ins) && ins.status?.BackendState === "Running") {
        // an older forwarder.mjs (without the tunnel probe) is replaced for the next look
        if (ins.fwdv2 === false) await host.writeFile(TAILNET_FORWARDER_FILE, enc(TAILNET_FORWARDER_SCRIPT)).catch(() => undefined);
        return { computerId: ref.computerId, ...describeTailnet(ins.status, ref.proxyHost), proxyReachable: true, checkedAt };
      }
      if (!ins.bin) {
        this.opts.onProgress?.(`Installing Tailscale ${TAILSCALE_VERSION} in computer "${ref.computerId}"…`);
        // blocked by the full tunnel: the download goes through its exemption (tunnel.sh fetch), so the script must be current
        if (ins.tunv === false) {
          await host.writeFile(EGRESS_TUNNEL_SCRIPT_FILE, enc(EGRESS_TUNNEL_SCRIPT));
          this.tunnelSeen.set(ref.computerId, { fullmode: !!ins.fullmode, tunv: true });
        }
        const r = await run(TAILNET_INSTALL_COMMAND, 240_000);
        if (r.exitCode !== 0) {
          const error = `Tailscale is not installed in the VM and its download failed${ins.fullmode ? " (through the tailnet's exemption: the machine stays blocked)" : ""}: ${why(r)}. It is tried again on the next check`;
          this.setInstallError(ref.computerId, "tailscale", error);
          return down(error);
        }
        this.setInstallError(ref.computerId, "tailscale");
      }
      let restarts = 0;
      const restart = async (reason: string) => {
        restarts++;
        rejoinReason = reason;
        this.rejoining.set(ref.computerId, reason);
        this.opts.onProgress?.(`Computer "${ref.computerId}" is re-joining the tailnet (${reason})…`);
        const r = await run(TAILNET_RESTART_COMMAND, 60_000);
        if (r.exitCode !== 0) this.opts.onProgress?.(`Stopping the old tailnet daemons of "${ref.computerId}" did not finish cleanly: ${why(r)}`);
        ins = await look();
      };
      if (stale) await restart(stale);
      for (;;) {
        let started = false;
        if (!ins.daemon) {
          const r = await run(TAILNET_DAEMON_COMMAND, 30_000);
          if (r.exitCode !== 0) return down(`tailscaled could not start: ${why(r)}`);
          started = true;
          ins = await look();
          await exempt();
        }
        if (ins.status?.BackendState !== "Running") {
          // blocked (a machine blocked before it joined: recreated by recover / reset): tailscaled
          // joins with the block still in place, exempt (never by lowering the block for everything)
          if (!started) await exempt();
          key = await readAuthKey(ref, this.opts.vaultStore ?? vaultStore);
          if (!key) return down(`No Tailscale auth key in the vault entry ${ref.authKey.owner} / ${ref.authKey.service} (settings.tailscale.authKey)`);
          if (!rejoinReason) this.opts.onProgress?.(`Computer "${ref.computerId}" is joining the tailnet as ${ref.hostname}…`);
          let failed: string | undefined;
          try {
            await host.writeFile(TAILNET_AUTH_KEY_FILE, enc(key));
            const r = await run(tailnetUpCommand(ref.hostname, ref.tags, ref.ssh === true), 90_000);
            if (r.exitCode !== 0) failed = `tailscale up failed: ${why(r)}`;
          } finally {
            // the up command removes it; this covers an upload or a command that did not get that far
            await host.exec(`rm -f ${TAILNET_AUTH_KEY_FILE}`, { timeoutMs: 15_000 }).catch(() => undefined);
          }
          if (failed) {
            // a daemon from before (maybe stuck in an old state): once more from a clean start
            if (!started && restarts === 0) { await restart(failed); continue; }
            return down(`${failed} (check the auth key in the vault, that it is reusable and not expired, and that the tailnet's ACL lets ${ref.tags.length ? ref.tags.join(", ") : "this node"} join)`);
          }
          ins = await look();
        }
        if (ins.forwarder && ins.target === target && ins.tunnel === true && ins.probe === false) {
          // the tunnel works but the forwarder does not relay: only the forwarder starts again
          await run(TAILNET_FORWARDER_STOP_COMMAND, 30_000);
          ins = { ...ins, forwarder: false };
        }
        if (!ins.forwarder || ins.target !== target || ins.fwdv2 === false) {
          await host.writeFile(TAILNET_FORWARDER_FILE, enc(TAILNET_FORWARDER_SCRIPT));
          if (!ins.forwarder || ins.target !== target) {
            const r = await run(tailnetForwarderCommand(ref.proxyHost, ref.proxyPort), 30_000);
            if (r.exitCode !== 0) return down(`The tailnet forwarder could not start: ${why(r)}`, describeTailnet(ins.status, ref.proxyHost));
            await exempt();
          }
          ins = await look();
        }
        const desc = describeTailnet(ins.status, ref.proxyHost);
        const reachable = desc.tailnet === "up" && answers(ins);
        // still no answer from a node that looks stale: one clean restart, then a last look
        const staleNow = reachable || restarts > 0 ? undefined : tailnetStaleReason(ins.status);
        if (staleNow) { await restart(staleNow); continue; }
        if (reachable) return { computerId: ref.computerId, ...desc, proxyReachable: true, checkedAt };
        const problem = desc.tailnet !== "up"
          ? "The tailnet is not up yet"
          : `The proxy ${target} does not answer through the tailnet (its machine may be off, or the ACL does not allow this node)`;
        const stillStale = tailnetStaleReason(ins.status);
        return rejoinReason
          ? down(stillStale ? `${problem}; the node is still stale (${stillStale})` : problem, desc)
          : { computerId: ref.computerId, ...desc, proxyReachable: false, checkedAt, error: problem };
      }
    } catch (err) {
      return down(mask((err as Error).message ?? String(err)));
    }
  }
}

/** One runtime per process: the browser tools, the computers' start hook and the status share it. */
export const tailnetEgress = new TailnetEgress();

/**
 * A computer started, resumed or was created: its daemons may be gone, or (a resume from a memory
 * snapshot, Daytona v2 hibernation, a paused VM) back from before the sleep with a node the
 * tailnet has removed. Forget its last check, mark it restored (a tailscaled found alive is
 * restarted and joins again) and, when it goes out through the tailnet, bring the tailnet up in
 * the background (the browser waits for it anyway on its next use).
 *
 * egressMode "full" with a "block" / "pause" policy fails closed first: the returned promise ends
 * once the machine is blocked (or found tunnelled), so the computer manager hands the machine out
 * (exec, runs, harnesses) only after that. Bounded by FAIL_CLOSED_DEADLINE_MS; never throws.
 */
export async function onComputerStarted(computer: { id: string; kind: string; egress?: string }, host: TailnetHost, log?: (message: string) => void): Promise<void> {
  tailnetEgress.invalidate(computer.id, { restored: true });
  const egress = computer.egress ? egressFor?.(computer) : undefined;
  if (!egress?.tailnet) {
    // its egress was removed while a full tunnel was there (a memory snapshot brings it back): taken down
    if (tailnetEgress.tunnelUsed(computer.id)) void tailnetEgress.tunnelDown(host, computer.id).catch(() => undefined);
    return;
  }
  await failClosedWithin(computer.id, host, egress.tailnet, log);
  void tailnetEgress.ensure(host, egress.tailnet).catch(() => undefined);
}

/** How long a start waits for the machine to be blocked (installing iproute2 / nftables included). */
export const FAIL_CLOSED_DEADLINE_MS = 330_000;

async function failClosedWithin(computerId: string, host: TailnetHost, ref: TailnetEgressRef, log?: (message: string) => void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{ state: "off"; error: string }>((resolve) => {
    timer = setTimeout(() => resolve({ state: "off", error: `not blocked within ${Math.round(FAIL_CLOSED_DEADLINE_MS / 1000)} s` }), FAIL_CLOSED_DEADLINE_MS);
    timer.unref?.();
  });
  const r = await Promise.race([tailnetEgress.failClosed(host, ref), deadline]).catch((err) => ({ state: "off" as const, error: (err as Error).message }));
  if (timer) clearTimeout(timer);
  if (r.state === "direct") log?.(`Computer "${computerId}": its traffic goes out directly from the provider's address until the full tunnel is set up (failure policy direct)`);
  else if (r.state === "off") log?.(`Computer "${computerId}": it could not be blocked before use (failure policy ${refFailurePolicy(ref)})${r.error ? `: ${r.error}` : ""}`);
}

/**
 * A computer about to be used that was already running (not started by this process): with
 * egressMode "full" and a "block" / "pause" policy, blocked first unless its tunnel is already up
 * or blocking (once per computer per process; tailnetEgress.failClosed). Never throws.
 */
export async function guardComputerEgress(computer: { id: string; kind: string; egress?: string }, host: TailnetHost, log?: (message: string) => void): Promise<void> {
  const egress = computer.egress ? egressFor?.(computer) : undefined;
  if (egress?.tailnet?.mode !== "full" || refFailurePolicy(egress.tailnet) === "direct") return;
  await failClosedWithin(computer.id, host, egress.tailnet, log);
}
