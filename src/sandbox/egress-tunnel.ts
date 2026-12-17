/**
 * Full-machine egress for remote computers (settings.computers[].egressMode "full"): ALL the VM's
 * traffic (harnesses, shell, git, npm, scripts, the browser) goes out through the computer's
 * egress proxy, transparently, through a TUN device and tun2socks pointed at the tailnet
 * forwarder (socks5://127.0.0.1:1081, src/sandbox/tailnet-egress.ts). Settings and rules:
 * packages/core/src/tailnet.ts (EgressMode, EgressFailurePolicy).
 *
 * In the VM (root: Daytona runs commands as root; elsewhere `sudo -n`), the script
 * TAILNET_DIR/tunnel.sh (EGRESS_TUNNEL_SCRIPT, uploaded through the provider's file API):
 *   - the exemption of the tailnet's own traffic (it must go out directly), chosen once per VM:
 *     a net_cls cgroup (v1, mounted at /sys/fs/cgroup/net_cls even on cgroup v2 hosts) with
 *     classid 0x00770001 holding tailscaled, the forwarder and tun2socks, where the classid really
 *     reaches the sockets (probed: Daytona v2); else (E2B: no CONFIG_NET_CLS_CGROUP) tailscaled
 *     runs as the system user polpo-net and is exempt by uid (nft `meta skuid`, ip rule 107
 *     uidrange). nft marks the exempt packets (and DNS) 0x77, and marked packets keep the main
 *     routing table;
 *   - nft table inet polpo_egress: the mark (route hook, so marked packets are routed again), and
 *     IPv6 out of anything but loopback rejected (only IPv4 is tunnelled: no IPv6 leak);
 *   - rp_filter off (0) on all / default / the uplink (and the device) while the tunnel or the block
 *     is there, the previous values saved in TAILNET_DIR/rpf.saved and restored by `down`. Replies
 *     to the exempt traffic (tailscaled, DNS) arrive on the uplink unmarked, and their reverse-path
 *     lookup goes through table 77: in "block" that is `unreachable default`, so even loose mode
 *     (2) dropped them before input (seen on E2B: tailscaled as polpo-net sent, nothing came back);
 *   - device polpo0 (198.18.0.1/15) and tun2socks v2.6.0 on it (`-loglevel warn`: "warning" is
 *     fatal), started from a shell that first joins the cgroup;
 *   - table 77: `default dev polpo0 src <uplink address>` (the source MUST be the uplink's: packets
 *     rerouted after the mark otherwise keep 198.18.0.1 and break, DNS first). In "block" with the
 *     cgroup exemption it is the same route, with nft table inet polpo_block rejecting whatever
 *     still leaves through polpo0 (nothing goes out, fails fast); with the uid exemption (or no
 *     /dev/net/tun) it is `unreachable default`. Why not `unreachable` everywhere: a TCP connect
 *     (and an unconnected UDP send) looks its route up BEFORE its first packet exists, with the
 *     socket's mark (0): the nft mark that sends the cgroup's packets to the main table is put on
 *     packets, so with `unreachable default` the cgroup's connect failed with ENETUNREACH before
 *     any packet reached nft. tailscaled was locked out of its own control plane on every machine
 *     blocked before it had joined (a computer recreated by recover / reset, 2026-12-06). The uid
 *     exemption has no such problem: ip rule 107 (uidrange) is part of that lookup;
 *   - ip rules: 100 fwmark 0x77 → main; 101-104 replies from the providers' control daemons (109: sshd's, for SSH machines)
 *     (source ports) → main; 105/106 DNS → main; 107 the network user (uid exemption only) → main;
 *     110 169.254.0.0/16 (Daytona's control traffic arrives from there) → main; 111 the uplink's
 *     subnet → main; 112 loopback → main; 120 → 77;
 *   - the owner's direct destinations (settings.computers[].egressDirect, v6): the hostnames in
 *     TAILNET_DIR/direct.list are resolved IN THE VM (IPv4, through the exempt DNS) and each address
 *     gets an ip rule 108 `to <address> lookup main`, so their traffic goes out from the provider's
 *     address, in `up` and in `block` alike (a destination listed as direct stays reachable while the
 *     proxy is down). A fib rule is part of the route lookup a connect makes before its first packet,
 *     so it works with both exemptions and with `unreachable default`; their packets never reach
 *     polpo0, so polpo_block does not see them. Addresses behind CDNs change: `tunnel.sh direct` runs
 *     again on every check (once a minute) and after up / block, adds the new addresses and removes
 *     the old ones; a name that does not resolve keeps its last addresses (TAILNET_DIR/direct.cache).
 *     "*.example.com" resolves example.com itself (subdomains cannot be enumerated: list the ones
 *     that matter). IPv6 stays rejected for them too (as for everything): programs fall back to IPv4.
 *
 * Fail closed from the start: with egressMode "full" and a "block" / "pause" policy, `block` is
 * applied when the computer starts or resumes, before Polpo runs anything on it and before the
 * tailnet is up (tailscaled and DNS stay exempt); the tunnel comes up once the proxy answers.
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
export const EGRESS_TUNNEL_SCRIPT_VERSION = "polpo-tunnel v7";
export const EGRESS_TUNNEL_DEVICE = "polpo0";
export const EGRESS_TUNNEL_TABLE = 77;
export const EGRESS_TUNNEL_MARK = "0x77";
export const EGRESS_TUNNEL_CLASSID = "0x00770001";
export const EGRESS_TUNNEL_NFT_TABLE = "polpo_egress";
/** The nft table that rejects what leaves through the device while blocked (cgroup exemption). */
export const EGRESS_TUNNEL_BLOCK_NFT_TABLE = "polpo_block";
/** ip rule preferences the tunnel owns (removed by `down`). */
export const EGRESS_TUNNEL_RULE_PREFS = [100, 101, 102, 103, 104, 105, 106, 107, 109, 110, 111, 112, 120] as const;
/**
 * The ip rule preference of the direct destinations (egressDirect): one rule per address, all
 * `to <address> lookup main` (removed by `down`, kept in step by `direct`).
 */
export const EGRESS_TUNNEL_DIRECT_PREF = 108;
/** Most addresses routed directly (all names together): a name with hundreds of addresses is cut. */
export const EGRESS_TUNNEL_DIRECT_MAX_ADDRESSES = 400;
/**
 * The system user tailscaled runs as where the net_cls classid does not reach the sockets (E2B):
 * its packets keep the main table by uid (ip rule 107 uidrange, nft meta skuid).
 */
export const EGRESS_NET_USER = "polpo-net";
/**
 * Source ports of the providers' control daemons whose replies must keep the main table (inbound
 * connections from outside the uplink's subnet): Daytona's daemon (2280, 2281) and terminal
 * (22220), E2B's envd (49983), the live view's websockify (6080).
 */
export const EGRESS_TUNNEL_CONTROL_PORTS = ["2280-2281", "22220", "49983", "6080"] as const;
/**
 * sshd: an SSH machine (computer kind "ssh") is driven by Polpo over SSH from outside, so the
 * replies of its sshd keep the main table too (ip rule 109), or the full tunnel would cut the
 * connection that runs it. Harmless elsewhere (nothing listens on 22 in a provider VM).
 */
export const EGRESS_TUNNEL_SSH_PORT = "22";
/** Where the exit address is asked (plain text). */
export const EGRESS_IP_URL = "https://api.ipify.org";
/** How long an end-to-end verification (exit address through the tunnel = through the proxy) is trusted. */
export const EGRESS_VERIFY_TTL_MS = 10 * 60_000;

/**
 * The script in the VM: `sh tunnel.sh up | block | down | exempt | inspect | ip | egress | fetch <url> | direct [name...]`. POSIX
 * sh, run as root. `up`: the full tunnel (the default route of table 77 through the device);
 * `block`: the same rules, fail closed: with the cgroup exemption the same route through the device
 * (no tun2socks needed) and an nft reject of anything leaving through it, so the cgroup's connects
 * find a route and their packets are marked back to the main table; with the uid exemption (or
 * without /dev/net/tun) `unreachable default`; `exempt`: tailscaled, the forwarder and tun2socks into the direct cgroup (after a
 * restart; nothing to do with the uid exemption); `inspect`: key=value lines of what is there;
 * `ip`: the public address seen through the tunnel, through the proxy and directly; `egress`: only
 * the address an ordinary process goes out from (the check after a change: blocked = none);
 * `fetch <url>`: the URL's body on stdout, downloaded through the exemption (as the network user,
 * or from inside the direct cgroup) once one is set up, so the pinned binaries (tailscale,
 * tun2socks) can be downloaded while the machine stays blocked (EGRESS_FETCH_FN). The caller's
 * shell writes the file (its owner and permissions are the caller's, not the network user's).
 * `direct [name...]`: the owner's direct destinations (egressDirect) written to TAILNET_DIR/direct.list
 * (no names: none) and, while the tunnel or the block is installed, their addresses resolved and
 * routed by the main table (ip rules 108); prints `direct=<addresses>` and `unresolved=<names>`.
 * `up` / `block` apply the list already there; `down` removes the rules (the list stays).
 *
 * rp_filter: off while the tunnel or the block is installed (see the header), on each interface
 * that decides it (the kernel applies the max of `all` and the interface's own value), restored by
 * `down` from TAILNET_DIR/rpf.saved (written once, by the first up / block). `inspect` reports the
 * value in effect on the uplink (`rpf=`): anything but 0 is repaired by the next check.
 *
 * How the tailnet's own traffic stays direct (the exemption, chosen once per VM and kept in
 * TAILNET_DIR/exempt.method):
 *   - "cgroup": the net_cls classid, when it really reaches the sockets: probed (a UDP datagram
 *     sent from inside the cgroup must be counted by an nft `meta cgroup` rule), and refused at
 *     once when /proc/config.gz says CONFIG_NET_CLS_CGROUP is not set (E2B's kernel 6.1: the mount
 *     works, the classid never reaches a socket, and tailscaled was locked out of its own tailnet);
 *   - "uid": otherwise. A system user (EGRESS_NET_USER) runs tailscaled (the tailnet commands
 *     start it so once TAILNET_DIR/netuser exists); nft marks its packets by `meta skuid`, and ip
 *     rule 107 (`uidrange`, a fib rule: no netfilter needed) sends them to the main table. The
 *     forwarder and tun2socks only talk over loopback (rule 112), so they need no exemption.
 */
export const EGRESS_TUNNEL_SCRIPT = `#!/bin/sh
# ${EGRESS_TUNNEL_SCRIPT_VERSION}: all of this VM's traffic out through the egress proxy (src/sandbox/egress-tunnel.ts)
# usage: tunnel.sh up | block | down | exempt | inspect | ip | egress | fetch <url> | direct [name...]
D=${DIR}
CG=/sys/fs/cgroup/net_cls
CGD=$CG/polpo-direct
CLASSID=${EGRESS_TUNNEL_CLASSID}
MARK=${EGRESS_TUNNEL_MARK}
TABLE=${EGRESS_TUNNEL_TABLE}
DEV=${EGRESS_TUNNEL_DEVICE}
NFT=${EGRESS_TUNNEL_NFT_TABLE}
BNFT=${EGRESS_TUNNEL_BLOCK_NFT_TABLE}
NU=${EGRESS_NET_USER}
TUNADDR=198.18.0.1/15
RPF=/proc/sys/net/ipv4/conf
PROXY=socks5://127.0.0.1:1081
PREFS="${EGRESS_TUNNEL_RULE_PREFS.join(" ")}"
DPREF=${EGRESS_TUNNEL_DIRECT_PREF}
DMAX=${EGRESS_TUNNEL_DIRECT_MAX_ADDRESSES}
# alive: a process owned by another user (tailscaled as $NU) is alive too (kill -0 then says EPERM)
alive() { [ -f "$1" ] && _p=$(cat "$1" 2>/dev/null) && [ -n "$_p" ] && { kill -0 "$_p" 2>/dev/null || [ -d "/proc/$_p" ]; }; }
t2sbin() { command -v tun2socks 2>/dev/null || { [ -x "$D/bin/tun2socks" ] && echo "$D/bin/tun2socks"; }; }
has() { ip -4 rule show 2>/dev/null | grep -q "^$1:"; }
uplink() { ip -4 route show table main default 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="dev"){print $(i+1); exit}}'; }
upaddr() { ip -4 -o addr show dev "$1" 2>/dev/null | awk '{print $4; exit}'; }
upnet() { ip -4 route show table main dev "$1" scope link 2>/dev/null | awk '$1 ~ /\\// {print $1; exit}'; }
need() {
  [ "$(id -u)" = 0 ] || { echo "the egress tunnel needs root" >&2; return 2; }
  command -v ip >/dev/null 2>&1 || { echo "iproute2 is not installed" >&2; return 2; }
  command -v nft >/dev/null 2>&1 || { echo "nftables is not installed" >&2; return 2; }
  [ "$1" = full ] || return 0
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
# one UDP datagram to 127.0.0.1:9 from a process inside the direct cgroup
probesend() {
  if command -v node >/dev/null 2>&1; then
    sh -c 'echo $$ > "$1/cgroup.procs" || exit 1; exec node -e "const s=require(\\"dgram\\").createSocket(\\"udp4\\"); s.send(\\"polpo\\", 9, \\"127.0.0.1\\", () => s.close())"' x "$CGD"
  elif command -v python3 >/dev/null 2>&1; then
    sh -c 'echo $$ > "$1/cgroup.procs" || exit 1; exec python3 -c "import socket; socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b\\"polpo\\", (\\"127.0.0.1\\", 9))"' x "$CGD"
  else return 1; fi
}
# the classid really reaches the sockets (an nft meta cgroup rule counts the probe)
classid() {
  if [ -r /proc/config.gz ] && command -v zcat >/dev/null 2>&1; then
    zcat /proc/config.gz 2>/dev/null | grep -q '^CONFIG_NET_CLS_CGROUP=[ym]' || return 1
  fi
  cgroup 2>/dev/null || return 1
  nft delete table inet polpo_probe 2>/dev/null
  nft -f - <<EOT || return 1
table inet polpo_probe {
  chain out {
    type filter hook output priority 10; policy accept;
    meta cgroup $CLASSID udp dport 9 counter
  }
}
EOT
  probesend >/dev/null 2>&1; sleep 0.2
  N=$(nft list chain inet polpo_probe out 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="packets"){print $(i+1); exit}}')
  nft delete table inet polpo_probe 2>/dev/null
  [ "\${N:-0}" -gt 0 ] 2>/dev/null
}
method() {
  M=$(cat "$D/exempt.method" 2>/dev/null)
  case "$M" in cgroup|uid) echo "$M"; return 0;; esac
  if classid; then M=cgroup; else M=uid; fi
  printf '%s' "$M" > "$D/exempt.method"
  echo "$M"
}
# the uid exemption: the system user tailscaled runs as; TAILNET_DIR group-writable for it (its pid file, socket and log)
netuser() {
  id -u "$NU" >/dev/null 2>&1 || useradd -r -M -d /nonexistent -s /usr/sbin/nologin -U "$NU" >/dev/null 2>&1 \\
    || adduser --system --no-create-home --group "$NU" >/dev/null 2>&1 || adduser -S -D -H "$NU" >/dev/null 2>&1
  id -u "$NU" >/dev/null 2>&1 || { echo "the network user $NU could not be created" >&2; return 1; }
  chgrp "$(id -g "$NU")" "$D" && chmod 770 "$D" || { echo "$D cannot be shared with $NU" >&2; return 1; }
  mkdir -p "$D/net" && chown "$NU" "$D/net" && chmod 700 "$D/net"
  printf '%s' "$NU" > "$D/netuser"; chmod 644 "$D/netuser"
}
asnet() {
  if command -v runuser >/dev/null 2>&1; then runuser -u "$NU" -- "$@"
  elif command -v setpriv >/dev/null 2>&1; then setpriv --reuid="$(id -u "$NU")" --regid="$(id -g "$NU")" --clear-groups -- "$@"
  else sudo -n -u "$NU" -- "$@"; fi
}
exempt() {
  # uid: tailscaled is started as $NU by the tailnet commands (a tailscaled running as anyone else is restarted there)
  [ "$(cat "$D/exempt.method" 2>/dev/null)" = uid ] && return 0
  cgroup || return 1
  for p in tailscaled fwd t2s; do
    if alive "$D/$p.pid"; then P=$(cat "$D/$p.pid"); grep -qx "$P" "$CGD/cgroup.procs" 2>/dev/null || echo "$P" > "$CGD/cgroup.procs" 2>/dev/null || true; fi
  done
}
nftup() {
  nft list table inet "$NFT" >/dev/null 2>&1 && return 0
  if [ "$1" = uid ]; then SEL="meta skuid $(id -u "$NU")"; else SEL="meta cgroup $CLASSID"; fi
  nft -f - <<EOT
table inet $NFT {
  chain out {
    type route hook output priority mangle; policy accept;
    $SEL meta mark set $MARK
    udp dport 53 meta mark set $MARK
    tcp dport 53 meta mark set $MARK
  }
  chain v6 {
    type filter hook output priority 0; policy accept;
    meta nfproto ipv6 oifname != "lo" meta mark != $MARK reject
  }
}
EOT
}
# block with the cgroup exemption: whatever still leaves through the device (not marked back to the
# main table) is rejected, so nothing goes out and connects fail fast (tun2socks need not run)
nftblock() {
  nft list table inet "$BNFT" >/dev/null 2>&1 && return 0
  nft -f - <<EOT
table inet $BNFT {
  chain out {
    type filter hook output priority 0; policy accept;
    oifname "$DEV" meta mark != $MARK meta l4proto tcp reject with tcp reset
    oifname "$DEV" meta mark != $MARK reject with icmpx type admin-prohibited
  }
}
EOT
}
devtun() { [ -c /dev/net/tun ] || { mkdir -p /dev/net && mknod /dev/net/tun c 10 200 2>/dev/null; }; }
# rp_filter off: the exempt traffic's replies (unmarked, on the uplink) would fail the reverse-path
# lookup through table 77 (unreachable in block). The previous values are saved once, for down.
rpf() {
  if [ ! -f "$D/rpf.saved" ]; then
    for i in all default "$1"; do if [ -r "$RPF/$i/rp_filter" ]; then echo "$i $(cat "$RPF/$i/rp_filter")"; fi; done > "$D/rpf.saved.tmp" 2>/dev/null
    mv "$D/rpf.saved.tmp" "$D/rpf.saved" 2>/dev/null
  fi
  for i in all default "$1" "$DEV"; do if [ -f "$RPF/$i/rp_filter" ]; then echo 0 > "$RPF/$i/rp_filter" 2>/dev/null; fi; done
  return 0
}
rpfrestore() {
  [ -f "$D/rpf.saved" ] || return 0
  while read -r i v; do if [ -n "$i" ] && [ -f "$RPF/$i/rp_filter" ]; then echo "$v" > "$RPF/$i/rp_filter" 2>/dev/null; fi; done < "$D/rpf.saved"
  rm -f "$D/rpf.saved"
}
# the rp_filter in effect on an interface: the max of all and its own (0 = off)
rpfnow() { _a=$(cat "$RPF/all/rp_filter" 2>/dev/null || echo 0); _u=$(cat "$RPF/$1/rp_filter" 2>/dev/null || echo 0); if [ "$_a" -gt "$_u" ] 2>/dev/null; then echo "$_a"; else echo "$_u"; fi; }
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
  has 109 || ip -4 rule add pref 109 ipproto tcp sport ${EGRESS_TUNNEL_SSH_PORT} lookup main
  if [ "$2" = uid ]; then NUID=$(id -u "$NU"); has 107 || ip -4 rule add pref 107 uidrange "$NUID-$NUID" lookup main; fi
  has 110 || ip -4 rule add pref 110 to 169.254.0.0/16 lookup main
  [ -z "$1" ] || has 111 || ip -4 rule add pref 111 to "$1" lookup main
  has 112 || ip -4 rule add pref 112 to 127.0.0.0/8 lookup main
  has 120 || ip -4 rule add pref 120 lookup $TABLE
}
# the addresses routed directly now (ip rules $DPREF)
dhave() { ip -4 rule show 2>/dev/null | awk -v p="$DPREF:" '$1 == p {for(i=2;i<NF;i++) if($i=="to"){sub("/32$","",$(i+1)); print $(i+1)}}' | sort -u; }
# IPv4 addresses of a name, resolved here (DNS is exempt: works while blocked)
dresolve() {
  { getent ahostsv4 "$1" 2>/dev/null || getent hosts "$1" 2>/dev/null; } | awk '$1 ~ /^[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+$/ {print $1}' | sort -u
}
# the direct destinations (direct.list: one name per line, "*.example.com" = example.com) resolved
# and kept in step with ip rules $DPREF (new addresses added before old ones go: no gap); a name
# that does not resolve now keeps its last addresses (direct.cache: "name address" lines)
directsync() {
  : > "$D/direct.new"; UNRES=""
  if [ -s "$D/direct.list" ]; then
    while read -r h; do
      [ -n "$h" ] || continue
      n=\${h#\\*.}
      A=$(dresolve "$n")
      if [ -n "$A" ]; then for a in $A; do echo "$n $a"; done >> "$D/direct.new"
      else UNRES="$UNRES\${UNRES:+,}$n"; grep "^$n " "$D/direct.cache" 2>/dev/null >> "$D/direct.new"; fi
    done < "$D/direct.list"
  fi
  mv "$D/direct.new" "$D/direct.cache"
  WANT=$(awk '{print $2}' "$D/direct.cache" | sort -u | head -n "$DMAX")
  HAVE=$(dhave)
  for a in $WANT; do echo "$HAVE" | grep -qx "$a" || ip -4 rule add pref $DPREF to "$a" lookup main 2>/dev/null; done
  for a in $HAVE; do echo "$WANT" | grep -qx "$a" || ip -4 rule del pref $DPREF to "$a" 2>/dev/null; done
  echo "direct=$(dhave | grep -c .)"
  echo "unresolved=$UNRES"
}
directclear() { for a in $(dhave); do ip -4 rule del pref $DPREF to "$a" 2>/dev/null; done; rm -f "$D/direct.cache"; }
# direct [name...]: the list replaced (no names: none), applied while the tunnel or the block is there
directset() {
  : > "$D/direct.list.tmp"
  for h in "$@"; do case "$h" in *[!a-z0-9.*-]*|"") continue;; esac; echo "$h" >> "$D/direct.list.tmp"; done
  mv "$D/direct.list.tmp" "$D/direct.list"
  if has 120; then directsync
  else directclear; echo direct=0; echo unresolved=; fi
}
up() {
  need "$1" || return $?
  U=$(uplink); [ -n "$U" ] || { echo "no default route in the main table" >&2; return 1; }
  A=$(upaddr "$U"); SRC=\${A%/*}; [ -n "$SRC" ] || { echo "$U has no IPv4 address" >&2; return 1; }
  M=$(method)
  if [ "$M" = uid ]; then netuser || return 1; else cgroup || return 1; exempt; fi
  nftup "$M" || { echo "the nft rules could not be added" >&2; return 1; }
  rpf "$U"
  if [ "$1" = full ]; then
    tunup || { echo "the $DEV device could not be set up" >&2; return 1; }
    t2sup || return 1
    ip route replace default dev "$DEV" src "$SRC" table $TABLE || return 1
    nft delete table inet "$BNFT" 2>/dev/null
  elif [ "$M" = cgroup ] && devtun && tunup 2>/dev/null; then
    # block, cgroup exemption: the reject first, then the route through the device (tun2socks may
    # stay or be down): the cgroup's connects find a route, their packets are marked to the main
    # table; everything else is rejected on its way to the device
    nftblock || { echo "the blocking nft rules could not be added" >&2; return 1; }
    ip route replace default dev "$DEV" src "$SRC" table $TABLE || return 1
  else
    # block, uid exemption (rule 107 is part of the route lookup) or no TUN device: nothing has a route
    ip route replace unreachable default table $TABLE 2>/dev/null || { ip route del default table $TABLE 2>/dev/null; ip route add unreachable default table $TABLE; } || return 1
    nft delete table inet "$BNFT" 2>/dev/null
  fi
  exempt
  rules "$(upnet "$U")" "$M"
  has 120 || { echo "the routing rules could not be added" >&2; return 1; }
  directsync
  printf '%s' "$1" > "$D/tunnel.mode"
  echo "tunnel=$1"
  echo "method=$M"
}
down() {
  for p in $PREFS; do i=0; while has $p && [ $i -lt 10 ]; do ip -4 rule del pref $p 2>/dev/null; i=$((i+1)); done; done
  directclear
  ip route flush table $TABLE 2>/dev/null
  nft delete table inet "$NFT" 2>/dev/null
  nft delete table inet "$BNFT" 2>/dev/null
  if alive "$D/t2s.pid"; then P=$(cat "$D/t2s.pid"); kill "$P" 2>/dev/null; i=0
    while kill -0 "$P" 2>/dev/null && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done; kill -9 "$P" 2>/dev/null; fi
  rm -f "$D/t2s.pid" "$D/tunnel.mode"
  ip link del "$DEV" 2>/dev/null
  rpfrestore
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
  M=$(cat "$D/exempt.method" 2>/dev/null); echo "method=$M"
  if has 100 && has 120 && { [ "$M" != uid ] || has 107; }; then echo rulesok=1; else echo rulesok=0; fi
  R=$(ip -4 route show table $TABLE 2>/dev/null)
  if nft list table inet "$BNFT" >/dev/null 2>&1; then BL=1; else BL=0; fi
  echo "blocknft=$BL"
  case "$R" in
    *unreachable*) echo route=block; echo blockvia=unreachable;;
    *"dev $DEV"*) if [ "$BL" = 1 ]; then echo route=block; echo blockvia=dev; else echo route=full; fi;;
    *) echo route=none;;
  esac
  if nft list table inet "$NFT" >/dev/null 2>&1; then echo nfttable=1; else echo nfttable=0; fi
  U=$(uplink); [ -z "$U" ] || echo "rpf=$(rpfnow "$U")"
  if [ "$M" = uid ]; then
    if id -u "$NU" >/dev/null 2>&1 && [ -f "$D/netuser" ]; then echo netuser=1; else echo netuser=0; fi
    if alive "$D/tailscaled.pid"; then
      if [ "$(awk '/^Uid:/ {print $2}' "/proc/$(cat "$D/tailscaled.pid")/status" 2>/dev/null)" = "$(id -u "$NU" 2>/dev/null)" ]; then echo cg_tailscaled=1; else echo cg_tailscaled=0; fi
    fi
  else
    if grep -q " $CG cgroup " /proc/mounts 2>/dev/null && [ -d "$CGD" ]; then echo cgroup=1; else echo cgroup=0; fi
    for p in tailscaled fwd t2s; do if alive "$D/$p.pid"; then if grep -qx "$(cat "$D/$p.pid")" "$CGD/cgroup.procs" 2>/dev/null; then echo "cg_$p=1"; else echo "cg_$p=0"; fi; fi; done
  fi
  echo "mode=$(cat "$D/tunnel.mode" 2>/dev/null)"
  echo "direct=$(dhave | grep -c .)"
  echo "directlist=$(grep -c . "$D/direct.list" 2>/dev/null)"
}
direct() {
  if [ "$(cat "$D/exempt.method" 2>/dev/null)" = uid ]; then
    id -u "$NU" >/dev/null 2>&1 && asnet curl -fsS --max-time 10 ${EGRESS_IP_URL} 2>/dev/null
  elif [ -d "$CGD" ]; then
    sh -c 'echo $$ > "$1/cgroup.procs" 2>/dev/null; exec curl -fsS --max-time 10 "$2"' x "$CGD" ${EGRESS_IP_URL} 2>/dev/null
  fi
}
ipcheck() {
  echo "tunnel=$(curl -fsS --max-time 10 ${EGRESS_IP_URL} 2>/dev/null)"
  echo "proxy=$(curl -fsS --max-time 10 --socks5-hostname 127.0.0.1:1081 ${EGRESS_IP_URL} 2>/dev/null)"
  [ "$(id -u)" = 0 ] && echo "direct=$(direct)"
  return 0
}
# a download through the exemption (the machine may be blocked): the body on stdout, the caller writes the file
fetch() {
  [ -n "$1" ] || { echo "usage: tunnel.sh fetch <url>" >&2; return 64; }
  M=$(cat "$D/exempt.method" 2>/dev/null)
  if [ "$M" = uid ] && id -u "$NU" >/dev/null 2>&1; then
    VIA="as the network user $NU"; asnet curl -fsSL --retry 2 --connect-timeout 20 "$1"
  elif [ "$M" = cgroup ] && cgroup 2>/dev/null; then
    VIA="from the direct cgroup"; sh -c 'echo $$ > "$1/cgroup.procs" || exit 1; exec curl -fsSL --retry 2 --connect-timeout 20 "$2"' x "$CGD" "$1"
  else
    VIA="directly (no exemption set up)"; curl -fsSL --retry 2 --connect-timeout 20 "$1"
  fi
  rc=$?
  [ $rc -eq 0 ] || echo "the download of $1 failed ($VIA, curl exit $rc)" >&2
  return $rc
}
case "$1" in
  up) up full;;
  block) up block;;
  down) down;;
  exempt) exempt;;
  inspect) inspect;;
  ip) ipcheck;;
  egress) echo "tunnel=$(curl -fsS --max-time 8 ${EGRESS_IP_URL} 2>/dev/null)";;
  fetch) fetch "$2";;
  direct) shift; directset "$@";;
  *) echo "usage: tunnel.sh up | block | down | exempt | inspect | ip | egress | fetch <url> | direct [name...]" >&2; exit 64;;
esac
`;

/**
 * Run an action of the VM's tunnel.sh as root (sudo -n when the commands run as another user).
 * `direct` takes the egressDirect names (already validated; anything else is dropped here too).
 */
export function egressTunnelCommand(action: "up" | "block" | "down" | "exempt" | "inspect" | "ip" | "egress" | "direct", names: ReadonlyArray<string> = []): string {
  const f = EGRESS_TUNNEL_SCRIPT_FILE;
  const args = action === "direct" ? [action, ...names.filter((n) => /^(\*\.)?[a-z0-9.-]+$/.test(n)).map((n) => `'${n}'`)].join(" ") : action;
  return `if [ "$(id -u)" = 0 ]; then sh ${f} ${args}; elif command -v sudo >/dev/null 2>&1; then sudo -n sh ${f} ${args}; else sh ${f} ${args}; fi`;
}

/** tunnel.sh direct: how many addresses are routed directly, and the names that did not resolve. */
export function parseDirectSync(stdout: string): { addresses: number; unresolved: string[] } {
  const kv = kvOf(stdout);
  return { addresses: Number(kv.direct) || 0, unresolved: (kv.unresolved ?? "").split(",").map((s) => s.trim()).filter(Boolean) };
}

/**
 * `pfetch <url>`: a download for the install commands (the body on stdout; the caller's shell
 * writes the file, so it belongs to the caller whoever downloaded it). Once the full tunnel's
 * exemption is set up (TAILNET_DIR/exempt.method, written by the first up / block) it goes through
 * tunnel.sh fetch as root: as the network user (uid) or from the direct cgroup (cgroup), the only
 * identities with a network while the machine is blocked (a fail-closed start blocks it before
 * the binaries are there: a plain curl as the VM's user never got out, and tailscaled never
 * started). Before that, a plain curl. Never unblocks anything.
 */
export const EGRESS_FETCH_FN =
  `pfetch() { if grep -q '${EGRESS_TUNNEL_SCRIPT_VERSION}' "${DIR}/tunnel.sh" 2>/dev/null && [ -f "${DIR}/exempt.method" ]; then `
  + `if [ "$(id -u)" = 0 ]; then sh "${DIR}/tunnel.sh" fetch "$1"; else sudo -n sh "${DIR}/tunnel.sh" fetch "$1"; fi; `
  + `else curl -fsSL --retry 2 --connect-timeout 20 "$1" || { _rc=$?; echo "the download of $1 failed (directly, curl exit $_rc)" >&2; return $_rc; }; fi; }; `;

/**
 * iproute2, nftables (apt, when missing) and the pinned tun2socks (into TAILNET_DIR/bin, its
 * SHA-256 checked; unzipped with unzip, python3 or busybox): for VMs not made from the runner image
 * (Daytona v2 from the vm-4 fallback image or a registry image, E2B templates). tun2socks is
 * downloaded through the exemption when the machine is blocked (EGRESS_FETCH_FN); apt runs only
 * before the first block (`block` itself needs iproute2 and nftables), and they are looked for
 * on root's PATH, where tunnel.sh runs them (E2B: nft is in /usr/sbin, not on the user's PATH; a
 * check on the user's PATH ran apt on a blocked machine and the tun2socks install always failed).
 * TAILNET_DIR/bin and the binary stay 0755: tunnel.sh runs tun2socks as root.
 */
export const EGRESS_TUNNEL_INSTALL_COMMAND =
  `set -e; D=${DIR}; mkdir -p "$D/bin"; chmod 755 "$D/bin" 2>/dev/null || true; [ -f "$D/netuser" ] || chmod 700 "$D"; SUDO="";[ "$(id -u)" = 0 ] || SUDO="sudo -n"; `
  + EGRESS_FETCH_FN
  + `rootcmd() { command -v "$1" >/dev/null 2>&1 || $SUDO sh -c 'command -v "$1"' x "$1" >/dev/null 2>&1; }; `
  + `if ! rootcmd ip || ! rootcmd nft; then `
  + `command -v apt-get >/dev/null 2>&1 || { echo "iproute2 and nftables are not installed, and there is no apt-get to install them" >&2; exit 2; }; `
  + `$SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null; $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends iproute2 nftables >/dev/null; fi; `
  + `if ! command -v tun2socks >/dev/null 2>&1 && [ ! -x "$D/bin/tun2socks" ]; then `
  + `case "$(uname -m)" in x86_64|amd64) A=amd64; SUM=${TUN2SOCKS_SHA256.amd64};; aarch64|arm64) A=arm64; SUM=${TUN2SOCKS_SHA256.arm64};; `
  + `*) echo "tun2socks: unsupported architecture $(uname -m)" >&2; exit 2;; esac; `
  + `F=tun2socks-linux-$A; `
  + `if ! pfetch "https://github.com/xjasonlyu/tun2socks/releases/download/v${TUN2SOCKS_VERSION}/$F.zip" >"$D/t2s.zip"; then rm -f "$D/t2s.zip"; echo "tun2socks ${TUN2SOCKS_VERSION} could not be downloaded" >&2; exit 4; fi; `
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
  /** What `block` needs (iproute2 and nftables) is there. */
  blockTools: boolean;
  missing: string[];
  device: boolean;
  tun2socks: boolean;
  /** How many of the tunnel's ip rules exist, and whether the mark (100) and the catch-all (120) do. */
  rules: number;
  rulesOk: boolean;
  route: "full" | "block" | "none";
  /**
   * How a block route blocks: "dev" (cgroup exemption: the route through the device, polpo_block
   * rejecting what leaves through it) or "unreachable" (uid exemption, or no TUN device).
   */
  blockVia?: "dev" | "unreachable";
  /** /dev/net/tun is there (the cgroup exemption's block needs the device). */
  devTun: boolean;
  nftTable: boolean;
  cgroup: boolean;
  /** How the tailnet's own traffic is exempt ("" until the first up / block chose it). */
  method: "cgroup" | "uid" | "";
  /** uid exemption: the network user exists and TAILNET_DIR/netuser says so. */
  netUser: boolean;
  /** Each running helper is exempt (cgroup: tailscaled, fwd, t2s in the direct cgroup; uid: tailscaled runs as the network user). */
  exempt: Partial<Record<"tailscaled" | "fwd" | "t2s", boolean>>;
  /** What the last up / block wrote ("" when none). */
  mode: string;
  /** The rp_filter in effect on the uplink (0 while the tunnel or the block is there; undefined: not reported). */
  rpFilter?: number;
  /** Addresses routed directly now (egressDirect, ip rules 108). */
  directRules: number;
  /** Names in the VM's direct list (TAILNET_DIR/direct.list). */
  directList: number;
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
    blockTools: kv.ip === "1" && kv.nft === "1",
    missing,
    device: kv.dev === "1",
    tun2socks: kv.t2s === "1",
    rules: Number(kv.rules) || 0,
    rulesOk: kv.rulesok === "1",
    route: kv.route === "full" || kv.route === "block" ? kv.route : "none",
    ...(kv.blockvia === "dev" || kv.blockvia === "unreachable" ? { blockVia: kv.blockvia } : {}),
    devTun: kv.devtun === "1",
    nftTable: kv.nfttable === "1",
    cgroup: kv.cgroup === "1",
    method: kv.method === "cgroup" || kv.method === "uid" ? kv.method : "",
    netUser: kv.netuser === "1",
    exempt,
    mode: kv.mode ?? "",
    ...(kv.rpf !== undefined && /^\d+$/.test(kv.rpf) ? { rpFilter: Number(kv.rpf) } : {}),
    directRules: Number(kv.direct) || 0,
    directList: Number(kv.directlist) || 0,
  };
}

/** Whatever of the tunnel is left in the VM (`down` removes it). */
export function tunnelPresent(t: TunnelInspection): boolean {
  return t.rules > 0 || t.route !== "none" || t.nftTable || t.device || t.tun2socks || !!t.mode;
}

/**
 * Every piece of the full tunnel runs (the exit address is verified separately). rp_filter must be
 * off: on, the replies to tailscaled's own traffic are dropped while blocked (the tailnet never
 * comes back), so a VM left with it on (an older tunnel.sh set it to 2) is set up again.
 */
export function tunnelHealthy(t: TunnelInspection, want: "full" | "block"): boolean {
  const exemption = t.method === "uid" ? t.netUser : t.cgroup;
  const base = t.rulesOk && t.nftTable && exemption && t.route === want && t.exempt.tailscaled !== false && t.exempt.fwd !== false
    && (t.rpFilter === undefined || t.rpFilter === 0);
  if (want === "full") return base && t.device && t.tun2socks && t.exempt.t2s !== false;
  return base && blockKeepsExemption(t);
}

/**
 * A block that leaves the exempt traffic a route. The cgroup exemption works only through the
 * device (`unreachable default` fails the cgroup's connects at their route lookup, before nft can
 * mark a packet: tailscaled could never join a machine blocked before it had), so an `unreachable`
 * block there (tunnel.sh v4 and older) is set up again, unless the VM has no TUN device at all.
 */
export function blockKeepsExemption(t: TunnelInspection): boolean {
  if (t.method !== "cgroup" || t.route !== "block") return true;
  return t.blockVia === "dev" ? t.device : !t.devTun;
}

/** A helper that runs outside the direct cgroup (a tailscaled restarted after a snapshot wake). */
export function tunnelNeedsExempt(t: TunnelInspection): boolean {
  return t.method !== "uid" && Object.values(t.exempt).some((v) => v === false);
}

/** uid exemption: tailscaled runs as someone other than the network user (restarted as that user). */
export function tunnelNeedsTailnetRestart(t: TunnelInspection): boolean {
  return t.method === "uid" && t.exempt.tailscaled === false;
}

/** tunnel.sh egress: the address an ordinary process of the VM goes out from (undefined: none). */
export function parseEgressProbe(stdout: string): string | undefined {
  return parseExitIps(stdout).tunnel;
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
  /** How the tailnet's own traffic is exempt in the VM (net_cls cgroup, or the network user's uid). */
  exemption?: "cgroup" | "uid";
  /**
   * The owner's direct destinations (egressDirect, full mode): the names, how many of their
   * addresses go out directly now, the names that did not resolve on the last refresh.
   */
  direct?: { domains: string[]; addresses: number; unresolved?: string[]; error?: string };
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
 * touching the VM's network. It says what the machine DOES, not what the policy wants (that is
 * applied by the next check): a full route carries traffic only while tun2socks runs and the
 * forwarder answers (`forwarderAnswers`: a SOCKS5 greeting through 127.0.0.1:1081, whatever proxy
 * it points at), else nothing goes out (blocked, even under policy "direct"); a block route is
 * blocked; no route is direct (policy "direct": direct-fallback; otherwise off, with an error that
 * says traffic goes out directly). Browser mode: where the browser goes.
 */
export function observedTunnelState(t: TunnelInspection, mode: EgressMode, policy: EgressFailurePolicy, forwarderAnswers: boolean): EgressTunnelState {
  if (mode === "browser") return desiredTunnel(mode, policy, forwarderAnswers).state;
  const closed: EgressTunnelState = policy === "pause" ? "paused" : "blocked";
  if (t.rulesOk && t.route === "full") return t.tun2socks && forwarderAnswers ? "active" : closed;
  if (t.rulesOk && t.route === "block") return closed;
  return policy === "direct" ? "direct-fallback" : "off";
}

/** One line for people and models: "all traffic via home (exit 93.1.2.3)", "blocked: home does not answer"… */
export function describeTunnel(t: EgressTunnelStatus, proxy: string): string {
  const scope = t.mode === "full" ? "all traffic" : "the browser";
  const d = t.direct?.domains.length ? t.direct : undefined;
  // the owner's direct destinations: out from the provider's address, active or blocked
  const except = d ? `; except ${d.domains.join(", ")}: directly (${d.addresses} address${d.addresses === 1 ? "" : "es"}${d.unresolved?.length ? `, not resolved: ${d.unresolved.join(", ")}` : ""})` : "";
  switch (t.state) {
    case "active": return `${d ? "all other traffic" : scope} goes out via ${proxy}${t.exitIp ? ` (exit ${t.exitIp})` : ""}${except}`;
    case "blocked": return `${proxy} does not answer: ${t.mode === "full" ? "nothing goes out" : "the browser does not run"} until it does (failure policy block)${except}`;
    case "paused": return `${proxy} does not answer: its tasks are paused and ${t.mode === "full" ? "nothing goes out" : "the browser does not run"} until it does (failure policy pause)${except}`;
    case "direct-fallback": return `${proxy} does not answer: ${scope} goes out directly from the provider's address until it does (failure policy direct)`;
    default: return t.mode === "full" ? `the full tunnel is not set up${t.error ? ` (${t.error})` : ""}` : "not checked";
  }
}
