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
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computerEgressMode, effectiveEgressFailurePolicy, parseComputer, tailnetEgressFor,
  type ComputerConfig, type TailnetEgressRef,
} from "@polpo-ai/core/sandbox";
import {
  EGRESS_TUNNEL_INSTALL_COMMAND, EGRESS_TUNNEL_RULE_PREFS, EGRESS_TUNNEL_SCRIPT, EGRESS_TUNNEL_SCRIPT_FILE, EGRESS_TUNNEL_SCRIPT_VERSION,
  TUN2SOCKS_SHA256, TUN2SOCKS_VERSION, desiredTunnel, describeTunnel, egressTunnelCommand, observedTunnelState, parseExitIps,
  parseTunnelInspection, refFailurePolicy, tunnelHealthy, tunnelNeedsExempt, tunnelPresent,
} from "../sandbox/egress-tunnel.js";
import { EGRESS_TUNNEL_DOWN_IF_PRESENT_COMMAND, TAILNET_INSPECT_COMMAND, TailnetEgress, parseInspection, type TailnetHost } from "../sandbox/tailnet-egress.js";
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
});

describe("the VM script", () => {
  test("tun2socks with -loglevel warn, the uplink source on table 77, the rules, kill by pid file only", () => {
    const s = EGRESS_TUNNEL_SCRIPT;
    expect(s).toContain(EGRESS_TUNNEL_SCRIPT_VERSION);
    expect(s).toContain("-loglevel warn'");
    expect(s).not.toMatch(/-loglevel warning/);
    expect(s).toContain('ip route replace default dev "$DEV" src "$SRC" table $TABLE');
    expect(s).toContain("ip route replace unreachable default table $TABLE");
    expect(s).toContain("ip -4 rule add pref 100 fwmark $MARK lookup main");
    expect(s).toContain("ip -4 rule add pref 110 to 169.254.0.0/16 lookup main");
    expect(s).toContain("ip -4 rule add pref 112 to 127.0.0.0/8 lookup main");
    expect(s).toContain("ip -4 rule add pref 120 lookup $TABLE");
    expect(s).toContain("meta cgroup $CLASSID meta mark set $MARK");
    expect(s).toContain("udp dport 53 meta mark set $MARK");
    expect(s).toContain("net_cls.classid");
    expect(s).toContain("cgroup.procs");
    expect(s).not.toMatch(/pkill|killall/);
    // teardown: the rules go first (traffic goes direct at once), the device last
    const down = s.slice(s.indexOf("down() {"));
    expect(down.indexOf("ip -4 rule del")).toBeLessThan(down.indexOf("ip route flush"));
    expect(down.indexOf("ip route flush")).toBeLessThan(down.indexOf("ip link del"));
    expect(EGRESS_TUNNEL_RULE_PREFS).toEqual([100, 101, 102, 103, 104, 105, 106, 110, 111, 112, 120]);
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
    const full = parseTunnelInspection("rulesok=1\nroute=full\n");
    const block = parseTunnelInspection("rulesok=1\nroute=block\n");
    const none = parseTunnelInspection("rulesok=0\nroute=none\n");
    expect(observedTunnelState(full, "full", "block", true)).toBe("active");
    expect(observedTunnelState(block, "full", "pause", false)).toBe("paused");
    expect(observedTunnelState(none, "full", "direct", false)).toBe("direct-fallback");
    expect(observedTunnelState(none, "full", "block", true)).toBe("off");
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

  async exec(command: string) {
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    const up = this.proxyUp ? 1 : 0;
    if (command === TAILNET_INSPECT_COMMAND) {
      this.calls.push("tailnet-inspect");
      const lines = ["bin=1", "daemon=1", "forwarder=1", "target=100.101.55.7:1080", "fwdv2=1", `probe=${up}`, `tunnel=${up}`];
      const script = this.files.get(EGRESS_TUNNEL_SCRIPT_FILE);
      if (script !== undefined) lines.push(`tunv=${script.includes(EGRESS_TUNNEL_SCRIPT_VERSION) ? 1 : 0}`);
      if (this.mode) lines.push(`fullmode=${this.mode}`);
      lines.push("---status---", JSON.stringify({ BackendState: "Running", Self: { DNSName: "polpo-sbx-p-nina.ts.net.", TailscaleIPs: ["100.80.1.2"], Online: true }, Peer: {} }));
      return ok(lines.join("\n"));
    }
    for (const action of ["inspect", "up", "block", "down", "exempt", "ip"] as const) {
      if (command !== egressTunnelCommand(action)) continue;
      this.calls.push(action);
      switch (action) {
        case "inspect": {
          const set = this.route !== "none";
          return ok([`root=${this.root ? 1 : 0}`, `ip=${this.tools ? 1 : 0}`, `nft=${this.tools ? 1 : 0}`, `t2sbin=${this.tools ? 1 : 0}`, "devtun=1",
            `dev=${set ? 1 : 0}`, `t2s=${this.t2s ? 1 : 0}`, `rules=${this.rules}`, `rulesok=${set ? 1 : 0}`, `route=${this.route}`,
            `nfttable=${set ? 1 : 0}`, `cgroup=${set ? 1 : 0}`, "cg_tailscaled=1", "cg_fwd=1", ...(this.t2s ? ["cg_t2s=1"] : []), `mode=${this.mode}`].join("\n"));
        }
        case "up": this.route = "full"; this.rules = 11; this.t2s = true; this.mode = "full"; return ok("tunnel=full");
        case "block": this.route = "block"; this.rules = 11; this.mode = "block"; return ok("tunnel=block");
        case "down": this.route = "none"; this.rules = 0; this.t2s = false; this.mode = ""; return ok("tunnel=down");
        case "exempt": return ok();
        case "ip": return ok(`tunnel=${this.route === "full" && this.proxyUp ? this.exitTunnel : ""}\nproxy=${this.proxyUp ? this.exitProxy : ""}\ndirect=${this.direct}`);
      }
    }
    if (command === EGRESS_TUNNEL_INSTALL_COMMAND) { this.calls.push("install"); this.tools = true; return ok("installed"); }
    if (command === EGRESS_TUNNEL_DOWN_IF_PRESENT_COMMAND) { this.calls.push("down-if-present"); this.route = "none"; this.rules = 0; this.t2s = false; this.mode = ""; return ok(); }
    this.calls.push("other");
    return { exitCode: 1, stdout: "", stderr: "" };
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
    expect(vm.calls).toEqual(["tailnet-inspect", "inspect", "up", "ip"]);
    vm.calls = [];
    const again = await t.ensure(vm, ref({ mode: "full", failurePolicy: "block" }), { force: true });
    expect(again.tunnel?.state).toBe("active");
    // healthy and verified recently: neither up nor a new address check
    expect(vm.calls).toEqual(["tailnet-inspect", "inspect"]);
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
});
