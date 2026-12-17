/**
 * Full-machine egress (egressMode "full") and egress failure policies: the schema (computers and
 * settings), the reference a run carries, the VM script (rules, `-loglevel warn`, the uplink source
 * on table 77, kill by pid file only, rollback idempotent: run against stub ip / nft), the policy
 * decisions, the runtime (mocked VM: up, verification, block, direct, leftover teardown, browser
 * mode untouched), the browser's refusal under block / pause, and the server's health watcher
 * (state events, pause and resume of the computer's tasks).
 */
import { afterEach, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EGRESS_DIRECT_MAX, computerEgressMode, effectiveEgressFailurePolicy, egressDirectNoProxy, parseComputer, tailnetEgressFor,
  type ComputerConfig, type TailnetEgressRef,
} from "@polpo-ai/core/sandbox";
import {
  EGRESS_TUNNEL_INSTALL_COMMAND, EGRESS_TUNNEL_RULE_PREFS, EGRESS_TUNNEL_SCRIPT, EGRESS_TUNNEL_SCRIPT_FILE, EGRESS_TUNNEL_SCRIPT_VERSION,
  EGRESS_TUNNEL_DIRECT_PREF, TUN2SOCKS_SHA256, TUN2SOCKS_VERSION, desiredTunnel, describeTunnel, egressTunnelCommand, observedTunnelState, parseDirectSync, parseExitIps,
  blockKeepsExemption, parseTunnelInspection, refFailurePolicy, tunnelHealthy, tunnelNeedsExempt, tunnelPresent,
} from "../sandbox/egress-tunnel.js";
import {
  EGRESS_TUNNEL_DOWN_IF_PRESENT_COMMAND, TAILNET_ASSUME_NETWORK_UP_ENV, TAILNET_DAEMON_COMMAND, TAILNET_INSPECT_COMMAND, TAILNET_INSTALL_COMMAND, TAILNET_RESTART_COMMAND,
  TAILSCALE_SHA256, TAILSCALE_VERSION, TailnetEgress, parseInspection, tailnetCommandProxyEnv, tailnetUpCommand, type TailnetHost,
} from "../sandbox/tailnet-egress.js";
import { EgressHealth, egressPauseReason, egressWatched, tasksOnComputer } from "../sandbox/egress-health.js";
import { decideRemoteEgress } from "../tools/browser-egress.js";
import { egressLine } from "../server/mcp-server/computers.js";
import { buildComputerCard, computerCardText } from "../server/mcp-computer-card.js";

const settings = { tailscale: { authKey: { owner: "ops", service: "tailscale" } }, egressProxies: { home: "socks5://100.101.55.7:1080" } };
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("schema", () => {
  test("a remote computer with an egress takes egressMode and egressFailurePolicy", () => {
    const c = parseComputer({ id: "nina", kind: "daytona", egress: "home", egressMode: "full", egressFailurePolicy: "pause" });
    expect(c).toMatchObject({ egressMode: "full", egressFailurePolicy: "pause" });
    // "browser" is the default: not stored
    expect(parseComputer({ id: "nina", kind: "e2b", egress: "home", egressMode: "browser" }).egressMode).toBeUndefined();
  });

  test("refused on host, without an egress, or with unknown values", () => {
    expect(() => parseComputer({ id: "h", kind: "host", egress: "home", egressMode: "full" })).toThrow(/remote computers/);
    expect(() => parseComputer({ id: "h", kind: "host", egress: "home", egressFailurePolicy: "block" })).toThrow(/remote computers/);
    expect(() => parseComputer({ id: "nina", kind: "daytona", egressMode: "full" })).toThrow(/needs an egress proxy/);
    expect(() => parseComputer({ id: "nina", kind: "daytona", egress: "home", egressMode: "all" })).toThrow(/egressMode/);
    expect(() => parseComputer({ id: "nina", kind: "daytona", egress: "home", egressFailurePolicy: "retry" })).toThrow(/block, direct, pause/);
  });

  test("the policy in effect: the computer's, else the settings', else the mode's default", () => {
    expect(effectiveEgressFailurePolicy({}, {})).toBe("direct");
    expect(effectiveEgressFailurePolicy({ egressMode: "full" }, {})).toBe("block");
    expect(effectiveEgressFailurePolicy({ egressMode: "full" }, { egressFailurePolicy: "pause" })).toBe("pause");
    expect(effectiveEgressFailurePolicy({ egressMode: "full", egressFailurePolicy: "direct" }, { egressFailurePolicy: "pause" })).toBe("direct");
    expect(computerEgressMode(undefined)).toBe("browser");
  });

  test("the run's reference: unchanged for browser-only egress with the default policy", () => {
    const browser = tailnetEgressFor({ id: "nina", kind: "daytona", egress: "home" }, settings)!;
    expect(browser.tailnet.mode).toBeUndefined();
    expect(browser.tailnet.failurePolicy).toBeUndefined();
    const full = tailnetEgressFor({ id: "nina", kind: "daytona", egress: "home", egressMode: "full" }, settings)!;
    expect(full.tailnet).toMatchObject({ mode: "full", failurePolicy: "block" });
    const paused = tailnetEgressFor({ id: "nina", kind: "daytona", egress: "home" }, { ...settings, egressFailurePolicy: "pause" })!;
    expect(paused.tailnet).toMatchObject({ failurePolicy: "pause" });
    expect(paused.tailnet.mode).toBeUndefined();
  });

  test("egressDirect: hostnames and *.suffixes, normalised and de-duplicated; addresses, ports, paths, schemes and too many refused", () => {
    const c = parseComputer({ id: "nina", kind: "daytona", egress: "home", egressMode: "full", egressDirect: [" SitoInChat.it ", ".sitoinchat.it", "*.sitoinchat.it", "api.sitoinchat.it.", "sitoinchat.it", ""] });
    expect(c.egressDirect).toEqual(["sitoinchat.it", "*.sitoinchat.it", "api.sitoinchat.it"]);
    for (const bad of ["https://sitoinchat.it", "1.2.3.4", "sitoinchat.it:443", "sitoinchat.it/upload", "localhost", "*.it", "a_b.it", "-x.it", 42]) {
      expect(() => parseComputer({ id: "nina", kind: "daytona", egress: "home", egressMode: "full", egressDirect: [bad] }), String(bad)).toThrow(/egressDirect/);
    }
    expect(() => parseComputer({ id: "nina", kind: "daytona", egress: "home", egressMode: "full", egressDirect: "sitoinchat.it" })).toThrow(/egressDirect must be a list/);
    const many = Array.from({ length: EGRESS_DIRECT_MAX + 1 }, (_, i) => `h${i}.example.com`);
    expect(() => parseComputer({ id: "nina", kind: "daytona", egress: "home", egressMode: "full", egressDirect: many })).toThrow(/at most 50/);
    expect(parseComputer({ id: "nina", kind: "daytona", egress: "home", egressMode: "full", egressDirect: many.slice(0, 50) }).egressDirect).toHaveLength(50);
    // empty: not stored
    expect(parseComputer({ id: "nina", kind: "daytona", egress: "home", egressMode: "full", egressDirect: [] }).egressDirect).toBeUndefined();
    // remote computers with an egress only (like egressMode)
    expect(() => parseComputer({ id: "h", kind: "host", egress: "home", egressDirect: ["sitoinchat.it"] })).toThrow(/remote computers/);
    expect(() => parseComputer({ id: "nina", kind: "daytona", egressDirect: ["sitoinchat.it"] })).toThrow(/egressDirect needs an egress proxy/);
    // harmless in browser mode: kept, not in the run's reference
    const browser = parseComputer({ id: "nina", kind: "daytona", egress: "home", egressDirect: ["sitoinchat.it"] });
    expect(browser.egressDirect).toEqual(["sitoinchat.it"]);
    expect(tailnetEgressFor(browser, settings)!.tailnet.direct).toBeUndefined();
    expect(tailnetEgressFor(c, settings)!.tailnet.direct).toEqual(["sitoinchat.it", "*.sitoinchat.it", "api.sitoinchat.it"]);
    // nothing changes for a computer without it
    expect(tailnetEgressFor({ id: "nina", kind: "daytona", egress: "home", egressMode: "full" }, settings)!.tailnet).not.toHaveProperty("direct");
  });

  test("egressDirect goes into NO_PROXY where the proxy variables are set (*.domain as .domain)", () => {
    expect(egressDirectNoProxy(["sitoinchat.it", "*.cdn.example.com"])).toEqual(["sitoinchat.it", ".cdn.example.com"]);
    const env = tailnetCommandProxyEnv(["relay.polpo.example"], ["sitoinchat.it", "*.sitoinchat.it"]);
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1,relay.polpo.example,sitoinchat.it,.sitoinchat.it");
    expect(env.no_proxy).toBe(env.NO_PROXY);
    // without it: as before
    expect(tailnetCommandProxyEnv(["relay.polpo.example"]).NO_PROXY).toBe("localhost,127.0.0.1,::1,relay.polpo.example");
  });
});

describe("the VM script", () => {
  test("tun2socks with -loglevel warn, the uplink source on table 77, the rules, kill by pid file only", () => {
    const s = EGRESS_TUNNEL_SCRIPT;
    expect(s).toContain(EGRESS_TUNNEL_SCRIPT_VERSION);
    expect(s).toContain("-loglevel warn'");
    expect(s).not.toMatch(/-loglevel warning/);
    expect(s).toContain('ip route replace default dev "$DEV" src "$SRC" table $TABLE');
    expect(s).toContain("ip route replace unreachable default table $TABLE");
    expect(s).toContain('oifname "$DEV" meta mark != $MARK meta l4proto tcp reject with tcp reset');
    expect(s).toContain("ip -4 rule add pref 100 fwmark $MARK lookup main");
    // an SSH machine: sshd's replies keep the main table (Polpo drives it over SSH)
    expect(s).toContain("ip -4 rule add pref 109 ipproto tcp sport 22 lookup main");
    expect(s).toContain("ip -4 rule add pref 110 to 169.254.0.0/16 lookup main");
    expect(s).toContain("ip -4 rule add pref 112 to 127.0.0.0/8 lookup main");
    expect(s).toContain("ip -4 rule add pref 120 lookup $TABLE");
    expect(s).toContain('SEL="meta cgroup $CLASSID"');
    expect(s).toContain('SEL="meta skuid $(id -u "$NU")"');
    expect(s).toContain("$SEL meta mark set $MARK");
    expect(s).toContain('ip -4 rule add pref 107 uidrange "$NUID-$NUID" lookup main');
    expect(s).toContain("CONFIG_NET_CLS_CGROUP");
    expect(s).toContain("udp dport 53 meta mark set $MARK");
    expect(s).toContain("net_cls.classid");
    expect(s).toContain("cgroup.procs");
    expect(s).not.toMatch(/pkill|killall/);
    // teardown: the rules go first (traffic goes direct at once), the device last
    const down = s.slice(s.indexOf("down() {"));
    expect(down.indexOf("ip -4 rule del")).toBeLessThan(down.indexOf("ip route flush"));
    expect(down.indexOf("ip route flush")).toBeLessThan(down.indexOf("ip link del"));
    expect(EGRESS_TUNNEL_RULE_PREFS).toEqual([100, 101, 102, 103, 104, 105, 106, 107, 109, 110, 111, 112, 120]);
  });

  test("v6: the direct destinations (egressDirect) are applied by up / block, refreshed by `direct`, removed by down", () => {
    expect(EGRESS_TUNNEL_SCRIPT_VERSION).toBe("polpo-tunnel v7");
    expect(EGRESS_TUNNEL_DIRECT_PREF).toBe(108);
    expect(EGRESS_TUNNEL_SCRIPT).toContain("direct) shift; directset \"$@\";;");
    expect(EGRESS_TUNNEL_SCRIPT).toContain("ip -4 rule add pref $DPREF to \"$a\" lookup main");
    expect(EGRESS_TUNNEL_SCRIPT).toContain("getent ahostsv4");
    // up / block apply the list already in the VM; down clears the rules
    expect(/has 120 \|\| \{ echo "the routing rules could not be added" >&2; return 1; \}\n  directsync\n/.test(EGRESS_TUNNEL_SCRIPT)).toBe(true);
    expect(/rule del pref \$p[^\n]*\n  directclear\n/.test(EGRESS_TUNNEL_SCRIPT)).toBe(true);
    // the names travel quoted; anything that is not a validated name is dropped
    const cmd = egressTunnelCommand("direct", ["sitoinchat.it", "*.sitoinchat.it", "bad;rm -rf /", "$(x)"]);
    expect(cmd).toContain("sh /tmp/polpo-tailnet/tunnel.sh direct 'sitoinchat.it' '*.sitoinchat.it';");
    expect(cmd).not.toContain("bad");
    expect(cmd).not.toContain("$(x)");
    expect(egressTunnelCommand("direct")).toContain("tunnel.sh direct;");
    expect(parseDirectSync("direct=3\nunresolved=a.it,b.it\n")).toEqual({ addresses: 3, unresolved: ["a.it", "b.it"] });
    expect(parseDirectSync("direct=0\nunresolved=\n")).toEqual({ addresses: 0, unresolved: [] });
  });

  test("it is valid POSIX sh", () => {
    const r = spawnSync("sh", ["-n"], { input: EGRESS_TUNNEL_SCRIPT });
    expect(r.status).toBe(0);
  });

  test("rollback is idempotent (stub ip / nft, as a non-root user)", () => {
    const d = mkdtempSync(join(tmpdir(), "polpo-tunnel-")); dirs.push(d);
    const bin = join(d, "bin"); mkdirSync(bin);
    const log = join(d, "calls.log");
    for (const tool of ["ip", "nft"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> '${log}'\nexit 0\n`);
      chmodSync(join(bin, tool), 0o755);
    }
    const state = join(d, "state"); mkdirSync(state);
    writeFileSync(join(state, "tunnel.mode"), "full");
    const script = join(d, "tunnel.sh");
    writeFileSync(script, EGRESS_TUNNEL_SCRIPT.replace("D=/tmp/polpo-tailnet", `D=${state}`));
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    for (let i = 0; i < 2; i++) {
      const r = spawnSync("sh", [script, "down"], { env, encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("tunnel=down");
    }
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("ip route flush table 77");
    expect(calls).toContain("nft delete table inet polpo_egress");
    expect(calls).toContain("ip link del polpo0");
    expect(() => readFileSync(join(state, "tunnel.mode"))).toThrow();
    // inspect as a non-root user says so (up would refuse)
    const ins = parseTunnelInspection(spawnSync("sh", [script, "inspect"], { env, encoding: "utf8" }).stdout);
    if (process.getuid?.() !== 0) expect(ins.root).toBe(false);
    expect(ins.route).toBe("none");
  });

  test("commands: as root or through sudo -n; the installer pins tun2socks and checks its checksum", () => {
    expect(egressTunnelCommand("up")).toContain(`sh ${EGRESS_TUNNEL_SCRIPT_FILE} up`);
    expect(egressTunnelCommand("up")).toContain("sudo -n sh");
    expect(EGRESS_TUNNEL_INSTALL_COMMAND).toContain(`v${TUN2SOCKS_VERSION}/$F.zip`);
    expect(EGRESS_TUNNEL_INSTALL_COMMAND).toContain(TUN2SOCKS_SHA256.amd64);
    expect(EGRESS_TUNNEL_INSTALL_COMMAND).toContain("sha256sum -c");
    expect(EGRESS_TUNNEL_INSTALL_COMMAND).toContain("iproute2 nftables");
  });

  test("the runner image ships the same tun2socks, iproute2 and nftables", async () => {
    const image = await import("../sandbox/runner-image.js");
    expect(image.TUN2SOCKS_VERSION).toBe(TUN2SOCKS_VERSION);
    expect(image.TUN2SOCKS_SHA256).toEqual(TUN2SOCKS_SHA256);
    expect(image.APT_PACKAGES).toEqual(expect.arrayContaining(["iproute2", "nftables"]));
    expect(image.ROOT_STEPS.some((s: string) => s.includes("tun2socks-linux-$A") && s.includes(TUN2SOCKS_SHA256.arm64))).toBe(true);
  });

  test("inspection, presence, health and the exit addresses parse", () => {
    const t = parseTunnelInspection("root=1\nip=1\nnft=1\nt2sbin=1\ndevtun=1\ndev=1\nt2s=1\nrules=11\nrulesok=1\nroute=full\nnfttable=1\ncgroup=1\ncg_tailscaled=0\ncg_fwd=1\ncg_t2s=1\nmode=full\n");
    expect(t).toMatchObject({ root: true, tools: true, route: "full", rules: 11, exempt: { tailscaled: false, fwd: true, t2s: true } });
    expect(tunnelHealthy(t, "full")).toBe(false); // tailscaled restarted outside the cgroup
    expect(tunnelNeedsExempt(t)).toBe(true);
    expect(tunnelPresent(parseTunnelInspection("rules=0\nroute=none\nmode=\n"))).toBe(false);
    expect(parseTunnelInspection("ip=1\nnft=0\nt2sbin=0\n").missing).toEqual(["nftables", "tun2socks"]);
    expect(parseExitIps("tunnel=93.1.2.3\nproxy=93.1.2.3\ndirect=<html>")).toEqual({ tunnel: "93.1.2.3", proxy: "93.1.2.3" });
  });
});

describe("policy", () => {
  test("what the VM should look like", () => {
    expect(desiredTunnel("full", "block", true)).toEqual({ action: "up", state: "active" });
    expect(desiredTunnel("full", "block", false)).toEqual({ action: "block", state: "blocked" });
    expect(desiredTunnel("full", "pause", false)).toEqual({ action: "block", state: "paused" });
    expect(desiredTunnel("full", "direct", false)).toEqual({ action: "down", state: "direct-fallback" });
    expect(desiredTunnel("browser", "direct", true)).toEqual({ action: "down", state: "active" });
    expect(desiredTunnel("browser", "block", false)).toEqual({ action: "down", state: "blocked" });
    expect(refFailurePolicy({ mode: "full" })).toBe("block");
    expect(refFailurePolicy({})).toBe("direct");
  });

  test("an observed tunnel (status only)", () => {
    const full = parseTunnelInspection("rulesok=1\nroute=full\nt2s=1\n");
    const block = parseTunnelInspection("rulesok=1\nroute=block\n");
    const none = parseTunnelInspection("rulesok=0\nroute=none\n");
    expect(observedTunnelState(full, "full", "block", true)).toBe("active");
    expect(observedTunnelState(block, "full", "pause", false)).toBe("paused");
    expect(observedTunnelState(none, "full", "direct", false)).toBe("direct-fallback");
    expect(observedTunnelState(none, "full", "block", true)).toBe("off");
    // what the machine does, not what the policy wants: a full route whose forwarder does not
    // answer carries nothing (blocked), even under policy "direct" (applied on the next check)
    expect(observedTunnelState(full, "full", "direct", false)).toBe("blocked");
    expect(observedTunnelState(parseTunnelInspection("rulesok=1\nroute=full\nt2s=0\n"), "full", "block", true)).toBe("blocked");
    expect(observedTunnelState(block, "full", "direct", true)).toBe("blocked");
    expect(describeTunnel({ mode: "full", failurePolicy: "block", state: "active", exitIp: "93.1.2.3", checkedAt: "" }, "home")).toBe("all traffic goes out via home (exit 93.1.2.3)");
  });
});

const ref = (o: Partial<TailnetEgressRef> = {}): TailnetEgressRef => ({
  computerId: "nina", hostname: "polpo-sbx-p-nina", tags: ["tag:polpo-sandbox"], authKey: { owner: "ops", service: "tailscale" },
  proxyHost: "100.101.55.7", proxyPort: 1080, ...o,
});

/** A VM whose tailnet is up (the proxy answers or not) and whose tunnel is a few flags. */
class FakeVm implements TailnetHost {
  calls: string[] = [];
  files = new Map<string, string>();
  proxyUp = true;
  root = true;
  tools = true;
  route: "full" | "block" | "none" = "none";
  rules = 0;
  t2s = false;
  mode = "";
  /** Where traffic goes out through the tunnel ("" = nothing), through the proxy and directly. */
  exitTunnel = "93.1.2.3";
  exitProxy = "93.1.2.3";
  direct = "34.5.6.7";
  /** tun2socks is missing (iproute2 and nftables are there): `block` needs no install. */
  noT2s = false;
  /** The tailnet side: the forwarder's proxy, tailscaled running (and as the network user). */
  target = "100.101.55.7:1080";
  forwarder = true;
  daemon = true;
  /** Proxies that do not answer (a proxy switched off: "test-spento"). */
  dead = new Set<string>();
  /** The exemption the VM's kernel allows ("uid": no net_cls, as on E2B); chosen at the first up / block. */
  kernel: "cgroup" | "uid" = "cgroup";
  method: "" | "cgroup" | "uid" = "";
  /** uid exemption: tailscaled runs as the network user. */
  tsUser = false;
  /** The uplink's rp_filter as tunnel.sh inspect reports it (undefined: an inspect that does not say). */
  rpf: number | undefined = undefined;
  /** tailscale + tailscaled are on the VM (a fresh E2B sandbox: not). */
  bin = true;
  /** Downloads that fail whatever the route (the network, the release site): "tailscale", "tun2socks". */
  downloadFails = new Set<string>();
  /** Each download, and how it went out ("tailscale exemption", "tun2socks direct"…). */
  downloads: string[] = [];
  /** tailscaled has joined the tailnet (false: a fresh machine, NeedsLogin until `tailscale up` reaches the control plane). */
  joined = true;
  /** A block left by tunnel.sh v4 and older: `unreachable default` whatever the exemption. */
  unreachableBlock = false;
  /** The machine has /dev/net/tun. */
  devTun = true;
  /** The VM's direct list (tunnel.sh direct), the addresses routed directly, and what each name resolves to there. */
  directNames: string[] = [];
  directRules = 0;
  resolves: Record<string, string[]> = {};

  /**
   * Whether tailscaled's own TCP connects (control plane, DERP) get out. A connect looks its route
   * up before its first packet exists, with the socket's mark (0): only the ip rules that are part
   * of that lookup help (uidrange: the uid exemption). The cgroup exemption marks packets in nft,
   * so it needs the lookup to succeed first: through the device (full, or a cgroup block), never
   * `unreachable default`.
   */
  controlReachable(): boolean {
    if (this.route === "none") return true;
    if (this.method === "uid") return this.tsUser;
    return this.route === "full" || this.blockVia() === "dev";
  }

  blockVia(): "dev" | "unreachable" | undefined {
    if (this.route !== "block") return undefined;
    return this.method === "cgroup" && this.devTun && !this.unreachableBlock ? "dev" : "unreachable";
  }

  /**
   * A pinned download (the install commands' pfetch): a blocked machine lets out only the exemption,
   * which pfetch uses once the current tunnel.sh (with fetch) and an exemption are there.
   */
  download(what: "tailscale" | "tun2socks", onDone: () => void) {
    const viaExemption = (this.files.get(EGRESS_TUNNEL_SCRIPT_FILE) ?? "").includes(EGRESS_TUNNEL_SCRIPT_VERSION) && this.method !== "";
    const blocked = this.route === "block" || (this.route === "full" && !(this.t2s && this.answers()));
    const via = viaExemption ? (this.method === "uid" ? "as the network user polpo-net" : "from the direct cgroup") : "directly";
    this.downloads.push(`${what} ${viaExemption ? "exemption" : "direct"}`);
    if (this.downloadFails.has(what) || (blocked && !viaExemption)) {
      const url = what === "tailscale" ? `https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE_VERSION}_amd64.tgz` : `https://github.com/xjasonlyu/tun2socks/releases/download/v${TUN2SOCKS_VERSION}/tun2socks-linux-amd64.zip`;
      const label = what === "tailscale" ? `Tailscale ${TAILSCALE_VERSION}` : `tun2socks ${TUN2SOCKS_VERSION}`;
      return { exitCode: 4, stdout: "", stderr: `curl: (7) Failed to connect\nthe download of ${url} failed (${via}, curl exit 7)\n${label} could not be downloaded\n` };
    }
    onDone();
    return { exitCode: 0, stdout: what === "tailscale" ? `${TAILSCALE_VERSION}\n` : "installed\n", stderr: "" };
  }

  /** Whether the proxy the forwarder points at answers. */
  answers(): boolean { return this.proxyUp && this.forwarder && this.daemon && !this.dead.has(this.target); }

  async exec(command: string) {
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    const up = this.answers() ? 1 : 0;
    if (command === TAILNET_INSPECT_COMMAND) {
      this.calls.push("tailnet-inspect");
      const lines = [`bin=${this.bin ? 1 : 0}`, `daemon=${this.daemon ? 1 : 0}`, `forwarder=${this.forwarder ? 1 : 0}`, `target=${this.forwarder ? this.target : ""}`, "fwdv2=1",
        ...(this.forwarder ? [`probe=${up}`] : []), ...(this.daemon ? [`tunnel=${this.proxyUp && !this.dead.has(this.target) ? 1 : 0}`] : [])];
      const script = this.files.get(EGRESS_TUNNEL_SCRIPT_FILE);
      if (script !== undefined) lines.push(`tunv=${script.includes(EGRESS_TUNNEL_SCRIPT_VERSION) ? 1 : 0}`);
      if (this.mode) lines.push(`fullmode=${this.mode}`);
      if (this.method === "uid" && this.daemon) lines.push(`tsuser=${this.tsUser ? 1 : 0}`);
      lines.push("---status---", JSON.stringify({ BackendState: this.joined ? "Running" : "NeedsLogin", Self: { DNSName: "polpo-sbx-p-nina.ts.net.", TailscaleIPs: ["100.80.1.2"], Online: true }, Peer: {} }));
      return ok(lines.join("\n"));
    }
    if (command === TAILNET_RESTART_COMMAND) { this.calls.push("tailnet-restart"); this.daemon = false; this.forwarder = false; this.tsUser = false; return ok(); }
    if (command === TAILNET_DAEMON_COMMAND) {
      this.calls.push("tailnet-daemon");
      if (!this.bin) return { exitCode: 2, stdout: "", stderr: "tailscaled is not installed" };
      this.daemon = true; this.tsUser = this.method === "uid"; return ok();
    }
    if (command === TAILNET_INSTALL_COMMAND) { this.calls.push("tailnet-install"); return this.download("tailscale", () => { this.bin = true; }); }
    if (command.includes(' up --reset --auth-key=file:"$D/authkey"')) {
      this.calls.push("tailscale-up");
      if (!this.controlReachable()) return { exitCode: 1, stdout: "", stderr: "timeout waiting for Tailscale service to enter a Running state; last state=NeedsLogin" };
      this.joined = true; return ok();
    }
    if (command.startsWith("rm -f ")) return ok();
    const fwd = /forwarder\.mjs" serve 1081 1055 '([^']+)' (\d+)/.exec(command);
    if (fwd) { this.calls.push(`forwarder ${fwd[1]}:${fwd[2]}`); this.target = `${fwd[1]}:${fwd[2]}`; this.forwarder = true; return ok(); }
    const direct = /^if \[ "\$\(id -u\)" = 0 \]; then sh \/tmp\/polpo-tailnet\/tunnel\.sh direct((?: '[^']*')*);/.exec(command);
    if (direct) {
      const names = [...direct[1]!.matchAll(/'([^']*)'/g)].map((m) => m[1]!);
      this.calls.push(names.length ? `direct ${names.join(",")}` : "direct");
      this.directNames = names;
      if (this.route === "none") { this.directRules = 0; return ok("direct=0\nunresolved="); }
      const addresses = new Set<string>();
      const unresolved: string[] = [];
      for (const n of names.map((x) => x.replace(/^\*\./, ""))) {
        if (this.resolves[n]?.length) this.resolves[n]!.forEach((a) => addresses.add(a));
        else unresolved.push(n);
      }
      this.directRules = addresses.size;
      return ok(`direct=${addresses.size}\nunresolved=${unresolved.join(",")}`);
    }
    for (const action of ["inspect", "up", "block", "down", "exempt", "ip", "egress"] as const) {
      if (command !== egressTunnelCommand(action)) continue;
      this.calls.push(action);
      const choose = () => { if (!this.method) this.method = this.kernel; };
      switch (action) {
        case "inspect": {
          const set = this.route !== "none";
          const ts = this.method === "uid" ? (this.daemon ? [`cg_tailscaled=${this.tsUser ? 1 : 0}`] : []) : ["cg_tailscaled=1", "cg_fwd=1", ...(this.t2s ? ["cg_t2s=1"] : [])];
          const via = this.blockVia();
          return ok([`root=${this.root ? 1 : 0}`, `ip=${this.tools ? 1 : 0}`, `nft=${this.tools ? 1 : 0}`, `t2sbin=${this.tools && !this.noT2s ? 1 : 0}`, `devtun=${this.devTun ? 1 : 0}`,
            ...(via ? [`blockvia=${via}`, `blocknft=${via === "dev" ? 1 : 0}`] : []),
            `dev=${this.t2s || via === "dev" ? 1 : 0}`, `t2s=${this.t2s ? 1 : 0}`, `rules=${this.rules}`, `method=${this.method}`, `rulesok=${set ? 1 : 0}`, `route=${this.route}`,
            `nfttable=${set ? 1 : 0}`, ...(this.method === "uid" ? [`netuser=1`] : [`cgroup=${set ? 1 : 0}`]), ...ts, `mode=${this.mode}`,
            ...(this.rpf !== undefined ? [`rpf=${this.rpf}`] : []), `direct=${this.directRules}`, `directlist=${this.directNames.length}`].join("\n"));
        }
        case "up": choose(); this.route = "full"; this.rules = 12; this.t2s = true; this.mode = "full"; if (this.rpf !== undefined) this.rpf = 0; return ok("tunnel=full");
        case "block": choose(); this.route = "block"; this.unreachableBlock = false; this.rules = 12; this.mode = "block"; if (this.rpf !== undefined) this.rpf = 0; return ok("tunnel=block");
        case "down": this.route = "none"; this.rules = 0; this.t2s = false; this.mode = ""; this.directRules = 0; if (this.rpf !== undefined) this.rpf = 2; return ok("tunnel=down");
        case "exempt": return ok();
        case "ip": return ok(`tunnel=${this.goesOut()}\nproxy=${this.answers() ? this.exitProxy : ""}\ndirect=${this.direct}`);
        case "egress": return ok(`tunnel=${this.goesOut()}`);
      }
    }
    if (command === EGRESS_TUNNEL_INSTALL_COMMAND) {
      this.calls.push("install");
      // iproute2 / nftables come from apt (only before the first block: block needs them); tun2socks is a pinned download
      if (this.tools && this.noT2s) return this.download("tun2socks", () => { this.noT2s = false; });
      this.tools = true; this.noT2s = false; return ok("installed");
    }
    if (command === EGRESS_TUNNEL_DOWN_IF_PRESENT_COMMAND) { this.calls.push("down-if-present"); this.route = "none"; this.rules = 0; this.t2s = false; this.mode = ""; return ok(); }
    this.calls.push("other");
    return { exitCode: 1, stdout: "", stderr: "" };
  }

  /** What an ordinary process goes out from, given the routes ("" = nothing). */
  goesOut(): string {
    if (this.route === "block") return "";
    if (this.route === "full") return this.t2s && this.answers() ? this.exitTunnel : "";
    return this.direct;
  }

  async writeFile(path: string, data: Uint8Array) {
    this.files.set(path, new TextDecoder().decode(data));
  }
}

describe("runtime", () => {
  const runtime = () => new TailnetEgress({ tunnelRetryMs: 0 });

  test("full mode, proxy up: the tunnel goes up and is verified end to end; a healthy one is left alone", async () => {
    const vm = new FakeVm();
    const t = runtime();
    const st = await t.ensure(vm, ref({ mode: "full", failurePolicy: "block" }));
    expect(st.proxyReachable).toBe(true);
    expect(st.tunnel).toMatchObject({ mode: "full", failurePolicy: "block", state: "active", exitIp: "93.1.2.3", directIp: "34.5.6.7" });
    expect(vm.files.get(EGRESS_TUNNEL_SCRIPT_FILE)).toBe(EGRESS_TUNNEL_SCRIPT);
    expect(vm.calls).toEqual(["tailnet-inspect", "inspect", "up", "inspect", "ip"]);
    vm.calls = [];
    const again = await t.ensure(vm, ref({ mode: "full", failurePolicy: "block" }), { force: true });
    expect(again.tunnel?.state).toBe("active");
    // healthy and verified recently: neither up nor a new address check
    expect(vm.calls).toEqual(["tailnet-inspect", "inspect"]);
  });

  test("egressDirect: refreshed on every check, active and blocked alike; an emptied list is cleared in the VM", async () => {
    const vm = new FakeVm();
    vm.resolves = { "sitoinchat.it": ["1.2.3.4", "5.6.7.8"] };
    const t = runtime();
    const r = ref({ mode: "full", failurePolicy: "block", direct: ["sitoinchat.it", "*.sitoinchat.it"] });
    const st = await t.ensure(vm, r);
    expect(st.tunnel).toMatchObject({ state: "active", direct: { domains: ["sitoinchat.it", "*.sitoinchat.it"], addresses: 2 } });
    expect(vm.calls).toEqual(["tailnet-inspect", "inspect", "up", "inspect", "direct sitoinchat.it,*.sitoinchat.it", "ip"]);
    expect(describeTunnel(st.tunnel!, "home")).toBe("all other traffic goes out via home (exit 93.1.2.3); except sitoinchat.it, *.sitoinchat.it: directly (2 addresses)");
    // a CDN moved: the next check resolves again
    vm.calls = [];
    vm.resolves = { "sitoinchat.it": ["9.9.9.9"] };
    const again = await t.ensure(vm, r, { force: true });
    expect(vm.calls).toEqual(["tailnet-inspect", "inspect", "direct sitoinchat.it,*.sitoinchat.it"]);
    expect(again.tunnel?.direct).toMatchObject({ addresses: 1 });
    // the proxy goes down: blocked, and the direct destinations are applied there too
    vm.calls = [];
    vm.proxyUp = false;
    const blocked = await t.ensure(vm, r, { force: true });
    expect(blocked.tunnel).toMatchObject({ state: "blocked", direct: { addresses: 1 } });
    expect(vm.calls).toEqual(["tailnet-inspect", "inspect", "block", "inspect", "direct sitoinchat.it,*.sitoinchat.it", "egress"]);
    expect(describeTunnel(blocked.tunnel!, "home")).toContain("nothing goes out until it does (failure policy block); except sitoinchat.it, *.sitoinchat.it: directly (1 address)");
    // a name that does not resolve is reported
    vm.resolves = {};
    expect((await t.ensure(vm, r, { force: true })).tunnel?.direct).toMatchObject({ addresses: 0, unresolved: ["sitoinchat.it", "sitoinchat.it"] });
    // the list removed in the settings: cleared in the VM, then no more direct commands
    vm.proxyUp = true;
    vm.calls = [];
    const cleared = await t.ensure(vm, ref({ mode: "full", failurePolicy: "block" }), { force: true });
    expect(vm.calls).toContain("direct");
    expect(vm.directNames).toEqual([]);
    expect(cleared.tunnel).not.toHaveProperty("direct");
    vm.calls = [];
    await t.ensure(vm, ref({ mode: "full", failurePolicy: "block" }), { force: true });
    expect(vm.calls.filter((c) => c.startsWith("direct"))).toEqual([]);
  });

  test("egressDirect with the direct policy: the tunnel is down, nothing to route", async () => {
    const vm = new FakeVm();
    vm.proxyUp = false;
    const st = await runtime().ensure(vm, ref({ mode: "full", failurePolicy: "direct", direct: ["sitoinchat.it"] }));
    expect(st.tunnel?.state).toBe("direct-fallback");
    expect(vm.calls.filter((c) => c.startsWith("direct"))).toEqual([]);
  });

  test("a machine on tunnel.sh v5 gets v6 at its next check, and its direct rules, without setting the tunnel up again", async () => {
    const vm = new FakeVm();
    vm.resolves = { "sitoinchat.it": ["1.2.3.4"] };
    vm.files.set(EGRESS_TUNNEL_SCRIPT_FILE, EGRESS_TUNNEL_SCRIPT.replace(EGRESS_TUNNEL_SCRIPT_VERSION, "polpo-tunnel v5"));
    Object.assign(vm, { route: "full", rules: 12, t2s: true, mode: "full", method: "cgroup" });
    const st = await runtime().ensure(vm, ref({ mode: "full", failurePolicy: "block", direct: ["sitoinchat.it"] }));
    expect(vm.files.get(EGRESS_TUNNEL_SCRIPT_FILE)).toBe(EGRESS_TUNNEL_SCRIPT);
    expect(vm.calls).toEqual(["tailnet-inspect", "inspect", "direct sitoinchat.it", "ip"]);
    expect(st.tunnel).toMatchObject({ state: "active", direct: { addresses: 1 } });
  });

  test("fail closed at start keeps the direct destinations reachable", async () => {
    const vm = new FakeVm();
    vm.resolves = { "sitoinchat.it": ["1.2.3.4"] };
    vm.proxyUp = false;
    const r = await runtime().failClosed(vm, ref({ mode: "full", failurePolicy: "block", direct: ["sitoinchat.it"] }));
    expect(r.state).toBe("blocked");
    expect(vm.calls).toEqual(["inspect", "block", "direct sitoinchat.it"]);
    expect(vm.directRules).toBe(1);
  });

  test("missing tools are installed first", async () => {
    const vm = new FakeVm();
    vm.tools = false;
    const st = await runtime().ensure(vm, ref({ mode: "full" }));
    expect(vm.calls).toContain("install");
    expect(st.tunnel?.state).toBe("active");
  });

  test("proxy down: block (default in full mode), pause, or direct", async () => {
    for (const [policy, state, action] of [["block", "blocked", "block"], ["pause", "paused", "block"], ["direct", "direct-fallback", undefined]] as const) {
      const vm = new FakeVm();
      vm.proxyUp = false;
      vm.route = "full"; vm.rules = 11; vm.t2s = true; vm.mode = "full";
      vm.files.set(EGRESS_TUNNEL_SCRIPT_FILE, EGRESS_TUNNEL_SCRIPT);
      const st = await runtime().ensure(vm, ref({ mode: "full", failurePolicy: policy }));
      expect(st.proxyReachable).toBe(false);
      expect(st.tunnel?.state).toBe(state);
      if (action) expect(vm.route).toBe("block");
      else expect(vm.route).toBe("none");
    }
  });

  test("traffic still going out from the provider's address: fail closed", async () => {
    const vm = new FakeVm();
    vm.exitTunnel = vm.direct;
    vm.exitProxy = "93.1.2.3";
    const st = await runtime().ensure(vm, ref({ mode: "full", failurePolicy: "block" }));
    expect(st.tunnel?.state).toBe("blocked");
    expect(st.tunnel?.error).toMatch(/provider's address 34\.5\.6\.7/);
    expect(vm.route).toBe("block");
  });

  test("no root: the tunnel is off and says why", async () => {
    const vm = new FakeVm();
    vm.root = false;
    const st = await runtime().ensure(vm, ref({ mode: "full" }));
    expect(st.tunnel).toMatchObject({ state: "off" });
    expect(st.tunnel?.error).toMatch(/root/);
  });

  test("browser-only egress with the default policy: no tunnel command, status as before", async () => {
    const vm = new FakeVm();
    const st = await runtime().ensure(vm, ref());
    expect(st.tunnel).toBeUndefined();
    expect(vm.calls).toEqual(["tailnet-inspect"]);
  });

  test("back to browser mode: a leftover tunnel is taken down", async () => {
    const vm = new FakeVm();
    vm.route = "full"; vm.rules = 11; vm.t2s = true; vm.mode = "full";
    vm.files.set(EGRESS_TUNNEL_SCRIPT_FILE, EGRESS_TUNNEL_SCRIPT);
    const st = await runtime().ensure(vm, ref());
    expect(vm.calls).toContain("down");
    expect(vm.route).toBe("none");
    expect(st.tunnel).toBeUndefined();
  });

  test("tunnelDown (egress removed) is idempotent", async () => {
    const vm = new FakeVm();
    const t = runtime();
    expect((await t.tunnelDown(vm, "nina")).ok).toBe(true);
    expect((await t.tunnelDown(vm, "nina")).ok).toBe(true);
    expect(vm.calls).toEqual(["down-if-present", "down-if-present"]);
  });

  test("the tailnet inspection reports the tunnel script and what up / block left", () => {
    expect(parseInspection("bin=1\ntunv=1\nfullmode=block\n")).toMatchObject({ tunv: true, fullmode: "block" });
    expect(parseInspection("bin=1\n").fullmode).toBeUndefined();
    expect(parseInspection("bin=1\ntsuser=0\n").tsuser).toBe(false);
  });

  test("proxy change to one that does not answer: the forwarder follows, the machine is blocked and checked", async () => {
    const vm = new FakeVm();
    const t = runtime();
    expect((await t.ensure(vm, ref({ mode: "full", failurePolicy: "block" }))).tunnel).toMatchObject({ state: "active", exitIp: "93.1.2.3" });
    // switched to "test-spento" (socks5://100.101.55.7:1099), which does not answer
    vm.dead.add("100.101.55.7:1099");
    vm.calls = [];
    const st = await t.ensure(vm, ref({ mode: "full", failurePolicy: "block", proxyPort: 1099 }));
    expect(vm.calls).toContain("forwarder 100.101.55.7:1099");
    expect(vm.target).toBe("100.101.55.7:1099");
    expect(vm.route).toBe("block");
    expect(vm.calls).toContain("egress");
    expect(st.tunnel).toMatchObject({ state: "blocked" });
    expect(st.tunnel?.exitIp).toBeUndefined();
    expect(vm.goesOut()).toBe("");
    // policy → direct: the tunnel's routes go, traffic leaves from the provider's address (verified)
    const direct = await t.ensure(vm, ref({ mode: "full", failurePolicy: "direct", proxyPort: 1099 }));
    expect(vm.route).toBe("none");
    expect(vm.rules).toBe(0);
    expect(direct.tunnel).toMatchObject({ state: "direct-fallback", exitIp: "34.5.6.7" });
    // policy → pause: blocked again
    expect((await t.ensure(vm, ref({ mode: "full", failurePolicy: "pause", proxyPort: 1099 }))).tunnel?.state).toBe("paused");
    expect(vm.route).toBe("block");
    // back to the proxy that answers: the forwarder follows, the tunnel is up and verified again (not the old exit cached)
    vm.exitTunnel = vm.exitProxy = "93.9.9.9";
    const back = await t.ensure(vm, ref({ mode: "full", failurePolicy: "block" }));
    expect(vm.target).toBe("100.101.55.7:1080");
    expect(vm.route).toBe("full");
    expect(back.tunnel).toMatchObject({ state: "active", exitIp: "93.9.9.9" });
  });

  test("a change between two proxies that answer: the exit address is verified again", async () => {
    const vm = new FakeVm();
    const t = runtime();
    await t.ensure(vm, ref({ mode: "full" }));
    vm.exitTunnel = vm.exitProxy = "81.2.2.2";
    vm.calls = [];
    const st = await t.ensure(vm, ref({ mode: "full", proxyPort: 1099 }));
    expect(vm.calls).toContain("forwarder 100.101.55.7:1099");
    expect(vm.calls).toContain("ip");
    expect(st.tunnel).toMatchObject({ state: "active", exitIp: "81.2.2.2" });
  });

  test("the status (nothing changed) says what the machine does, not what the policy wants", async () => {
    const vm = new FakeVm();
    const t = runtime();
    await t.ensure(vm, ref({ mode: "full", failurePolicy: "block" }));
    // the proxy was changed in the settings, not applied yet: traffic still leaves via the old one
    const st = await t.inspect(vm, ref({ mode: "full", failurePolicy: "block", proxyPort: 1099 }));
    expect(st.tunnel?.state).toBe("active");
    expect(st.tunnel?.error).toMatch(/previous proxy 100\.101\.55\.7:1080/);
    // the forwarder's proxy is down and the policy says direct: still blocked on the machine
    vm.proxyUp = false;
    const down = await t.inspect(vm, ref({ mode: "full", failurePolicy: "direct" }));
    expect(down.tunnel?.state).toBe("blocked");
    expect(down.tunnel?.error).toMatch(/direct-fallback \(failure policy direct\) is applied on the next check/);
  });

  test("before the first setup: a full + direct computer says it goes out directly; full + block says it is not blocked", async () => {
    const vm = new FakeVm();
    const t = runtime();
    expect((await t.inspect(vm, ref({ mode: "full", failurePolicy: "direct" }))).tunnel).toMatchObject({ state: "direct-fallback", error: expect.stringMatching(/goes out directly/) });
    expect((await t.inspect(vm, ref({ mode: "full", failurePolicy: "block" }))).tunnel).toMatchObject({ state: "off", error: expect.stringMatching(/not blocked/) });
  });

  test("E2B (no net_cls): the uid exemption; a tailscaled running as another user starts again as the network user", async () => {
    const vm = new FakeVm();
    vm.kernel = "uid";
    const t = runtime();
    const st = await t.ensure(vm, ref({ mode: "full", failurePolicy: "block" }));
    // up chose the uid exemption; tailscaled (started before, as the VM's user) was restarted as polpo-net
    expect(vm.method).toBe("uid");
    expect(vm.calls).toEqual(expect.arrayContaining(["up", "tailnet-restart", "tailnet-daemon", "forwarder 100.101.55.7:1080", "ip"]));
    expect(vm.calls.indexOf("tailnet-restart")).toBeGreaterThan(vm.calls.indexOf("up"));
    expect(vm.tsUser).toBe(true);
    expect(st.tunnel).toMatchObject({ state: "active", exitIp: "93.1.2.3", exemption: "uid" });
    // a later check: tailscaled found running as another user (it was restarted by hand) → restarted before anything else
    vm.tsUser = false;
    vm.calls = [];
    await t.ensure(vm, ref({ mode: "full", failurePolicy: "block" }), { force: true });
    expect(vm.calls.slice(0, 3)).toEqual(["tailnet-inspect", "tailnet-restart", "tailnet-inspect"]);
    expect(vm.tsUser).toBe(true);
  });

  test("Daytona v2 (net_cls works): the cgroup exemption, no tailnet restart", async () => {
    const vm = new FakeVm();
    const st = await runtime().ensure(vm, ref({ mode: "full" }));
    expect(vm.method).toBe("cgroup");
    expect(vm.calls).not.toContain("tailnet-restart");
    expect(st.tunnel).toMatchObject({ state: "active", exemption: "cgroup" });
  });

  test("Daytona v2 recreated (recover / reset), block policy: blocked before tailscaled joins, it joins through the exemption, then active", async () => {
    // the 2026-12-06 incident: a machine recreated from its image, fail closed before the tailnet was up
    const vm = new FakeVm();
    vm.daemon = false; vm.forwarder = false; vm.joined = false;
    const vaultStore = { get: async () => ({ credentials: { authKey: "tskey-auth-x" } }) } as any;
    const t = new TailnetEgress({ tunnelRetryMs: 0, vaultStore });
    const r = ref({ mode: "full", failurePolicy: "block" });
    expect(await t.failClosed(vm, r)).toEqual({ state: "blocked" });
    expect(vm.method).toBe("cgroup");
    // the block keeps a route for the direct cgroup (through the device, everything else rejected)
    expect(vm.blockVia()).toBe("dev");
    expect(vm.goesOut()).toBe("");
    const st = await t.ensure(vm, r);
    expect(vm.calls).toContain("tailscale-up");
    expect(vm.joined).toBe(true);
    // never unblocked to join
    expect(vm.calls).not.toContain("down");
    expect(vm.calls.indexOf("tailscale-up")).toBeLessThan(vm.calls.indexOf("up"));
    expect(st.proxyReachable).toBe(true);
    expect(st.tunnel).toMatchObject({ state: "active", exemption: "cgroup" });
  });

  test("a cgroup machine left blocked by tunnel.sh v4 (`unreachable default`: tailscaled locked out) is blocked again through the device, and joins", async () => {
    const vm = new FakeVm();
    vm.files.set(EGRESS_TUNNEL_SCRIPT_FILE, "#!/bin/sh\n# polpo-tunnel v4\n");
    vm.route = "block"; vm.rules = 12; vm.mode = "block"; vm.method = "cgroup"; vm.unreachableBlock = true;
    vm.forwarder = false; vm.joined = false;
    expect(vm.controlReachable()).toBe(false);
    const vaultStore = { get: async () => ({ credentials: { authKey: "tskey-auth-x" } }) } as any;
    const t = new TailnetEgress({ tunnelRetryMs: 0, vaultStore });
    const r = ref({ mode: "full", failurePolicy: "block" });
    // the start's fail-closed does not keep the old block as is
    expect(await t.failClosed(vm, r)).toEqual({ state: "blocked" });
    expect(vm.blockVia()).toBe("dev");
    const st = await t.ensure(vm, r);
    expect(vm.joined).toBe(true);
    expect(vm.calls).not.toContain("down");
    expect(st.tunnel?.state).toBe("active");
  });

  test("the proxy down on a recreated machine: tailscaled still joins, the machine stays blocked (pause policy too)", async () => {
    for (const policy of ["block", "pause"] as const) {
      const vm = new FakeVm();
      vm.daemon = false; vm.forwarder = false; vm.joined = false; vm.proxyUp = false;
      const vaultStore = { get: async () => ({ credentials: { authKey: "tskey-auth-x" } }) } as any;
      const t = new TailnetEgress({ tunnelRetryMs: 0, vaultStore });
      const r = ref({ mode: "full", failurePolicy: policy });
      await t.failClosed(vm, r);
      const st = await t.ensure(vm, r);
      expect(vm.joined).toBe(true);
      expect(vm.calls).not.toContain("down");
      expect(vm.goesOut()).toBe("");
      expect(st.tunnel?.state).toBe(policy === "pause" ? "paused" : "blocked");
    }
  });

  test("a cgroup machine without /dev/net/tun keeps the unreachable block (no device to route through)", () => {
    const base = "root=1\nip=1\nnft=1\nrules=11\nmethod=cgroup\nrulesok=1\nroute=block\nnfttable=1\ncgroup=1\ncg_tailscaled=1\nmode=block\n";
    expect(tunnelHealthy(parseTunnelInspection(`${base}devtun=1\nblockvia=unreachable\n`), "block")).toBe(false);
    expect(tunnelHealthy(parseTunnelInspection(`${base}devtun=0\nblockvia=unreachable\n`), "block")).toBe(true);
    expect(tunnelHealthy(parseTunnelInspection(`${base}devtun=1\nblockvia=dev\nblocknft=1\ndev=1\n`), "block")).toBe(true);
    // the uid exemption: unreachable is right (rule 107 is part of the route lookup)
    expect(tunnelHealthy(parseTunnelInspection(base.replace("method=cgroup", "method=uid").replace("cgroup=1", "netuser=1") + "devtun=1\nblockvia=unreachable\n"), "block")).toBe(true);
  });

  test("fail closed at start: full + block is blocked before use (once), without tun2socks; direct and browser mode are left alone", async () => {
    const vm = new FakeVm();
    vm.noT2s = true;
    vm.forwarder = false; vm.daemon = false; // nothing of the tailnet yet
    expect(vm.goesOut()).toBe("34.5.6.7");
    const t = runtime();
    expect(await t.failClosed(vm, ref({ mode: "full", failurePolicy: "block" }))).toEqual({ state: "blocked" });
    expect(vm.files.get(EGRESS_TUNNEL_SCRIPT_FILE)).toBe(EGRESS_TUNNEL_SCRIPT);
    expect(vm.calls).toEqual(["inspect", "block"]);
    expect(vm.goesOut()).toBe("");
    vm.calls = [];
    expect(await t.failClosed(vm, ref({ mode: "full", failurePolicy: "block" }))).toEqual({ state: "skipped" });
    expect(vm.calls).toEqual([]);
    // started again (e.g. a snapshot wake): looked at again; a tunnel already there is kept
    t.invalidate("nina", { restored: true });
    vm.route = "full";
    expect(await t.failClosed(vm, ref({ mode: "full", failurePolicy: "pause" }))).toEqual({ state: "tunnel" });
    expect(vm.calls).toEqual(["inspect"]);
    const other = new FakeVm();
    expect(await t.failClosed(other, ref({ computerId: "ugo", mode: "full", failurePolicy: "direct" }))).toEqual({ state: "direct" });
    expect(await t.failClosed(other, ref({ computerId: "ugo" }))).toEqual({ state: "skipped" });
    expect(other.calls).toEqual([]);
  });

  test("fail closed without root: not blocked, and it says so", async () => {
    const vm = new FakeVm();
    vm.root = false;
    const r = await runtime().failClosed(vm, ref({ mode: "full", failurePolicy: "block" }));
    expect(r.state).toBe("off");
    expect(r.error).toMatch(/NOT blocked/);
  });

  test("the tailnet commands run tailscaled as the network user and the CLI as root when TAILNET_DIR/netuser exists", () => {
    expect(TAILNET_DAEMON_COMMAND).toContain('NU=$(cat "$D/netuser" 2>/dev/null)');
    expect(TAILNET_DAEMON_COMMAND).toContain("$ASNU env HOME=\"$D/net\"");
    expect(TAILNET_DAEMON_COMMAND).toContain("echo $$ > \"$1\"; exec \"$2\" --tun=userspace-networking");
    expect(tailnetUpCommand("h", [])).toContain("$TSC --socket=\"$SOCK\" up --reset");
    expect(TAILNET_RESTART_COMMAND).toContain("K=$KILLTS");
    expect(TAILNET_RESTART_COMMAND).not.toMatch(/pkill|killall/);
    for (const c of [TAILNET_DAEMON_COMMAND, TAILNET_RESTART_COMMAND, TAILNET_INSPECT_COMMAND]) expect(spawnSync("sh", ["-n"], { input: c }).status).toBe(0);
  });

  test("tailscaled assumes the network is up (E2B: eth0 only link-local, else it pauses and never logs in), as any user", () => {
    expect(TAILNET_ASSUME_NETWORK_UP_ENV).toBe("TS_ASSUME_NETWORK_UP_FOR_TEST=1");
    // both branches: as the network user, and as the VM's own user
    expect(TAILNET_DAEMON_COMMAND).toContain(`$ASNU env HOME="$D/net" STATE_DIRECTORY="$D/net" ${TAILNET_ASSUME_NETWORK_UP_ENV} sh -c`);
    expect(TAILNET_DAEMON_COMMAND).toContain(`$S nohup env ${TAILNET_ASSUME_NETWORK_UP_ENV} sh -c 'echo $$ > "$1"; [ -z "$4" ] || echo $$ > "$4" 2>/dev/null; exec "$2" --tun=userspace-networking`);
  });

  test("tailscaled really starts with the knob (stub tailscaled, no network user)", () => {
    const d = mkdtempSync(join(tmpdir(), "polpo-tsd-")); dirs.push(d);
    const bin = join(d, "bin"); mkdirSync(bin);
    const state = join(d, "state");
    // the stub records its environment (the command's wait for the socket waits for that file instead)
    writeFileSync(join(bin, "tailscaled"), `#!/bin/sh\nenv > '${d}/env'\nsleep 5\n`);
    writeFileSync(join(bin, "tailscale"), "#!/bin/sh\nexit 0\n");
    for (const f of ["tailscaled", "tailscale"]) chmodSync(join(bin, f), 0o755);
    const cmd = TAILNET_DAEMON_COMMAND.replace(/\/tmp\/polpo-tailnet/g, state).replace(/\[ -S "\$SOCK" \] && exit 0/, `[ -s '${d}/env' ] && exit 0`);
    const r = spawnSync("sh", ["-c", cmd], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8", timeout: 15_000 });
    expect(r.status).toBe(0);
    expect(readFileSync(join(d, "env"), "utf8")).toContain("TS_ASSUME_NETWORK_UP_FOR_TEST=1");
    const pid = Number(readFileSync(join(state, "tailscaled.pid"), "utf8"));
    if (pid > 0) try { process.kill(pid); } catch { /* gone */ }
  });

  test("a VM left with rp_filter on (an older tunnel.sh set loose mode) is blocked again: off", async () => {
    const vm = new FakeVm();
    vm.kernel = "uid";
    vm.proxyUp = false;
    vm.files.set(EGRESS_TUNNEL_SCRIPT_FILE, EGRESS_TUNNEL_SCRIPT);
    vm.route = "block"; vm.rules = 12; vm.mode = "block"; vm.method = "uid"; vm.tsUser = true; vm.rpf = 2;
    const st = await runtime().ensure(vm, ref({ mode: "full", failurePolicy: "block" }));
    expect(vm.calls).toContain("block");
    expect(vm.rpf).toBe(0);
    expect(st.tunnel?.state).toBe("blocked");
    // off already: left alone
    vm.calls = [];
    await runtime().ensure(vm, ref({ mode: "full", failurePolicy: "block" }));
    expect(vm.calls).not.toContain("block");
  });

  test("a status read does not stand in for a check: ensure() still applies the policy right after inspect()", async () => {
    const vm = new FakeVm();
    const t = runtime();
    const r = ref({ mode: "full", failurePolicy: "block" });
    vm.files.set(EGRESS_TUNNEL_SCRIPT_FILE, EGRESS_TUNNEL_SCRIPT);
    vm.route = "block"; vm.rules = 12; vm.mode = "block";
    vm.proxyUp = false;
    expect((await t.inspect(vm, r)).tunnel?.state).toBe("blocked");
    // the proxy answers again: the next check (within the status TTL) brings the tunnel up
    vm.proxyUp = true;
    vm.calls = [];
    const st = await t.ensure(vm, r);
    expect(vm.calls).toContain("up");
    expect(st.tunnel?.state).toBe("active");
  });

  test("a status read shared with other processes does not stand in for a check either (status page polled faster than the shared TTL)", async () => {
    const d = mkdtempSync(join(tmpdir(), "polpo-share-")); dirs.push(d);
    const stateFile = join(d, "tailnet-egress.json");
    const vm = new FakeVm();
    vm.files.set(EGRESS_TUNNEL_SCRIPT_FILE, EGRESS_TUNNEL_SCRIPT);
    vm.route = "block"; vm.rules = 12; vm.mode = "block";
    const r = ref({ mode: "full", failurePolicy: "block" });
    // the server's status endpoint (another runtime: the same file) sees the proxy answer while the machine is still blocked
    const status = new TailnetEgress({ tunnelRetryMs: 0, stateFile });
    expect((await status.inspect(vm, r)).tunnel?.state).toBe("blocked");
    vm.calls = [];
    const st = await new TailnetEgress({ tunnelRetryMs: 0, stateFile }).ensure(vm, r);
    expect(vm.calls).toContain("up");
    expect(st.tunnel?.state).toBe("active");
    // an active check is shared, and trusted by the next process
    vm.calls = [];
    expect((await new TailnetEgress({ tunnelRetryMs: 0, stateFile }).ensure(vm, r)).tunnel?.state).toBe("active");
    expect(vm.calls).toEqual([]);
  });

  test("cold start on E2B (fresh sandbox, no binaries, full + block): blocked first, the binaries downloaded through the exemption, then active", async () => {
    const vm = new FakeVm();
    vm.kernel = "uid";
    vm.bin = false; vm.daemon = false; vm.forwarder = false; vm.noT2s = true;
    const t = runtime();
    const r = ref({ mode: "full", failurePolicy: "block" });
    expect(await t.failClosed(vm, r)).toEqual({ state: "blocked" });
    expect(vm.goesOut()).toBe("");
    const st = await t.ensure(vm, r);
    // tailscale and tun2socks went out as polpo-net while the machine was blocked (never unblocked to download)
    expect(vm.downloads).toEqual(["tailscale exemption", "tun2socks exemption"]);
    expect(vm.calls.indexOf("tailnet-install")).toBeLessThan(vm.calls.indexOf("tailnet-daemon"));
    expect(vm.calls.indexOf("install")).toBeLessThan(vm.calls.indexOf("up"));
    expect(vm.calls).not.toContain("down");
    expect(vm.tsUser).toBe(true);
    expect(st.proxyReachable).toBe(true);
    expect(st.tunnel).toMatchObject({ state: "active", exitIp: "93.1.2.3", exemption: "uid" });
    expect(t.installError("nina")).toBeUndefined();
  });

  test("a VM left with an older tunnel.sh (no fetch): the current one is uploaded before Tailscale is downloaded", async () => {
    const vm = new FakeVm();
    vm.kernel = "uid";
    vm.files.set(EGRESS_TUNNEL_SCRIPT_FILE, "#!/bin/sh\n# polpo-tunnel v3\n");
    vm.route = "block"; vm.rules = 12; vm.mode = "block"; vm.method = "uid"; vm.rpf = 0;
    vm.bin = false; vm.daemon = false; vm.forwarder = false;
    const st = await runtime().ensure(vm, ref({ mode: "full", failurePolicy: "block" }));
    expect(vm.downloads[0]).toBe("tailscale exemption");
    expect(st.tunnel?.state).toBe("active");
  });

  test("a binary download that fails is reported (status and tunnel), the machine stays blocked, and the next check retries", async () => {
    const vm = new FakeVm();
    vm.kernel = "uid";
    vm.bin = false; vm.daemon = false; vm.forwarder = false; vm.noT2s = true;
    vm.downloadFails.add("tailscale");
    const t = runtime();
    const r = ref({ mode: "full", failurePolicy: "block" });
    await t.failClosed(vm, r);
    const st = await t.ensure(vm, r);
    expect(st.proxyReachable).toBe(false);
    expect(st.error).toMatch(/Tailscale is not installed in the VM and its download failed \(through the tailnet's exemption: the machine stays blocked\)/);
    expect(st.error).toMatch(/as the network user polpo-net, curl exit 7/);
    expect(st.tunnel?.state).toBe("blocked");
    expect(st.tunnel?.error).toMatch(/download failed/);
    expect(vm.route).toBe("block");
    expect(vm.goesOut()).toBe("");
    // the status read (nothing changed) says the same, not just "blocked"
    const seen = await t.inspect(vm, r);
    expect(seen.error).toMatch(/download failed/);
    expect(seen.tunnel).toMatchObject({ state: "blocked", error: expect.stringMatching(/Tailscale is not installed in the VM and its download failed/) });
    // the network is back: the next check installs it and the tunnel comes up
    vm.downloadFails.clear();
    const back = await t.ensure(vm, r, { force: true });
    expect(back.tunnel?.state).toBe("active");
    expect(t.installError("nina")).toBeUndefined();
  });

  test("before any download: the status says Tailscale is missing and comes through the exemption", async () => {
    const vm = new FakeVm();
    vm.kernel = "uid";
    vm.files.set(EGRESS_TUNNEL_SCRIPT_FILE, EGRESS_TUNNEL_SCRIPT);
    vm.route = "block"; vm.rules = 12; vm.mode = "block"; vm.method = "uid";
    vm.bin = false; vm.daemon = false; vm.forwarder = false;
    const st = await runtime().inspect(vm, ref({ mode: "full", failurePolicy: "block" }));
    expect(st.error).toMatch(/Tailscale is not installed in the VM yet: it is downloaded on the next check \(through the tailnet's exemption/);
    expect(st.tunnel).toMatchObject({ state: "blocked", error: expect.stringMatching(/not installed/) });
  });

  test("Daytona v2 from the vm-4 image (tailscale, no tun2socks), blocked: tun2socks from the direct cgroup; a failed download keeps it blocked", async () => {
    const vm = new FakeVm();
    vm.noT2s = true;
    vm.downloadFails.add("tun2socks");
    const t = runtime();
    const r = ref({ mode: "full", failurePolicy: "block" });
    expect(await t.failClosed(vm, r)).toEqual({ state: "blocked" });
    const st = await t.ensure(vm, r);
    expect(vm.downloads).toEqual(["tun2socks exemption"]);
    expect(st.proxyReachable).toBe(true);
    expect(st.tunnel?.state).toBe("blocked");
    expect(st.tunnel?.error).toMatch(/The full tunnel could not be installed \(tun2socks missing\).*from the direct cgroup.*tun2socks 2\.6\.0 could not be downloaded/s);
    expect(vm.route).toBe("block");
    vm.downloadFails.clear();
    const back = await t.ensure(vm, r, { force: true });
    expect(back.tunnel).toMatchObject({ state: "active", exemption: "cgroup" });
  });
});

/**
 * tunnel.sh against a simulated VM: stub ip / nft / id / useradd / chgrp / chown / mount on PATH,
 * TAILNET_DIR and the net_cls mount point in a temp dir. The nft stub counts the classid probe as
 * NFT_PROBE_PACKETS (0: E2B, where the classid never reaches a socket; 1: Daytona v2).
 */
describe("tunnel.sh on a simulated VM", () => {
  function vmDir() {
    const d = mkdtempSync(join(tmpdir(), "polpo-tunvm-")); dirs.push(d);
    const bin = join(d, "bin"); mkdirSync(bin);
    const log = join(d, "calls.log");
    const rules = join(d, "rules"); writeFileSync(rules, "");
    const stub = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
    stub("ip", [
      `echo "ip $*" >> '${log}'`,
      `case "$*" in`,
      `  "-4 route show table main default") echo "default via 10.0.0.1 dev eth0";;`,
      `  "-4 -o addr show dev eth0") echo "2: eth0    inet 10.0.0.5/24 brd 10.0.0.255 scope global eth0";;`,
      `  "-4 route show table main dev eth0 scope link") echo "10.0.0.0/24 proto kernel scope link src 10.0.0.5";;`,
      `  "-4 rule show") cat '${rules}';;`,
      `  "-4 rule add pref "*) p=$5; shift 5; echo "$p: $*" >> '${rules}';;`,
      `  "-4 rule del pref "*" to "*) grep -v "^$5: to $7 " '${rules}' > '${rules}.n'; mv '${rules}.n' '${rules}';;`,
      `  "-4 route show table 77") cat '${d}/table77' 2>/dev/null;;`,
      `  "route replace unreachable default table 77") echo "unreachable default" > '${d}/table77';;`,
      `  "route replace default dev polpo0 "*) echo "default dev polpo0" > '${d}/table77';;`,
      `  "link show polpo0") [ -f '${d}/dev' ] || exit 1; echo "9: polpo0: <POINTOPOINT,MULTICAST,NOARP,UP> mtu 1500";;`,
      `  "tuntap add dev polpo0 mode tun") touch '${d}/dev';;`,
      `  "link del polpo0") rm -f '${d}/dev';;`,
      `esac`,
      `exit 0`,
    ].join("\n"));
    stub("nft", [
      `if [ "$1" = "-f" ]; then echo "--- nft -f" >> '${log}'; IN=$(cat); echo "$IN" >> '${log}'; case "$IN" in *"table inet polpo_block"*) touch '${d}/nft_block';; esac; exit 0; fi`,
      `echo "nft $*" >> '${log}'`,
      `case "$*" in`,
      `  "list chain inet polpo_probe out") echo "meta cgroup 7798785 udp dport 9 counter packets \${NFT_PROBE_PACKETS:-0} bytes 33";;`,
      `  "list table inet polpo_egress") [ -f '${d}/nft_egress' ] || exit 1;;`,
      `  "list table inet polpo_block") [ -f '${d}/nft_block' ] || exit 1;;`,
      `  "delete table inet polpo_block") rm -f '${d}/nft_block';;`,
      `esac`,
      `exit 0`,
    ].join("\n"));
    stub("id", [
      `if [ "$1" = "-u" ] && [ -z "$2" ]; then echo 0; exit 0; fi`,
      `if [ "$2" = polpo-net ]; then [ -f '${d}/user' ] && { echo 990; exit 0; }; exit 1; fi`,
      `exec /usr/bin/id "$@"`,
    ].join("\n"));
    stub("useradd", `echo "useradd $*" >> '${log}'; touch '${d}/user'`);
    // what names resolve to in the VM: "name address" lines in hosts
    const hosts = join(d, "hosts"); writeFileSync(hosts, "");
    stub("getent", `[ "$1" = ahostsv4 ] || exit 2; grep "^$2 " '${hosts}' | while read -r n a; do echo "$a STREAM $n"; echo "$a DGRAM"; done | grep . || exit 2`);
    for (const t of ["chgrp", "chown", "mount", "sysctl", "tun2socks"]) stub(t, `echo "${t} $*" >> '${log}'; exit 0`);
    const state = join(d, "state"); mkdirSync(state);
    const cg = join(d, "net_cls");
    const script = join(d, "tunnel.sh");
    // /proc/sys/net/ipv4/conf: E2B's values before the tunnel (all / default loose, the uplink strict)
    const rpf = join(d, "conf");
    for (const [i, v] of [["all", "2"], ["default", "2"], ["eth0", "1"], ["lo", "0"]]) { mkdirSync(join(rpf, i), { recursive: true }); writeFileSync(join(rpf, i, "rp_filter"), `${v}\n`); }
    writeFileSync(script, EGRESS_TUNNEL_SCRIPT.replace("D=/tmp/polpo-tailnet", `D=${state}`).replace("CG=/sys/fs/cgroup/net_cls", `CG=${cg}`).replace("RPF=/proc/sys/net/ipv4/conf", `RPF=${rpf}`));
    const run = (action: string, packets: number) => spawnSync("sh", [script, action], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NFT_PROBE_PACKETS: String(packets) }, encoding: "utf8" });
    const rp = (i: string) => readFileSync(join(rpf, i, "rp_filter"), "utf8").trim();
    const runArgs = (args: string[]) => spawnSync("sh", [script, ...args], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NFT_PROBE_PACKETS: "0" }, encoding: "utf8" });
    return { d, log, rules, state, run, rp, runArgs, hosts };
  }

  test("rp_filter off while blocked (the exempt traffic's replies would fail the reverse path through table 77), restored by down", () => {
    const vm = vmDir();
    expect(vm.run("block", 0).status).toBe(0);
    expect([vm.rp("all"), vm.rp("default"), vm.rp("eth0")]).toEqual(["0", "0", "0"]);
    expect(readFileSync(join(vm.state, "rpf.saved"), "utf8")).toBe("all 2\ndefault 2\neth0 1\n");
    expect(parseTunnelInspection(vm.run("inspect", 0).stdout).rpFilter).toBe(0);
    // a second block (or up) keeps the values from before the tunnel, not its own zeros
    expect(vm.run("block", 0).status).toBe(0);
    expect(readFileSync(join(vm.state, "rpf.saved"), "utf8")).toBe("all 2\ndefault 2\neth0 1\n");
    // something turned it back on: inspect says so, and the tunnel is not healthy (repaired by the next block)
    writeFileSync(join(vm.d, "conf", "all", "rp_filter"), "2\n");
    const on = parseTunnelInspection(vm.run("inspect", 0).stdout);
    expect(on.rpFilter).toBe(2);
    const blocked = "root=1\nip=1\nnft=1\nrules=12\nmethod=uid\nrulesok=1\nroute=block\nnfttable=1\nnetuser=1\ncg_tailscaled=1\nmode=block\n";
    expect(tunnelHealthy(parseTunnelInspection(`${blocked}rpf=0\n`), "block")).toBe(true);
    expect(tunnelHealthy(parseTunnelInspection(blocked), "block")).toBe(true); // an inspect that does not report it
    expect(tunnelHealthy(parseTunnelInspection(`${blocked}rpf=2\n`), "block")).toBe(false);
    expect(vm.run("down", 0).status).toBe(0);
    expect([vm.rp("all"), vm.rp("default"), vm.rp("eth0"), vm.rp("lo")]).toEqual(["2", "2", "1", "0"]);
    expect(() => readFileSync(join(vm.state, "rpf.saved"))).toThrow();
    // down again: nothing saved, nothing changed
    expect(vm.run("down", 0).status).toBe(0);
    expect(vm.rp("eth0")).toBe("1");
  });

  test("egressDirect: resolved in the VM, one rule 108 per address (blocked too), kept in step, last addresses kept when a name does not resolve, removed by down", () => {
    const vm = vmDir();
    const direct = (rules: string) => rules.split("\n").filter((l) => l.startsWith("108:")).sort();
    writeFileSync(vm.hosts, "sitoinchat.it 1.2.3.4\nsitoinchat.it 5.6.7.8\napi.example.com 9.9.9.9\n");
    // before the tunnel: the list is kept, no rule (nothing to bypass)
    let r = vm.runArgs(["direct", "sitoinchat.it"]);
    expect(r.stdout).toContain("direct=0");
    expect(direct(readFileSync(vm.rules, "utf8"))).toEqual([]);
    // block applies the list already there
    expect(vm.run("block", 0).status).toBe(0);
    expect(direct(readFileSync(vm.rules, "utf8"))).toEqual(["108: to 1.2.3.4 lookup main", "108: to 5.6.7.8 lookup main"]);
    // a new list: *.domain resolves the domain itself; a name that does not resolve is reported; garbage is dropped
    r = vm.runArgs(["direct", "*.example.com", "api.example.com", "nope.example.org", "bad;x"]);
    expect(r.status).toBe(0);
    expect(parseDirectSync(r.stdout)).toEqual({ addresses: 1, unresolved: ["example.com", "nope.example.org"] });
    expect(direct(readFileSync(vm.rules, "utf8"))).toEqual(["108: to 9.9.9.9 lookup main"]);
    expect(readFileSync(join(vm.state, "direct.list"), "utf8")).toBe("*.example.com\napi.example.com\nnope.example.org\n");
    // the CDN moves: the refresh adds the new address and removes the old one
    writeFileSync(vm.hosts, "api.example.com 9.9.9.10\n");
    vm.runArgs(["direct", "api.example.com"]);
    expect(direct(readFileSync(vm.rules, "utf8"))).toEqual(["108: to 9.9.9.10 lookup main"]);
    // DNS fails for a while: its last addresses stay
    writeFileSync(vm.hosts, "");
    r = vm.runArgs(["direct", "api.example.com"]);
    expect(parseDirectSync(r.stdout)).toEqual({ addresses: 1, unresolved: ["api.example.com"] });
    expect(direct(readFileSync(vm.rules, "utf8"))).toEqual(["108: to 9.9.9.10 lookup main"]);
    expect(parseTunnelInspection(vm.run("inspect", 0).stdout)).toMatchObject({ directRules: 1, directList: 1 });
    // down removes them (the list stays for the next up / block)
    vm.run("down", 0);
    expect(direct(readFileSync(vm.rules, "utf8"))).toEqual([]);
    // an emptied list clears them
    writeFileSync(vm.hosts, "api.example.com 9.9.9.10\n");
    vm.run("block", 0);
    expect(direct(readFileSync(vm.rules, "utf8"))).toEqual(["108: to 9.9.9.10 lookup main"]);
    vm.runArgs(["direct"]);
    expect(direct(readFileSync(vm.rules, "utf8"))).toEqual([]);
  });

  test("E2B: the classid probe is not counted → the uid exemption (network user, meta skuid, rule 107), blocked", () => {
    const vm = vmDir();
    const r = vm.run("block", 0);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("tunnel=block");
    expect(r.stdout).toContain("method=uid");
    expect(readFileSync(join(vm.state, "exempt.method"), "utf8")).toBe("uid");
    expect(readFileSync(join(vm.state, "netuser"), "utf8")).toBe("polpo-net");
    const calls = readFileSync(vm.log, "utf8");
    expect(calls).toContain("useradd -r -M");
    expect(calls).toContain("meta skuid 990 meta mark set 0x77");
    expect(calls).not.toContain("meta cgroup 0x00770001 meta mark set");
    expect(calls).toContain("route replace unreachable default table 77");
    // block needs neither tun2socks nor the device
    expect(calls).not.toContain("tuntap");
    const rules = readFileSync(vm.rules, "utf8");
    expect(rules).toContain("107: uidrange 990-990 lookup main");
    expect(rules).toContain("100: fwmark 0x77 lookup main");
    expect(rules).toContain("120: lookup 77");
    // inspect: uid exemption in place, blocking
    const ins = parseTunnelInspection(vm.run("inspect", 0).stdout);
    expect(ins).toMatchObject({ method: "uid", netUser: true, route: "block", rulesOk: true });
  });

  test("Daytona v2: the classid probe is counted → the cgroup exemption (meta cgroup, no network user)", () => {
    const vm = vmDir();
    const r = vm.run("block", 1);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("method=cgroup");
    const calls = readFileSync(vm.log, "utf8");
    expect(calls).toContain("meta cgroup 0x00770001 udp dport 9 counter");
    expect(calls).toContain("meta cgroup 0x00770001 meta mark set 0x77");
    expect(calls).not.toContain("useradd");
    expect(readFileSync(vm.rules, "utf8")).not.toContain("107:");
    // chosen once: a later run keeps it whatever the probe would say
    expect(vm.run("block", 0).stdout).toContain("method=cgroup");
  });

  test("Daytona v2 block keeps a route for the direct cgroup: through the device, polpo_block rejecting the rest; up lifts the reject, down removes it", () => {
    const vm = vmDir();
    // /dev/net/tun is a char device on the VM: the stubbed script checks a path that exists here
    const script = join(vm.d, "tunnel.sh");
    writeFileSync(script, readFileSync(script, "utf8").replaceAll("/dev/net/tun", "/dev/null"));
    writeFileSync(join(vm.d, "bin", "tun2socks"), "#!/bin/sh\nexec sleep 5\n");
    const r = vm.run("block", 1);
    expect(r.status).toBe(0);
    const calls = readFileSync(vm.log, "utf8");
    // never `unreachable default`: the cgroup's connects would fail at their route lookup, before nft marks a packet
    expect(calls).not.toContain("route replace unreachable default table 77");
    expect(calls).toContain("ip tuntap add dev polpo0 mode tun");
    expect(calls).toContain("ip route replace default dev polpo0 src 10.0.0.5 table 77");
    expect(calls).toContain('oifname "polpo0" meta mark != 0x77 meta l4proto tcp reject with tcp reset');
    // the reject is in place before the route through the device
    expect(calls.indexOf("table inet polpo_block")).toBeLessThan(calls.indexOf("route replace default dev polpo0"));
    // tun2socks is not started for a block
    expect(existsSync(join(vm.state, "t2s.pid"))).toBe(false);
    const ins = parseTunnelInspection(vm.run("inspect", 1).stdout);
    expect(ins).toMatchObject({ method: "cgroup", route: "block", blockVia: "dev", device: true });
    // (the stubbed VM has no real net_cls mount: only the block itself is checked here)
    expect(blockKeepsExemption(ins)).toBe(true);
    // the proxy answers: up — the same route, the reject lifted
    expect(vm.run("up", 1).status).toBe(0);
    expect(existsSync(join(vm.d, "nft_block"))).toBe(false);
    expect(parseTunnelInspection(vm.run("inspect", 1).stdout).route).toBe("full");
    expect(vm.run("block", 1).status).toBe(0);
    expect(existsSync(join(vm.d, "nft_block"))).toBe(true);
    expect(vm.run("down", 1).status).toBe(0);
    expect(existsSync(join(vm.d, "nft_block"))).toBe(false);
  });

  /**
   * The install commands on a blocked simulated VM: curl (stub) gets out only as polpo-net (via the
   * runuser stub) or from inside the direct cgroup (its pid in cgroup.procs); real tar, sha256sum
   * and zip extraction, the pinned checksums swapped for the fixtures'. `e2b`: the commands run as
   * `user` (uid 1001) with sudo -n, and ip / nft are only on root's PATH (/usr/sbin on E2B).
   */
  function installVm(method: "uid" | "cgroup" | "", o: { e2b?: boolean } = {}) {
    const vm = vmDir();
    const bin = join(vm.d, "bin");
    const sbin = join(vm.d, "sbin"); mkdirSync(sbin);
    const stub = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
    rmSync(join(bin, "tun2socks"));
    stub("apt-get", `echo "apt-get $*" >> '${vm.log}'; echo "E: The repository does not have a Release file." >&2; exit 100`);
    if (o.e2b) {
      for (const t of ["ip", "nft"]) { writeFileSync(join(sbin, t), readFileSync(join(bin, t))); chmodSync(join(sbin, t), 0o755); rmSync(join(bin, t)); }
      stub("id", [
        `if [ "$1" = "-u" ] && [ -z "$2" ]; then if [ -n "$POLPO_ROOT" ]; then echo 0; else echo 1001; fi; exit 0; fi`,
        `if [ "$2" = polpo-net ]; then [ -f '${vm.d}/user' ] && { echo 990; exit 0; }; exit 1; fi`,
        `exec /usr/bin/id "$@"`,
      ].join("\n"));
      // sudo -n [-u user --] cmd: root's PATH has the sbin dir
      stub("sudo", `[ "$1" = -n ] && shift; if [ "$1" = -u ]; then U=$2; shift 3; POLPO_AS=$U exec "$@"; fi; POLPO_ROOT=1 PATH='${sbin}':$PATH exec "$@"`);
    }
    const A = process.arch === "arm64" ? "arm64" : "amd64";
    // fixtures: the tailscale tgz and the tun2socks zip
    const fx = join(vm.d, "fx"); mkdirSync(join(fx, `tailscale_${TAILSCALE_VERSION}_${A}`), { recursive: true });
    for (const b of ["tailscale", "tailscaled"]) { writeFileSync(join(fx, `tailscale_${TAILSCALE_VERSION}_${A}`, b), `#!/bin/sh\necho ${TAILSCALE_VERSION}\n`); chmodSync(join(fx, `tailscale_${TAILSCALE_VERSION}_${A}`, b), 0o700); }
    expect(spawnSync("tar", ["czf", join(fx, "ts.tgz"), "-C", fx, `tailscale_${TAILSCALE_VERSION}_${A}`]).status).toBe(0);
    writeFileSync(join(fx, `tun2socks-linux-${A}`), "#!/bin/sh\nexit 0\n");
    expect(spawnSync("python3", ["-c", "import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], 'w'); z.write(sys.argv[2], sys.argv[3]); z.close()", join(fx, "t2s.zip"), join(fx, `tun2socks-linux-${A}`), `tun2socks-linux-${A}`]).status).toBe(0);
    const sum = (f: string) => createHash("sha256").update(readFileSync(join(fx, f))).digest("hex");
    const cg = join(vm.d, "net_cls");
    stub("runuser", `echo "runuser $*" >> '${vm.log}'; [ "$1" = -u ] && U=$2; shift 3; POLPO_AS=$U exec "$@"`);
    stub("curl", [
      `for a in "$@"; do last=$a; done`,
      `echo "curl as=\${POLPO_AS:-caller} $last" >> '${vm.log}'`,
      // blocked: only the network user, or a process in the direct cgroup, gets out
      `if [ "$POLPO_AS" != polpo-net ] && ! grep -qx "$$" '${cg}/polpo-direct/cgroup.procs' 2>/dev/null; then echo "curl: (7) Failed to connect to $last" >&2; exit 7; fi`,
      `[ -f '${vm.d}/offline' ] && { echo "curl: (6) Could not resolve host" >&2; exit 6; }`,
      `case "$last" in *tailscale_*.tgz) cat '${fx}/ts.tgz';; *tun2socks-linux-*.zip) cat '${fx}/t2s.zip';; *) exit 22;; esac`,
    ].join("\n"));
    writeFileSync(join(vm.state, "tunnel.sh"), readFileSync(join(vm.d, "tunnel.sh")));
    if (method) writeFileSync(join(vm.state, "exempt.method"), method);
    if (method === "uid") { writeFileSync(join(vm.d, "user"), ""); writeFileSync(join(vm.state, "netuser"), "polpo-net"); }
    const localize = (cmd: string) => cmd.replaceAll("/tmp/polpo-tailnet", vm.state);
    const ts = localize(TAILNET_INSTALL_COMMAND).replace(TAILSCALE_SHA256.amd64, sum("ts.tgz")).replace(TAILSCALE_SHA256.arm64, sum("ts.tgz"));
    const t2s = localize(EGRESS_TUNNEL_INSTALL_COMMAND).replace(TUN2SOCKS_SHA256.amd64, sum("t2s.zip")).replace(TUN2SOCKS_SHA256.arm64, sum("t2s.zip"));
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    const sh = (cmd: string) => spawnSync("sh", ["-c", cmd], { env, encoding: "utf8", timeout: 30_000 });
    return { ...vm, fx, ts, t2s, sh };
  }

  test("E2B cold start, blocked: Tailscale is downloaded as polpo-net (checksum checked), usable by polpo-net and root", () => {
    const vm = installVm("uid", { e2b: true });
    const r = vm.sh(vm.ts);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(TAILSCALE_VERSION);
    expect(readFileSync(vm.log, "utf8")).toMatch(/runuser -u polpo-net -- curl .*\ncurl as=polpo-net https:\/\/pkgs\.tailscale\.com\/stable\/tailscale_/);
    for (const f of ["bin", "bin/tailscale", "bin/tailscaled"]) expect(statSync(join(vm.state, f)).mode & 0o777).toBe(0o755);
    expect(existsSync(join(vm.state, "ts.tgz"))).toBe(false);
  });

  test("blocked without the exemption (before this fix: a plain curl as the VM's user): the download fails and says so", () => {
    const vm = installVm("");
    const r = vm.sh(vm.ts);
    expect(r.status).toBe(4);
    expect(r.stderr).toMatch(/failed \(directly, curl exit 7\)/);
    expect(r.stderr).toContain(`Tailscale ${TAILSCALE_VERSION} could not be downloaded`);
    expect(existsSync(join(vm.state, "bin", "tailscaled"))).toBe(false);
  });

  test("a download that fails through the exemption is reported; a corrupted one is refused by its checksum", () => {
    const vm = installVm("uid");
    writeFileSync(join(vm.d, "offline"), "");
    const r = vm.sh(vm.ts);
    expect(r.status).toBe(4);
    expect(r.stderr).toMatch(/failed \(as the network user polpo-net, curl exit 6\)/);
    expect(r.stderr).toContain("could not be downloaded");
    rmSync(join(vm.d, "offline"));
    writeFileSync(join(vm.fx, "ts.tgz"), "not the release");
    const bad = vm.sh(vm.ts);
    expect(bad.status).toBe(3);
    expect(bad.stderr).toContain("checksum mismatch");
    expect(existsSync(join(vm.state, "bin", "tailscaled"))).toBe(false);
  });

  test("E2B, blocked, nft only on root's PATH: no apt, tun2socks downloaded as polpo-net", () => {
    const vm = installVm("uid", { e2b: true });
    const r = vm.sh(vm.t2s);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const calls = readFileSync(vm.log, "utf8");
    expect(calls).not.toContain("apt-get");
    expect(calls).toMatch(/curl as=polpo-net https:\/\/github\.com\/xjasonlyu\/tun2socks\//);
    expect(statSync(join(vm.state, "bin", "tun2socks")).mode & 0o777).toBe(0o755);
  });

  test("Daytona v2 (cgroup exemption), blocked: tun2socks is downloaded from inside the direct cgroup", () => {
    const vm = installVm("cgroup");
    const r = vm.sh(vm.t2s);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(readFileSync(vm.log, "utf8")).toMatch(/curl as=caller https:\/\/github\.com\/xjasonlyu\/tun2socks\/releases\/download\/v2\.6\.0\/tun2socks-linux-/);
    expect(statSync(join(vm.state, "bin", "tun2socks")).mode & 0o777).toBe(0o755);
  });
});

describe("the browser", () => {
  test("failure policy block: it does not run directly while the proxy does not answer", async () => {
    const vm = new FakeVm();
    vm.proxyUp = false;
    const egress = { name: "home", url: "socks5://100.101.55.7:1080", tailnet: ref({ computerId: "pia", failurePolicy: "block" }) };
    const d = await decideRemoteEgress(egress, vm, "profiles/pia");
    expect(d.proxy).toBeUndefined();
    expect(d.refusal).toMatch(/failure policy "block"/);
  });

  test("default policy (direct): as before, it goes out directly", async () => {
    const vm = new FakeVm();
    vm.proxyUp = false;
    const egress = { name: "home", url: "socks5://100.101.55.7:1080", tailnet: ref({ computerId: "ugo" }) };
    const d = await decideRemoteEgress(egress, vm, "profiles/ugo");
    expect(d.refusal).toBeUndefined();
    expect(d.label).toMatch(/^direct/);
  });
});

describe("health watcher", () => {
  const computer: ComputerConfig = { id: "nina", name: "nina", kind: "daytona", egress: "home", egressMode: "full", egressFailurePolicy: "pause" };

  test("state changes are announced; pause pauses the tasks, the proxy's return resumes them", async () => {
    const events: Array<Record<string, unknown>> = [];
    const paused: string[] = [];
    const resumed: string[] = [];
    let state: "active" | "paused" = "active";
    const health = new EgressHealth({
      computers: () => [computer],
      settings: () => settings,
      manager: () => ({ live: () => ({ status: "running" }) }) as never,
      emit: (e) => events.push(e),
      pauseTasks: async (id, reason) => { paused.push(`${id}:${reason}`); return ["t1"]; },
      resumeTasks: async (id, reason) => { resumed.push(`${id}:${reason}`); return ["t1"]; },
      check: async () => ({ computerId: "nina", tailnet: "up", proxyReachable: state === "active", checkedAt: "", tunnel: { mode: "full", failurePolicy: "pause", state, checkedAt: "", ...(state === "active" ? { exitIp: "93.1.2.3" } : {}) } }),
    });
    await health.tick();
    expect(events).toEqual([{ id: "nina", action: "egress", egressState: "active", exitIp: "93.1.2.3" }]);
    state = "paused";
    await health.tick();
    expect(events.at(-1)).toMatchObject({ action: "egress", egressState: "paused", previousEgressState: "active" });
    expect(paused).toEqual([`nina:${egressPauseReason("nina", "home")}`]);
    state = "active";
    await health.tick();
    expect(events.at(-1)).toMatchObject({ egressState: "active", previousEgressState: "paused" });
    // first look (resume what an earlier server left paused) and the return
    expect(resumed).toHaveLength(2);
    expect(health.last("nina")?.state).toBe("active");
  });

  test("only full mode or a block / pause policy is watched", () => {
    expect(egressWatched({ mode: "full" })).toBe(true);
    expect(egressWatched({ failurePolicy: "pause" })).toBe(true);
    expect(egressWatched({ failurePolicy: "direct" })).toBe(false);
    expect(egressWatched({})).toBe(false);
  });

  test("the tasks to pause: running on it, or pending and pinned to it", () => {
    const tasks = [
      { id: "a", status: "in_progress", assignTo: "x" },
      { id: "b", status: "pending", assignTo: "x", sandbox: { computer: "nina" } },
      { id: "c", status: "pending", assignTo: "nina-agent" },
      { id: "d", status: "pending", assignTo: "other" },
      { id: "e", status: "paused", assignTo: "nina-agent" },
    ];
    expect(tasksOnComputer("nina", tasks, [{ taskId: "a", computerId: "nina" }], [{ name: "nina-agent", defaultComputer: "nina" }])).toEqual(["a", "b", "c"]);
  });
});

describe("surfaces", () => {
  test("MCP: the computer line and the card say mode, policy, state and exit address", () => {
    const summary = { proxy: "home", mode: "full", failurePolicy: "block", state: "active", exitIp: "93.1.2.3" };
    expect(egressLine({ egress: "home", egressStatus: summary })).toBe("egress home: all traffic, policy block, active (exit 93.1.2.3)");
    const card = buildComputerCard({
      computer: { id: "nina", kind: "daytona", status: "running", egressStatus: summary },
      desktop: { state: "stopped" }, control: { holder: "agent" }, key: { createdAt: 1, seq: 1 },
    });
    expect(card.egress).toMatchObject({ state: "active", exitIp: "93.1.2.3" });
    expect(computerCardText(card)).toContain("Egress home: all traffic, failure policy block, active (exit 93.1.2.3)");
  });

  test("MCP: the computer line and the card list the direct destinations", () => {
    const summary = { proxy: "home", mode: "full", failurePolicy: "block", state: "active", direct: ["sitoinchat.it", "*.sitoinchat.it"] };
    expect(egressLine({ egress: "home", egressStatus: summary, egressDirect: ["sitoinchat.it", "*.sitoinchat.it"] }))
      .toBe("egress home: all traffic, policy block, direct: sitoinchat.it, *.sitoinchat.it, active");
    expect(egressLine({ egress: "home", egressStatus: { ...summary, mode: "browser" }, egressDirect: ["sitoinchat.it"] })).toContain("direct: sitoinchat.it (used in full mode only)");
    const card = buildComputerCard({
      computer: { id: "nina", kind: "daytona", status: "running", egressStatus: summary },
      desktop: { state: "stopped" }, control: { holder: "agent" }, key: { createdAt: 1, seq: 1 },
    });
    expect(card.egress?.direct).toEqual(["sitoinchat.it", "*.sitoinchat.it"]);
    expect(computerCardText(card)).toContain("Directly, not through the proxy: sitoinchat.it, *.sitoinchat.it.");
  });
});
