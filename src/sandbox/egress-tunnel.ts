/**
 * Full-machine egress for remote computers (settings.computers[].egressMode "full"): ALL the VM's
 * traffic (harnesses, shell, git, npm, scripts, the browser) goes out through the computer's
 * egress proxy, transparently, through a TUN device and tun2socks pointed at the tailnet
 * forwarder (socks5://127.0.0.1:1081, src/sandbox/tailnet-egress.ts). Settings and rules:
 * packages/core/src/tailnet.ts (EgressMode, EgressFailurePolicy).
 *
 * In the VM (root: Daytona runs commands as root; elsewhere `sudo -n`), the script
 * TAILNET_DIR/tunnel.sh (EGRESS_TUNNEL_SCRIPT, uploaded through the provider's file API):
 *   - a net_cls cgroup (v1, mounted at /sys/fs/cgroup/net_cls even on cgroup v2 hosts) with
 *     classid 0x00770001 holding tailscaled, the forwarder and tun2socks: nft marks their packets
 *     (and DNS) 0x77, and marked packets keep the main routing table (they go out directly: the
 *     tailnet itself, and tun2socks' own connection to the forwarder);
 *   - nft table inet polpo_egress: the mark (route hook, so marked packets are routed again), and
 *     IPv6 out of anything but loopback rejected (only IPv4 is tunnelled: no IPv6 leak);
 *   - rp_filter loose (2) on all / default / the uplink;
 *   - device polpo0 (198.18.0.1/15) and tun2socks v2.6.0 on it (`-loglevel warn`: "warning" is
 *     fatal), started from a shell that first joins the cgroup;
 *   - table 77: `default dev polpo0 src <uplink address>` (the source MUST be the uplink's: packets
 *     rerouted after the mark otherwise keep 198.18.0.1 and break, DNS first); in "block" it is
 *     `unreachable default` instead (nothing goes out, fails fast);
 *   - ip rules: 100 fwmark 0x77 → main; 101-104 replies from the providers' control daemons
 *     (source ports) → main; 105/106 DNS → main; 110 169.254.0.0/16 (Daytona's control traffic
 *     arrives from there) → main; 111 the uplink's subnet → main; 112 loopback → main; 120 → 77.
 *
 * Every action is idempotent and repairs only what is missing: a Daytona v2 wake from a memory
 * snapshot brings everything back as it was, except a tailscaled that ensure() restarted (its new
 * pid joins the cgroup again: `exempt`). Teardown (`down`) removes the rules first (so traffic goes
 * direct at once), then table 77, the nft table, tun2socks (by pid file, never by name) and the
 * device. Not tunnelled: UDP other than DNS (QUIC falls back to TCP), DNS itself (to the VM's
 * resolvers, directly), IPv6 (rejected).
 *
 * Nothing secret goes through these commands: the proxy is the local forwarder.
 */
import type { EgressFailurePolicy, EgressMode } from "@polpo-ai/core/sandbox";

/** Pinned tun2socks release (the runner images install the same one; a test checks they match). */
export const TUN2SOCKS_VERSION = "2.6.0";
/** SHA-256 of tun2socks-linux-<arch>.zip from github.com/xjasonlyu/tun2socks/releases. */
export const TUN2SOCKS_SHA256: Readonly<Record<"amd64" | "arm64", string>> = {
  amd64: "2c4d9891ca898ecb2b582d158612d44c66793008328852b3465b77828c867e77",
  arm64: "a5b326f79585851a7518b1072e1e2610d0a1ca6803b92f0630fcf97c035b5c81",
};
/** Same folder as the tailnet runtime (tailnet-egress.ts TAILNET_DIR). */
const DIR = "/tmp/polpo-tailnet";
export const EGRESS_TUNNEL_SCRIPT_FILE = `${DIR}/tunnel.sh`;
/** What the VM's tunnel.sh must contain to be current (an older one is uploaded again). */
export const EGRESS_TUNNEL_SCRIPT_VERSION = "polpo-tunnel v1";
export const EGRESS_TUNNEL_DEVICE = "polpo0";
export const EGRESS_TUNNEL_TABLE = 77;
export const EGRESS_TUNNEL_MARK = "0x77";
export const EGRESS_TUNNEL_CLASSID = "0x00770001";
export const EGRESS_TUNNEL_NFT_TABLE = "polpo_egress";
/** ip rule preferences the tunnel owns (removed by `down`). */
export const EGRESS_TUNNEL_RULE_PREFS = [100, 101, 102, 103, 104, 105, 106, 110, 111, 112, 120] as const;
/**
 * Source ports of the providers' control daemons whose replies must keep the main table (inbound
 * connections from outside the uplink's subnet): Daytona's daemon (2280, 2281) and terminal
 * (22220), E2B's envd (49983), the live view's websockify (6080).
 */
export const EGRESS_TUNNEL_CONTROL_PORTS = ["2280-2281", "22220", "49983", "6080"] as const;
/** Where the exit address is asked (plain text). */
export const EGRESS_IP_URL = "https://api.ipify.org";
/** How long an end-to-end verification (exit address through the tunnel = through the proxy) is trusted. */
export const EGRESS_VERIFY_TTL_MS = 10 * 60_000;

/**
 * The script in the VM: `sh tunnel.sh up | block | down | exempt | inspect | ip`. POSIX sh, run as
 * root. `up`: the full tunnel (the default route of table 77 through the device); `block`: the
 * same rules with `unreachable default` (fail closed); `exempt`: tailscaled, the forwarder and
 * tun2socks into the direct cgroup (after a restart); `inspect`: key=value lines of what is there;
 * `ip`: the public address seen through the tunnel, through the proxy and directly.
 */
export const EGRESS_TUNNEL_SCRIPT = `#!/bin/sh
# ${EGRESS_TUNNEL_SCRIPT_VERSION}: all of this VM's traffic out through the egress proxy (src/sandbox/egress-tunnel.ts)
# usage: tunnel.sh up | block | down | exempt | inspect | ip
D=${DIR}
CG=/sys/fs/cgroup/net_cls
CGD=$CG/polpo-direct
CLASSID=${EGRESS_TUNNEL_CLASSID}
MARK=${EGRESS_TUNNEL_MARK}
TABLE=${EGRESS_TUNNEL_TABLE}
DEV=${EGRESS_TUNNEL_DEVICE}
NFT=${EGRESS_TUNNEL_NFT_TABLE}
TUNADDR=198.18.0.1/15
PROXY=socks5://127.0.0.1:1081
PREFS="${EGRESS_TUNNEL_RULE_PREFS.join(" ")}"
alive() { [ -f "$1" ] && kill -0 "$(cat "$1" 2>/dev/null)" 2>/dev/null; }
t2sbin() { command -v tun2socks 2>/dev/null || { [ -x "$D/bin/tun2socks" ] && echo "$D/bin/tun2socks"; }; }
has() { ip -4 rule show 2>/dev/null | grep -q "^$1:"; }
uplink() { ip -4 route show table main default 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="dev"){print $(i+1); exit}}'; }
upaddr() { ip -4 -o addr show dev "$1" 2>/dev/null | awk '{print $4; exit}'; }
upnet() { ip -4 route show table main dev "$1" scope link 2>/dev/null | awk '$1 ~ /\\// {print $1; exit}'; }
need() {
  [ "$(id -u)" = 0 ] || { echo "the egress tunnel needs root" >&2; return 2; }
  command -v ip >/dev/null 2>&1 || { echo "iproute2 is not installed" >&2; return 2; }
  command -v nft >/dev/null 2>&1 || { echo "nftables is not installed" >&2; return 2; }
  [ -n "$(t2sbin)" ] || { echo "tun2socks is not installed" >&2; return 2; }
  [ -c /dev/net/tun ] || { mkdir -p /dev/net && mknod /dev/net/tun c 10 200 2>/dev/null; } || { echo "/dev/net/tun is not available" >&2; return 2; }
}
cgroup() {
  mkdir -p "$CG" 2>/dev/null
  if ! grep -q " $CG cgroup " /proc/mounts 2>/dev/null; then
    mount -t cgroup -o net_cls net_cls "$CG" 2>/dev/null || { echo "the net_cls cgroup cannot be mounted" >&2; return 1; }
  fi
  mkdir -p "$CGD" 2>/dev/null && echo "$CLASSID" > "$CGD/net_cls.classid" || { echo "the direct cgroup cannot be set up" >&2; return 1; }
}
exempt() {
  for p in tailscaled fwd t2s; do
    if alive "$D/$p.pid"; then P=$(cat "$D/$p.pid"); grep -qx "$P" "$CGD/cgroup.procs" 2>/dev/null || echo "$P" > "$CGD/cgroup.procs" 2>/dev/null || true; fi
  done
}
nftup() {
  nft list table inet "$NFT" >/dev/null 2>&1 && return 0
  nft -f - <<EOF
table inet $NFT {
  chain out {
    type route hook output priority mangle; policy accept;
    meta cgroup $CLASSID meta mark set $MARK
    udp dport 53 meta mark set $MARK
    tcp dport 53 meta mark set $MARK
  }
  chain v6 {
    type filter hook output priority 0; policy accept;
    meta nfproto ipv6 oifname != "lo" meta mark != $MARK reject
  }
}
EOF
}
rpf() { for i in all default "$1"; do sysctl -qw "net.ipv4.conf.$i.rp_filter=2" 2>/dev/null || echo 2 > "/proc/sys/net/ipv4/conf/$i/rp_filter" 2>/dev/null || true; done; }
tunup() {
  ip link show "$DEV" >/dev/null 2>&1 || ip tuntap add dev "$DEV" mode tun || return 1
  ip -4 addr show dev "$DEV" 2>/dev/null | grep -q " \${TUNADDR%/*}/" || ip addr add "$TUNADDR" dev "$DEV" || return 1
  ip link set "$DEV" up
}
t2sup() {
  alive "$D/t2s.pid" && return 0
  T=$(t2sbin); S=$(command -v setsid 2>/dev/null || true)
  $S nohup sh -c 'echo $$ > "$1/cgroup.procs" 2>/dev/null; exec "$2" -device "$3" -proxy "$4" -loglevel warn' t2s "$CGD" "$T" "$DEV" "$PROXY" >"$D/tun2socks.log" 2>&1 </dev/null &
  echo $! > "$D/t2s.pid"
  sleep 0.5
  alive "$D/t2s.pid" || { echo "tun2socks did not start: $(tail -c 400 "$D/tun2socks.log" 2>/dev/null)" >&2; return 1; }
}
rules() {
  has 100 || ip -4 rule add pref 100 fwmark $MARK lookup main
  n=101; for p in ${EGRESS_TUNNEL_CONTROL_PORTS.join(" ")}; do has $n || ip -4 rule add pref $n ipproto tcp sport "$p" lookup main; n=$((n+1)); done
  has 105 || ip -4 rule add pref 105 ipproto udp dport 53 lookup main
  has 106 || ip -4 rule add pref 106 ipproto tcp dport 53 lookup main
  has 110 || ip -4 rule add pref 110 to 169.254.0.0/16 lookup main
  [ -z "$1" ] || has 111 || ip -4 rule add pref 111 to "$1" lookup main
  has 112 || ip -4 rule add pref 112 to 127.0.0.0/8 lookup main
  has 120 || ip -4 rule add pref 120 lookup $TABLE
}
up() {
  need || return $?
  U=$(uplink); [ -n "$U" ] || { echo "no default route in the main table" >&2; return 1; }
  A=$(upaddr "$U"); SRC=\${A%/*}; [ -n "$SRC" ] || { echo "$U has no IPv4 address" >&2; return 1; }
  cgroup || return 1
  exempt
  nftup || { echo "the nft rules could not be added" >&2; return 1; }
  rpf "$U"
  tunup || { echo "the $DEV device could not be set up" >&2; return 1; }
  if [ "$1" = full ]; then
    t2sup || return 1
    ip route replace default dev "$DEV" src "$SRC" table $TABLE || return 1
  else
    # block: tun2socks may stay (or be) down; nothing reaches the device
    ip route replace unreachable default table $TABLE 2>/dev/null || { ip route del default table $TABLE 2>/dev/null; ip route add unreachable default table $TABLE; } || return 1
  fi
  exempt
  rules "$(upnet "$U")"
  has 120 || { echo "the routing rules could not be added" >&2; return 1; }
  printf '%s' "$1" > "$D/tunnel.mode"
  echo "tunnel=$1"
}
down() {
  for p in $PREFS; do i=0; while has $p && [ $i -lt 10 ]; do ip -4 rule del pref $p 2>/dev/null; i=$((i+1)); done; done
  ip route flush table $TABLE 2>/dev/null
  nft delete table inet "$NFT" 2>/dev/null
  if alive "$D/t2s.pid"; then P=$(cat "$D/t2s.pid"); kill "$P" 2>/dev/null; i=0
    while kill -0 "$P" 2>/dev/null && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done; kill -9 "$P" 2>/dev/null; fi
  rm -f "$D/t2s.pid" "$D/tunnel.mode"
  ip link del "$DEV" 2>/dev/null
  echo tunnel=down
  return 0
}
inspect() {
  if [ "$(id -u)" = 0 ]; then echo root=1; else echo root=0; fi
  if command -v ip >/dev/null 2>&1; then echo ip=1; else echo ip=0; fi
  if command -v nft >/dev/null 2>&1; then echo nft=1; else echo nft=0; fi
  if [ -n "$(t2sbin)" ]; then echo t2sbin=1; else echo t2sbin=0; fi
  if [ -c /dev/net/tun ]; then echo devtun=1; else echo devtun=0; fi
  if ip link show "$DEV" 2>/dev/null | grep -q '[<,]UP[,>]'; then echo dev=1; else echo dev=0; fi
  if alive "$D/t2s.pid"; then echo t2s=1; else echo t2s=0; fi
  n=0; for p in $PREFS; do has $p && n=$((n+1)); done; echo "rules=$n"
  if has 100 && has 120; then echo rulesok=1; else echo rulesok=0; fi
  R=$(ip -4 route show table $TABLE 2>/dev/null)
  case "$R" in *unreachable*) echo route=block;; *"dev $DEV"*) echo route=full;; *) echo route=none;; esac
  if nft list table inet "$NFT" >/dev/null 2>&1; then echo nfttable=1; else echo nfttable=0; fi
  if grep -q " $CG cgroup " /proc/mounts 2>/dev/null && [ -d "$CGD" ]; then echo cgroup=1; else echo cgroup=0; fi
  for p in tailscaled fwd t2s; do if alive "$D/$p.pid"; then if grep -qx "$(cat "$D/$p.pid")" "$CGD/cgroup.procs" 2>/dev/null; then echo "cg_$p=1"; else echo "cg_$p=0"; fi; fi; done
  echo "mode=$(cat "$D/tunnel.mode" 2>/dev/null)"
}
ipcheck() {
  echo "tunnel=$(curl -fsS --max-time 10 ${EGRESS_IP_URL} 2>/dev/null)"
  echo "proxy=$(curl -fsS --max-time 10 --socks5-hostname 127.0.0.1:1081 ${EGRESS_IP_URL} 2>/dev/null)"
  if [ -d "$CGD" ] && [ "$(id -u)" = 0 ]; then
    echo "direct=$(sh -c 'echo $$ > "$1/cgroup.procs" 2>/dev/null; exec curl -fsS --max-time 10 "$2"' x "$CGD" ${EGRESS_IP_URL} 2>/dev/null)"
  fi
}
case "$1" in
  up) up full;;
  block) up block;;
  down) down;;
  exempt) cgroup && exempt;;
  inspect) inspect;;
  ip) ipcheck;;
  *) echo "usage: tunnel.sh up | block | down | exempt | inspect | ip" >&2; exit 64;;
esac
`;

/** Run an action of the VM's tunnel.sh as root (sudo -n when the commands run as another user). */
export function egressTunnelCommand(action: "up" | "block" | "down" | "exempt" | "inspect" | "ip"): string {
  const f = EGRESS_TUNNEL_SCRIPT_FILE;
  return `if [ "$(id -u)" = 0 ]; then sh ${f} ${action}; elif command -v sudo >/dev/null 2>&1; then sudo -n sh ${f} ${action}; else sh ${f} ${action}; fi`;
}

/**
 * iproute2, nftables (apt, when missing) and the pinned tun2socks (into TAILNET_DIR/bin, its
 * SHA-256 checked; unzipped with unzip, python3 or busybox): for VMs not made from the runner image.
 */
export const EGRESS_TUNNEL_INSTALL_COMMAND =
  `set -e; D=${DIR}; mkdir -p "$D/bin"; chmod 700 "$D"; SUDO=""; [ "$(id -u)" = 0 ] || SUDO="sudo -n"; `
  + `if ! command -v ip >/dev/null 2>&1 || ! command -v nft >/dev/null 2>&1; then `
  + `command -v apt-get >/dev/null 2>&1 || { echo "iproute2 and nftables are not installed, and there is no apt-get to install them" >&2; exit 2; }; `
  + `$SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null; $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends iproute2 nftables >/dev/null; fi; `
  + `if ! command -v tun2socks >/dev/null 2>&1 && [ ! -x "$D/bin/tun2socks" ]; then `
  + `case "$(uname -m)" in x86_64|amd64) A=amd64; SUM=${TUN2SOCKS_SHA256.amd64};; aarch64|arm64) A=arm64; SUM=${TUN2SOCKS_SHA256.arm64};; `
  + `*) echo "tun2socks: unsupported architecture $(uname -m)" >&2; exit 2;; esac; `
  + `F=tun2socks-linux-$A; curl -fsSL --retry 2 -o "$D/t2s.zip" "https://github.com/xjasonlyu/tun2socks/releases/download/v${TUN2SOCKS_VERSION}/$F.zip"; `
  + `if ! echo "$SUM  $D/t2s.zip" | sha256sum -c - >/dev/null 2>&1; then rm -f "$D/t2s.zip"; echo "tun2socks download: checksum mismatch" >&2; exit 3; fi; `
  + `rm -rf "$D/t2s"; mkdir -p "$D/t2s"; `
  + `if command -v unzip >/dev/null 2>&1; then unzip -q -o "$D/t2s.zip" -d "$D/t2s"; `
  + `elif command -v python3 >/dev/null 2>&1; then python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$D/t2s.zip" "$D/t2s"; `
  + `else busybox unzip -q -o "$D/t2s.zip" -d "$D/t2s"; fi; `
  + `mv "$D/t2s/$F" "$D/bin/tun2socks"; chmod 755 "$D/bin/tun2socks"; rm -rf "$D/t2s" "$D/t2s.zip"; fi; `
  + `echo installed`;

/** What tunnel.sh inspect found. */
export interface TunnelInspection {
  root: boolean;
  /** iproute2, nftables, tun2socks and /dev/net/tun are there. */
  tools: boolean;
  missing: string[];
  device: boolean;
  tun2socks: boolean;
  /** How many of the tunnel's ip rules exist, and whether the mark (100) and the catch-all (120) do. */
  rules: number;
  rulesOk: boolean;
  route: "full" | "block" | "none";
  nftTable: boolean;
  cgroup: boolean;
  /** Each running helper (tailscaled, fwd, t2s) is in the direct cgroup. */
  exempt: Partial<Record<"tailscaled" | "fwd" | "t2s", boolean>>;
  /** What the last up / block wrote ("" when none). */
  mode: string;
}

const kvOf = (stdout: string) => Object.fromEntries(stdout.split("\n").map((l) => l.trim()).filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

export function parseTunnelInspection(stdout: string): TunnelInspection {
  const kv = kvOf(stdout);
  const missing = [
    ...(kv.ip === "1" ? [] : ["iproute2"]),
    ...(kv.nft === "1" ? [] : ["nftables"]),
    ...(kv.t2sbin === "1" ? [] : ["tun2socks"]),
  ];
  const exempt: TunnelInspection["exempt"] = {};
  for (const p of ["tailscaled", "fwd", "t2s"] as const) if (kv[`cg_${p}`] !== undefined) exempt[p] = kv[`cg_${p}`] === "1";
  return {
    root: kv.root === "1",
    tools: missing.length === 0,
    missing,
    device: kv.dev === "1",
    tun2socks: kv.t2s === "1",
    rules: Number(kv.rules) || 0,
    rulesOk: kv.rulesok === "1",
    route: kv.route === "full" || kv.route === "block" ? kv.route : "none",
    nftTable: kv.nfttable === "1",
    cgroup: kv.cgroup === "1",
    exempt,
    mode: kv.mode ?? "",
  };
}

/** Whatever of the tunnel is left in the VM (`down` removes it). */
export function tunnelPresent(t: TunnelInspection): boolean {
  return t.rules > 0 || t.route !== "none" || t.nftTable || t.device || t.tun2socks || !!t.mode;
}

/** Every piece of the full tunnel runs (the exit address is verified separately). */
export function tunnelHealthy(t: TunnelInspection, want: "full" | "block"): boolean {
  const base = t.rulesOk && t.nftTable && t.cgroup && t.route === want && t.exempt.tailscaled !== false && t.exempt.fwd !== false;
  return want === "full" ? base && t.device && t.tun2socks && t.exempt.t2s !== false : base;
}

/** A helper that runs outside the direct cgroup (a tailscaled restarted after a snapshot wake). */
export function tunnelNeedsExempt(t: TunnelInspection): boolean {
  return Object.values(t.exempt).some((v) => v === false);
}

/** tunnel.sh ip: the public address through the tunnel, through the proxy, and directly. */
export function parseExitIps(stdout: string): { tunnel?: string; proxy?: string; direct?: string } {
  const kv = kvOf(stdout);
  const ip = (v: string | undefined) => (v && /^[0-9a-f:.]{3,45}$/i.test(v.trim()) ? v.trim() : undefined);
  const out: { tunnel?: string; proxy?: string; direct?: string } = {};
  if (ip(kv.tunnel)) out.tunnel = ip(kv.tunnel);
  if (ip(kv.proxy)) out.proxy = ip(kv.proxy);
  if (ip(kv.direct)) out.direct = ip(kv.direct);
  return out;
}

/**
 * Where a computer's egress is:
 *   - active: what it sends through the proxy goes out there (full mode: everything, verified by
 *     its exit address; browser mode: the browser);
 *   - blocked: the proxy does not answer and nothing goes out (failure policy "block");
 *   - direct-fallback: the proxy does not answer and traffic goes out from the provider's address
 *     (failure policy "direct");
 *   - paused: blocked, and its tasks are paused until the proxy answers (failure policy "pause");
 *   - off: nothing to check (not running), or the full tunnel could not be set up (see error).
 */
export type EgressTunnelState = "active" | "blocked" | "direct-fallback" | "paused" | "off";

/** A computer's egress mode, policy and state, as the status shows it. */
export interface EgressTunnelStatus {
  mode: EgressMode;
  /** The failure policy in effect (the computer's, else the settings', else the mode's default). */
  failurePolicy: EgressFailurePolicy;
  state: EgressTunnelState;
  /** The public address its traffic goes out from (full mode: seen through the tunnel). */
  exitIp?: string;
  /** The provider's own address (seen from the direct cgroup), when known. */
  directIp?: string;
  /** When the exit address was last verified end to end. */
  verifiedAt?: string;
  checkedAt: string;
  error?: string;
}

/**
 * What the VM should look like now: the full tunnel ("up"), fail closed ("block"), or nothing
 * ("down"), and the state that gives. Browser mode never has a tunnel (its state says where the
 * browser goes: through the proxy, directly, or nowhere).
 */
export function desiredTunnel(mode: EgressMode, policy: EgressFailurePolicy, proxyReachable: boolean): { action: "up" | "block" | "down"; state: EgressTunnelState } {
  const failed: EgressTunnelState = policy === "direct" ? "direct-fallback" : policy === "pause" ? "paused" : "blocked";
  if (mode === "browser") return { action: "down", state: proxyReachable ? "active" : failed };
  if (proxyReachable) return { action: "up", state: "active" };
  return { action: policy === "direct" ? "down" : "block", state: failed };
}

/** The policy a reference carries ("block" in full mode, "direct" in browser mode when it says none). */
export function refFailurePolicy(ref: { mode?: "full"; failurePolicy?: EgressFailurePolicy }): EgressFailurePolicy {
  return ref.failurePolicy ?? (ref.mode === "full" ? "block" : "direct");
}

/**
 * The state of a tunnel only looked at (no change made): the status endpoints read it without
 * touching the VM's network. `last`: the last verified status (its exit address).
 */
export function observedTunnelState(t: TunnelInspection, mode: EgressMode, policy: EgressFailurePolicy, proxyReachable: boolean): EgressTunnelState {
  if (mode === "browser") return desiredTunnel(mode, policy, proxyReachable).state;
  if (t.rulesOk && t.route === "full") return proxyReachable ? "active" : policy === "direct" ? "direct-fallback" : policy === "pause" ? "paused" : "blocked";
  if (t.rulesOk && t.route === "block") return policy === "pause" ? "paused" : "blocked";
  if (!proxyReachable && policy === "direct") return "direct-fallback";
  return "off";
}

/** One line for people and models: "all traffic via home (exit 93.1.2.3)", "blocked: home does not answer"… */
export function describeTunnel(t: EgressTunnelStatus, proxy: string): string {
  const scope = t.mode === "full" ? "all traffic" : "the browser";
  switch (t.state) {
    case "active": return `${scope} goes out via ${proxy}${t.exitIp ? ` (exit ${t.exitIp})` : ""}`;
    case "blocked": return `${proxy} does not answer: ${t.mode === "full" ? "nothing goes out" : "the browser does not run"} until it does (failure policy block)`;
    case "paused": return `${proxy} does not answer: its tasks are paused and ${t.mode === "full" ? "nothing goes out" : "the browser does not run"} until it does (failure policy pause)`;
    case "direct-fallback": return `${proxy} does not answer: ${scope} goes out directly from the provider's address until it does (failure policy direct)`;
    default: return t.mode === "full" ? `the full tunnel is not set up${t.error ? ` (${t.error})` : ""}` : "not checked";
  }
}
