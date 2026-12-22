# Residential egress for agents' browsers

Some sites block or challenge datacenter IP ranges (Hetzner, AWS…). An agent's browser can go out
to the internet through another machine instead, for example a computer at home on the same
Tailscale network, so sites see a residential address.

Only the **browser** of the agents you choose uses it. Web search and HTTP tools keep their own
providers (Exa, proxy services).

## 1. A proxy on the home machine

On the home computer (Linux, in the tailnet), run a SOCKS5 proxy that listens **only on its
Tailscale address**. It is never reachable from the internet. For example, with `microsocks`:

```bash
sudo apt install -y microsocks
```

Create `/etc/systemd/system/polpo-egress.service` (use the machine's own Tailscale IP, from `tailscale ip -4`):

```ini
[Unit]
Description=SOCKS proxy for Polpo agents' browsers (tailnet only)
After=tailscaled.service
Wants=tailscaled.service

[Service]
ExecStart=/usr/bin/microsocks -i 100.101.55.7 -p 1080
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now polpo-egress
```

In the Tailscale admin console, allow only the Polpo server to reach that port (ACL), for example:

```json
{ "action": "accept", "src": ["lumea-dev"], "dst": ["ahp0:1080"] }
```

## 2. Polpo settings

In `.polpo/polpo.json`, name the proxy:

```json
"settings": { "egressProxies": { "home": "socks5://100.101.55.7:1080" } }
```

Then choose the agents: `browserEgress: "home"` on each (or ask Polpo: "make growth's browser go out from home").
`egress_status` (a Polpo tool) says whether each proxy is reachable and who uses it.

## How it behaves

- **Proxy reachable**: the agent's browser runs behind it. The proxy is set when the browser starts, so a
  browser already running restarts on the same profile, and the logins stay.
- **Proxy unreachable** (the computer is off): the browser goes out directly from the server. The exception
  is a profile that was signed in through the proxy: a logged-in account suddenly seen from another place
  may be flagged, so that profile's browser **pauses** and the agent says so, until the proxy is back.
- A sandbox network rule keeps its own proxy, which takes precedence. A browser running in a one-run
  remote sandbox (Daytona, E2B) is outside the tailnet and goes out from there; a remote **computer**
  can join the tailnet itself (next section).
- Remote DNS: with SOCKS5, Chromium resolves names through the proxy, so sites see the home line's location.

## Remote computers (Daytona, E2B) through Tailscale

A remote computer's browser runs in its VM, which is not in your tailnet. With `settings.tailscale`
the VM joins the tailnet itself, as a tagged node that may reach the proxy port and nothing else,
and its browser goes out through the same home proxy.

```
browser in the VM ──socks5──▶ 127.0.0.1:1081 (forwarder) ──socks5 CONNECT──▶ 127.0.0.1:1055 (tailscaled, userspace)
                                                                                 │ tailnet (WireGuard, direct or DERP)
                                                                                 ▼
                                                                  ahp0 100.101.55.7:1080 (microsocks) ──▶ internet
```

In the VM (all under `/tmp/polpo-tailnet`, mode 0700):

- `tailscale` / `tailscaled` 1.104.7: in the runner images (`scripts/build-sandbox-images.mjs`: Daytona
  v0 snapshot, E2B template, and the Daytona v2 image `polpo-runner-vm-5`); otherwise downloaded on
  first use from `pkgs.tailscale.com` and checked against a pinned SHA-256. Computers run on Daytona
  v0 (containers), E2B and Daytona v2 (Linux VMs that hibernate: their memory snapshot keeps
  tailscaled running, but its ephemeral node is usually removed from the tailnet while the VM sleeps,
  and right after the wake it can still look fine: so a tailscaled found alive after any start or
  resume is restarted with fresh in-memory state and joins again with the key, see below).
- `tailscaled --tun=userspace-networking --socks5-server=127.0.0.1:1055 --state=mem:`: no TUN device,
  no root; the state is in memory, so the node leaves with the VM (ephemeral key).
- `tailscale up --auth-key=file:… --hostname=<prefix>-<project>-<computer> --advertise-tags=… --accept-dns=false`.
  The key is read from the vault by the server (or the task runner), uploaded through the provider's
  file API into a 0600 file, and deleted right after `up`, whatever its result. It is never on a
  command line, in an environment variable or in a log (command output is masked).
- A small Node forwarder on `127.0.0.1:1081`: every connection becomes a SOCKS5 CONNECT to the proxy
  through tailscaled, then plain bytes, so `1081` behaves as the proxy itself and the browser runs with
  `--proxy socks5://127.0.0.1:1081`.
- Reachability is checked end to end, twice: a SOCKS5 greeting through the forwarder (relayed only once
  tailscaled connected it to the proxy) and one straight through tailscaled's `127.0.0.1:1055` to the
  proxy (`forwarder.mjs probe-via`); both must be answered by the proxy at home. A forwarder that only
  listens does not count; a forwarder that does not relay while the tunnel works is restarted alone.

It comes up when the computer starts or resumes (in the background) and, in any case, before the
browser's next command; one command checks it while everything runs (cached 30 s). After a resume or a
container restart the daemons are started again if they died. Task runs are separate processes: the
server and its runs share the last check per computer in `.polpo/tailnet-egress.json`, and a healthy
check younger than 2 minutes (same proxy, newer than any start or resume) is trusted, so a run's first
browser call runs no tailnet command. Every call into the VM is bounded on Polpo's side (its timeout
plus 5 s; the whole egress decision 45 s, a longer bootstrap going on in the background).

**Stale nodes are re-joined.** tailscaled keeps its state in memory and the key is ephemeral, so a
node that slept (a memory snapshot) is typically gone from the tailnet while its tailscaled still says
`BackendState: Running`. The node is restarted cleanly (best-effort `tailscale logout`, stop the
forwarder and tailscaled, remove the socket, start tailscaled with fresh state, `tailscale up` with the
key, start the forwarder, probe again) when:

- the computer was just started or resumed and tailscaled is alive (it came back from a snapshot:
  always restarted by the server, because right after the wake it may still look healthy; a few
  seconds). A task run that saw the start or resume restarts it only when the proxy does not answer
  end to end through it;
- or the proxy does not answer end to end and `tailscale status --json` shows the node stale:
  `Self.Online: false`, a health warning that no network map came from the coordination server for
  more than 10 minutes, or that it cannot reach the coordination server;
- or `tailscale up` fails on a tailscaled that was already running.

At most one restart per check; when it still fails the error says so ("Re-joining the tailnet (…)
failed: tailscale up failed: …") and the next browser command tries again. A node that is healthy while
the proxy is merely off is never restarted. While it re-joins, the status says `tailnet: starting`,
`rejoining: true` and "re-joining the tailnet", the browser waits for it, and a profile signed in
through the proxy pauses rather than going out directly if it fails. Resetting or deleting the computer runs
`tailscale logout` first (best effort; an ephemeral node also disappears by itself). The rules above
apply as on the server: proxy unreachable → directly from the VM, except a profile signed in through the
proxy, which pauses; the browser restarts when the proxy it should use changes.

### 1. Tailscale admin console

Tag owner and ACL (Access controls). The sandboxes may reach the proxy port, nothing else:

```jsonc
{
  "tagOwners": {
    "tag:polpo-sandbox": ["autogroup:admin"]
  },
  "acls": [
    // the Polpo server (already there for host browsers)
    { "action": "accept", "src": ["lumea-dev"], "dst": ["ahp0:1080"] },
    // remote computers: only the home proxy
    { "action": "accept", "src": ["tag:polpo-sandbox"], "dst": ["ahp0:1080"] }
  ]
}
```

(With the newer `grants` syntax: `{ "src": ["tag:polpo-sandbox"], "dst": ["ahp0"], "ip": ["tcp:1080"] }`.)
Nothing allows traffic *to* `tag:polpo-sandbox`, so the tailnet cannot reach into the VMs.

Auth key (Settings → Keys → Generate auth key): **Reusable** (every computer, every restart),
**Ephemeral** (nodes are removed when they go offline), **Pre-approved**, tag **`tag:polpo-sandbox`**,
and an expiry you are comfortable rotating (the key is used only to join; rotating it means updating the
vault entry).

**Without an expiry (recommended).** Tailscale's auth keys last 90 days at most: when one expires, computers
stop joining and, with the failure policy `block`, their browsers stop too. Store an **OAuth client secret**
instead (Settings → Trust credentials → OAuth, scope **Auth Keys: Write**, tag `tag:polpo-sandbox`; it starts
with `tskey-client-`). It lasts until you revoke it and stays on the Polpo server: for each join the server
makes a single-use, ephemeral, pre-approved auth key with `settings.tailscale.tags`, valid 10 minutes, and
only that one reaches the computer (`src/sandbox/tailscale-auth.ts`). Store it as it is, without the
`?ephemeral=…` options of Tailscale's CLI (they are ignored). `settings.tailscale.tags` must be the client's tags.

### 2. The key in the vault

Store it in a vault entry whose owner is **not** an agent that works on the computer (an agent could read
its own entries from its sandbox), e.g. owner `polpo-infra`, service `tailscale-sandbox`, field `authKey`.
Without printing it (here from a file on the Polpo host; the instance's REST API and an API key):

```bash
URL=http://127.0.0.1:3001            # the instance
read -rsp "Polpo API key: " POLPO_KEY; echo
jq -n --rawfile k ~/deploy/tailscale-sandbox.key \
  '{agent: "polpo-infra", service: "tailscale-sandbox", type: "api_key",
    label: "Tailscale auth key for remote computers (ephemeral, reusable, tag:polpo-sandbox)",
    credentials: {authKey: ($k | rtrimstr("\n"))}}' \
| curl -sS -X POST "$URL/api/v1/vault/entries" -H "authorization: Bearer $POLPO_KEY" \
    -H "content-type: application/json" --data-binary @- | jq '{ok, keys: .data.keys}'
# expect {"ok": true, "keys": ["authKey"]}; then remove the file: shred -u ~/deploy/tailscale-sandbox.key
```

### 3. Settings

```json
"settings": {
  "egressProxies": { "home": "socks5://100.101.55.7:1080" },
  "tailscale": {
    "authKey": { "owner": "polpo-infra", "service": "tailscale-sandbox" },
    "tags": ["tag:polpo-sandbox"],
    "hostnamePrefix": "polpo-sbx"
  }
}
```

`tags` (default `["tag:polpo-sandbox"]`) must be allowed by the key; `hostnamePrefix` (default `polpo-sbx`)
names the nodes `<prefix>-<project>-<computer>`, e.g. `polpo-sbx-lumea-nina`. Through the API:
`PATCH /api/v1/config/settings {"tailscale": {...}}` (`null` removes it; refused while a remote computer
still goes out through Tailscale). The key itself is never accepted there, only its vault reference.

### 4. The computer

```bash
curl -sS -X PATCH "$URL/api/v1/computers/nina" -H "authorization: Bearer $POLPO_KEY" \
  -H "content-type: application/json" -d '{"egress": "home"}'
```

Refused, with the reason, unless `settings.tailscale` is set, the proxy is SOCKS5 (`socks5://` or
`socks5h://`) on a tailnet address (100.64.0.0/10 or a MagicDNS name such as `ahp0` /
`ahp0.<tailnet>.ts.net`), and the computer has a network (not `deny`). HTTP proxies are not supported
for remote computers yet. The VM needs to reach Tailscale's coordination and DERP servers: use network
`open` (an allowlist would have to include Tailscale's hosts, which are not stable names).

### The whole computer through the proxy (`egressMode: "full"`)

By default only the browser of a remote computer goes out through its egress proxy. With
`egressMode: "full"` **all** of the machine's traffic does — agent harnesses (Claude Code, Codex,
OpenCode), the shell, git, npm, pip, scripts and the browser — transparently, without proxy
variables:

```bash
curl -sS -X PATCH "$URL/api/v1/computers/nina" -H "authorization: Bearer $POLPO_KEY" \
  -H "content-type: application/json" -d '{"egressMode": "full", "egressFailurePolicy": "block"}'
```

| Field | Values | Meaning |
|---|---|---|
| `egressMode` | `"browser"` (default), `"full"` | what goes out through the proxy: only the browser, or everything |
| `egressFailurePolicy` | `"block"`, `"direct"`, `"pause"` | what happens while the proxy does not answer (below) |
| `settings.egressFailurePolicy` | same | the default for computers that set none |
| `egressDirect` | hostnames / `"*.domain"`, at most 50 | full mode: destinations that go out directly instead ([below](#direct-destinations-egressdirect)) |

Both are for **remote computers with an `egress`** only: on a computer on this server (`host`), or
without an egress, they are refused with the reason. Clearing `egress` clears them too. Existing
computers do not change: browser mode with the `direct` policy is exactly the behaviour before.

**Failure policy** (the computer's, else `settings.egressFailurePolicy`, else `block` in full mode and
`direct` in browser mode):

- `block` — fail closed: nothing leaves the machine except the tailnet itself, DNS and the
  provider's control traffic, until the proxy answers again (then it goes back through the tunnel by
  itself). The browser does not run meanwhile (it says why).
- `direct` — out from the provider's own address until the proxy answers, then back into the tunnel.
  A browser profile signed in through the proxy still pauses instead of going direct (as always).
- `pause` — like `block`, and the tasks running on the computer (and the pending ones pinned to it:
  their `sandbox.computer`, or their agent's default computer) are **paused** with the reason
  `egress proxy "home" unreachable from computer nina (failure policy pause)`, then resumed, told
  why, when it answers again. While they are paused the computer is kept up (not idle-stopped) so the
  proxy's return is seen.

#### Direct destinations (`egressDirect`)

A home line is often much slower up than down (seen live: about 50 KB/s up against 3 MB/s down
through a Raspberry on a home fibre line), so pushing a website or a large upload through the proxy
can take forever. `egressDirect` lists destinations that go out **directly from the provider's
address** even in full mode, while everything else keeps going through the proxy:

```bash
curl -sS -X PATCH "$URL/api/v1/computers/nina" -H "authorization: Bearer $POLPO_KEY" \
  -H "content-type: application/json" -d '{"egressDirect": ["sitoinchat.it", "*.sitoinchat.it"]}'
```

- Entries are hostnames (`sitoinchat.it`, `api.sitoinchat.it`) or domain suffixes
  (`*.sitoinchat.it`; `.sitoinchat.it` is read the same), at most 50, lowercased and de-duplicated.
  No IP addresses, ports, paths or schemes. `null` or `[]` clears the list; clearing `egress` clears
  it too. Only full mode uses it (in browser mode it is kept, unused; the dashboard shows the field
  only in full mode and clears it when you switch back to browser).
- **In the VM** (`tunnel.sh` v6): the names are written to `/tmp/polpo-tailnet/direct.list` and
  resolved **inside the VM** (IPv4, through DNS, which is exempt from the tunnel), so CDN-dependent
  answers are the ones the machine itself gets. Each address gets an ip rule
  `108: to <address> lookup main`: its traffic takes the main table and leaves from the provider's
  address, never reaching `polpo0`. A routing rule is part of the route lookup a connect makes before
  its first packet, so this works with both exemptions (`cgroup`, `uid`) and with the
  `unreachable default` block.
- **Active and blocked alike**: the rules are there in `up` and in `block`, so a destination you
  listed as direct **stays reachable even while the proxy is down and the rest of the machine is
  blocked** — that is the point of listing it (it never leaves through the home line, so the proxy's
  state does not matter to it). With the `direct` policy the whole tunnel is down meanwhile anyway.
- **Refreshed**: addresses behind CDNs change, so `tunnel.sh direct` runs on every egress check
  (once a minute, and right after a change, start or block): new addresses are added before stale
  ones are removed (no gap). A name that does not resolve keeps its last addresses
  (`direct.cache`) and is reported as not resolved. At most 400 addresses in all.
- **Suffixes**: subdomains cannot be enumerated, so `*.sitoinchat.it` routes the addresses of
  `sitoinchat.it` itself. List the subdomains that matter (e.g. `api.sitoinchat.it`,
  `upload.sitoinchat.it`); on a CDN they often share addresses anyway.
- **Proxy variables**: where commands also get `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`
  (`sandbox.egressScope: "all"`), the direct destinations are added to `NO_PROXY` (`*.sitoinchat.it`
  as `.sitoinchat.it`), so those programs do not send them to the proxy either.
- **IPv6** stays rejected for them too, as for everything in full mode: programs fall back to IPv4.
- The status (`GET /computers/:id/egress`, `polpo_egress_status`, the computer page) shows the
  names, how many addresses go out directly and the names that did not resolve.

A machine with the previous script (`tunnel.sh` v5) gets the new one at its next check, and the
direct rules are added then; nothing changes for computers without `egressDirect`.

**How it works in the VM** (as root; `sudo -n` when commands run as another user):
a TUN device `polpo0` (198.18.0.1/15) with tun2socks v2.6.0 pointed at the tailnet forwarder
(`socks5://127.0.0.1:1081`); routing table 77 with `default dev polpo0 src <uplink address>` (the
source must be the uplink's: rerouted packets would otherwise keep 198.18.0.1); ip rules that keep
the main table for marked packets, DNS, the provider's control network (169.254.0.0/16 on Daytona,
plus replies from its daemons' ports and E2B's envd), the uplink's subnet and loopback. `block`
with the `cgroup` exemption keeps that route through `polpo0` (no tun2socks needed) and adds nft
table `inet polpo_block`, which rejects whatever still leaves through the device (TCP reset, ICMP
admin-prohibited otherwise: nothing goes out, connections fail at once); with the `uid` exemption
(or a VM without `/dev/net/tun`) it swaps table 77's default for `unreachable default`. Why the
difference: a TCP connect looks its route up **before its first packet exists**, with the socket's
mark (0). The `cgroup` exemption marks *packets* in nft, so with `unreachable default` the cgroup's
connects failed with "network is unreachable" before nft ever saw a packet: tailscaled could not
reach its control plane (`fetch control key … dial tcp …`, `NeedsLogin`, `tailscale up` timing out)
on every machine blocked before it had joined, e.g. a computer recreated by recover / reset with a
`block` or `pause` policy (2026-12-06). It had worked only where tailscale joined before the block,
and its long-lived connections survived. Through the device the lookup succeeds, the cgroup's
packets are marked and routed again to the main table, and the rest is rejected. The `uid`
exemption never had the problem: ip rule 107 (`uidrange`) is part of that lookup. A machine left
with the older block (`tunnel.sh` v4) is blocked again the new way by the next check or start.
While the tunnel or the block is installed, **rp_filter is off** (0) on `all`, `default`, the
uplink and the device. The replies to the exempt traffic (tailscaled, DNS) arrive on the uplink
unmarked, so their reverse-path lookup goes through table 77. In block mode that lookup hits
`unreachable default`, and even loose mode (2) dropped them before input: tailscaled could send but
never heard back. The values from before are saved once in `/tmp/polpo-tailnet/rpf.saved`, and
`down` puts them back. `tunnel.sh inspect` reports the value in effect on the uplink (`rpf=`). A VM
found with it on is set up again by the next check.

tailscaled's own traffic must go out directly, or the tunnel would loop into itself (or, blocked,
the tailnet could never come back). How it is exempt is chosen once per VM (`/tmp/polpo-tailnet/exempt.method`):

- **`cgroup`** (Daytona v2: kernel 6.18, root) — tailscaled, the forwarder and tun2socks in a
  `net_cls` cgroup whose packets nft marks `0x77`. Used only when the classid really reaches the
  sockets: a UDP datagram sent from inside the cgroup must be counted by an nft `meta cgroup` rule,
  and `/proc/config.gz`, when present, must have `CONFIG_NET_CLS_CGROUP`. tailscaled joins the cgroup
  itself before its exec (its first connections are already exempt), and `tunnel.sh exempt` puts
  any helper found outside it back in (after a start, and before every `tailscale up`). A
  tailscaled that has not joined is joined with the block in place: the block is never lowered for
  everything to let it in.
- **`uid`** (E2B: kernel 6.1 without `CONFIG_NET_CLS_CGROUP`; there the cgroup mounts but its classid
  never reaches a socket, and tailscaled was locked out of its own tailnet) — a system user
  `polpo-net` is created and runs tailscaled (userspace networking, as before); nft marks its packets
  by `meta skuid`, and ip rule 107 `uidrange` (a routing rule: it needs no netfilter) keeps the main
  table for them. The tailscale CLI runs as root (tailscaled's admin), tailscaled is stopped as root,
  by pid file; `/tmp/polpo-tailnet` becomes group-writable for `polpo-net` (its pid file, socket and
  log; the auth key file stays 0600, readable by its owner only). The forwarder and tun2socks only
  talk over loopback, so they need no exemption. A tailscaled found running as another user (it
  started before the tunnel chose `uid`) is restarted as `polpo-net` and joins again.

The runner image `polpo-runner-vm-5` ships tun2socks, iproute2 and nftables; VMs from older images
(and E2B templates without them) get them at first use (apt, and a pinned tun2socks download with
its SHA-256 checked).

**Downloads on a blocked machine**: a fail-closed start blocks the machine before anything is
downloaded, so on a fresh VM without the binaries (an E2B sandbox; a Daytona v2 machine from the
`vm-4` fallback image, which may have tailscale but not tun2socks; a Daytona registry image) the
pinned downloads of tailscale and tun2socks go through the exemption, never by unblocking:
`tunnel.sh fetch <url>` runs curl as `polpo-net` (`uid`) or from inside the direct cgroup
(`cgroup`) and writes the body to stdout; the install command (as the VM's user) writes the file,
checks the SHA-256 and installs into `/tmp/polpo-tailnet/bin` (0755: tailscaled runs as
`polpo-net`, the tailscale CLI and tun2socks as root). Before the first block (no
`exempt.method` yet) it is a plain curl. A download that fails is reported in the status (the
error says what is missing and how the download went out) and in the tunnel's error, instead of a
bare `blocked`; it is retried on the next check. apt (iproute2, nftables) runs only before the
first block, since `block` needs them; they are looked for on root's PATH (on E2B `nft` is only in
`/usr/sbin`).

Only a check that found the egress `active` is shared with other processes
(`.polpo/tailnet-egress.json`): a status read of a machine still blocked while the proxy answers is
not, so polling the status page never delays the health check that brings the tunnel up. Every check repairs only what is missing (a Daytona v2 wake from a memory
snapshot keeps it all; a tailscaled that was restarted joins the cgroup again). Switching back to
browser mode, or removing the egress, takes the tunnel down (idempotent; a hibernated computer: when
it wakes).

**Fail closed from the start**: with `egressMode: "full"` and a `block` / `pause` policy, the machine
is blocked as part of every start, resume or wake, before Polpo hands it out (exec, task runs,
harnesses) and before the tailnet is up — tailscaled, DNS and the provider's control traffic stay
exempt; the tunnel comes up as soon as the proxy answers. A machine found already running that this
Polpo process has not checked yet gets the same before its first use. Before this, a just-started E2B
computer answered `curl api.ipify.org` with the provider's address until the first check. With the
`direct` policy it goes out directly until the tunnel is set up, and the status says so
(`direct-fallback`, "not set up yet: traffic goes out directly"). If the machine cannot be blocked
(no root, no apt to install nftables) the computer's activity log says so.

**Changes are applied, and what is reported is what the machine does**: changing a running
computer's egress proxy, mode or policy applies it at once (not at the next minute's check): the
forwarder is restarted towards the new proxy, then `blocked` puts `unreachable default` in table 77,
`direct-fallback` removes the tunnel's rules and routes, `active` brings the tunnel up. Each is
verified on the machine afterwards (blocked: nothing goes out; direct: the provider's address;
active: the proxy's address, checked again after a proxy change). The status endpoints, which never
change anything, report what the routes and the forwarder do now — e.g. "still going out via the
previous proxy" until the change is applied, or `blocked` for a full route whose proxy does not
answer even when the policy is `direct`.

**Health**: once a minute the server checks every running computer in full mode (or with a `block`
/ `pause` policy), keeps its tunnel as the policy wants, and announces each change of state as
`computer:changed` with `action: "egress"`, `egressState` (`active`, `blocked`, `direct-fallback`,
`paused`, `off`), `previousEgressState` and `exitIp`. "Active" in full mode is declared only after
an end-to-end check: the public address seen through the tunnel is the one seen through the proxy
(or at least not the provider's own); traffic still leaving from the provider's address is treated
as a failure (the policy applies). The check is repeated every 10 minutes.

**Limits**: UDP other than DNS is not tunnelled (QUIC falls back to TCP; WebRTC/voice may not
work), DNS goes to the VM's resolvers directly, IPv6 out of the machine is rejected (only IPv4 is
tunnelled, so nothing leaks over IPv6). Everything is as fast as the home line through Tailscale
(seen live: ~1.3 MB/s through home vs ~10 MB/s direct) — model API calls of a harness also go
through home in full mode. Verified on Daytona v2 VMs (root, `/dev/net/tun`, cgroup v2 with
`CONFIG_NET_CLS_CGROUP`: the `cgroup` exemption). E2B (user `user` with passwordless sudo,
`/dev/net/tun`, nftables, no `CONFIG_NET_CLS_CGROUP`) uses the `uid` exemption.

**E2B notes** (verified live: kernel 6.1, exit `194.147.9.42` through home, provider address
`35.199.166.10`):

- The network is unusual: eth0 has only a link-local address (`169.254.0.21/30`, default via
  `169.254.0.22`, NAT by the provider). Several things follow from that:
  - The blocked state needs rp_filter off (see above).
  - Tailscale's netmon does not count a link-local-only interface as a usable IPv4 (`link state:
    … ifs={eth0:[llu4 llu6]} v4=false`). tailscaled therefore paused its control client
    (`control: setPaused(true)`), stayed "Logged out", and `tailscale up` timed out. That happens
    whenever the `polpo0` device (198.18.0.1) is missing, which is exactly a fail-closed start. Once
    the device exists, netmon sees `v4=true`.
  - tailscaled is therefore always started with `TS_ASSUME_NETWORK_UP_FOR_TEST=1` (Tailscale's
    `envknob.AssumeNetworkUp`; in 1.104.7 both the control client's pause and magicsock honour it).
    Where an interface has a routable address (Daytona) the knob changes nothing.
- There is no `sysctl` binary: the script writes `/proc/sys` directly. `nft` is only on root's PATH
  (the script runs as root through `sudo -n`).
- The nft `v6` chain matches `meta nfproto ipv6` (checked in the bytecode). `nft list` hides that
  match next to `reject with icmpv6`, but IPv4 is not rejected: ordinary processes of `user` (curl,
  python, node) go out through the tunnel, and IPv6 is unreachable.
- On E2B, stop is a pause with a memory snapshot. Right after start the machine is closed (no
  provider address leaks), and it is active again a few seconds later.

### Ephemeral machines

A task on an **ephemeral** remote machine (`sandbox.computer: "ephemeral"` with `sandbox.provider`
`"daytona"` or `"e2b"`: a VM made for the run and deleted at its end) goes out through an egress
proxy too, with the same requirements as a computer (settings.tailscale, a SOCKS5 proxy on a tailnet
address):

```json
"sandbox": { "computer": "ephemeral", "provider": "daytona", "egress": "home", "egressScope": "browser" }
```

| Field | Levels | Meaning |
|---|---|---|
| `egress` | task → mission → agent sandbox | the proxy name in `settings.egressProxies`; absent: the agent's `browserEgress` (none: direct from the VM) |
| `egressScope` | task → mission → agent sandbox | `"browser"` (default): only Polpo's browser goes through the proxy; `"all"`: the commands too |

The VM joins the tailnet as an ephemeral node of its own (`<prefix>-<project>-eph-<run>`), which
leaves the tailnet when the VM is deleted. A proxy that cannot be used from a VM (no
`settings.tailscale`, not SOCKS5, not a tailnet address) is said in the server log and the browser
goes out directly from the VM.

With `egressScope: "all"` the run's commands (the harness runtime's, and Polpo's own commands in
the VM such as `run_with_vault`; on Polpo's engine its `bash`) get `HTTP_PROXY`, `HTTPS_PROXY` and
`ALL_PROXY` (and the lower-case names) set to `socks5h://127.0.0.1:1081`, the tailnet forwarder,
with `NO_PROXY` for the machine itself and the model relay / the model's API (model calls never go
through the home connection). Programs that honour these variables (curl, wget, git, pip, Python
`requests` with SOCKS support…) go out through the proxy; others, and Node's built-in `fetch`, go
out directly. If the proxy does not answer from the VM the run fails (harness) or the command is
not run (Polpo's engine), saying why: a task that asks for all its traffic through home never
goes out another way silently. `egressScope` also applies on a declared remote computer with an
`egress`.

### Status

- `GET /api/v1/computers/nina/egress`: `tailnet` (`up`, `down`, `starting`, or `off` when the computer is
  not running: it never starts it to look), `node`, `tailnetIp`, `path` (`direct` or `derp`, with `relay`,
  the DERP region), `proxyReachable`, `effective` (where its browser goes out now), `error`, and
  `rejoining: true` while a stale node re-joins the tailnet (a status check that finds one starts that);
  `mode`, `failurePolicy` (in effect) and, in full mode or with a `block` / `pause` policy, `tunnel`
  (`state`, `exitIp`, `directIp`, `verifiedAt`, `checkedAt`, `error`).
- `GET /api/v1/computers/:id` has `egressStatus` (mode, policy, last state seen, exit address, when) without
  running anything in the VM; the dashboard shows it as a badge on the computer and in its settings.
- Polpo's `egress_status` (and MCP `polpo_egress_status`) lists the same for every remote computer with an egress.

### Latency

From a cloud VM to a machine at home behind NAT, Tailscale usually cannot punch a direct path and relays
through **DERP** (the nearest region of both ends): expect tens to a couple of hundred milliseconds more
per round trip, and DERP's throughput. Pages load slower than from the server; it is fine for browsing,
not for bulk downloads. `path: "direct"` appears when a direct UDP path was found (e.g. the home router
allows it, or UPnP/NAT-PMP is on).

### Troubleshooting

| Symptom | Look at |
|---|---|
| `No Tailscale auth key in the vault entry …` | The entry exists, with a field named `authKey` (or `key`, `token`). |
| `tailscale up failed: … invalid key` / `requested tags … are invalid or not permitted` | The key expired or was revoked; the key's tags and `settings.tailscale.tags` must match, and `tagOwners` must list the tag. |
| `Tailscale refused the OAuth client secret` / `Tailscale refused a new auth key` | The OAuth client was revoked, or it lacks Auth Keys: Write or the tag in `settings.tailscale.tags` (default `tag:polpo-sandbox`). |
| `tailnet up`, `proxyReachable: false` | The home machine or `microsocks` is off, or the ACL lacks `tag:polpo-sandbox → ahp0:1080`. From the VM: `/tmp/polpo-tailnet/bin/tailscale --socket=/tmp/polpo-tailnet/tailscaled.sock ping 100.101.55.7` (or `tailscale` if in PATH). |
| `Tailscale is not installed in the VM and its download failed` | The VM has no network to `pkgs.tailscale.com` (network rule), or an unsupported architecture. On a blocked machine (full mode) the message says how it went out: `as the network user polpo-net` / `from the direct cgroup` (the exemption: check that `sudo -u polpo-net curl https://api.ipify.org` answers in the VM). Rebuild the runner image so it is preinstalled. Retried on every check. |
| `The full tunnel could not be installed (tun2socks missing)` | As above, for `github.com` (tun2socks release). The machine stays blocked meanwhile; retried on every check. |
| `tailscaled could not start` | `/tmp/polpo-tailnet/tailscaled.log` in the VM. |
| After a hibernation or resume: `proxyReachable: false`, `effective: direct (home unreachable…)`; in the VM `tailscale status` shows Self offline and "Unable to connect to the Tailscale coordination server" / "hasn't received a network map … in 63h" | The node from before the snapshot was removed from the tailnet (ephemeral key, state in memory). Polpo now restarts tailscaled and joins again by itself (status "re-joining the tailnet"). If it does not come back: the error after "Re-joining the tailnet (…) failed:" says why (expired or single-use key, tags or ACL); by hand, `kill $(cat /tmp/polpo-tailnet/tailscaled.pid) $(cat /tmp/polpo-tailnet/fwd.pid)` in the VM and the browser's next command joins again. |
| `Re-joining the tailnet (…) failed: tailscale up failed: …` | As for `tailscale up failed` above: the key must be **reusable** (every re-join uses it again), not expired, pre-approved (no `NeedsMachineAuth`), with tags the ACL's `tagOwners` allows. |
| Several nodes `polpo-sbx-…-nina-1`, `-2` in the admin console | Earlier nodes of the same computer that have not expired yet (ephemeral nodes go after being offline a while); harmless. |
| The browser keeps saying "paused" | Its profile was used through the proxy and the proxy is unreachable: bring the home machine back, or clear the profile (`browser_profile_clear`) to let it go out directly. |
