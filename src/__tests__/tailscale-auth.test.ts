/**
 * The key a computer joins the tailnet with: an auth key as it is; an OAuth client secret stays on
 * the server and makes a single-use key per join (Tailscale's API mocked).
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { TailnetEgress, type TailnetHost } from "../sandbox/tailnet-egress.js";
import { TAILSCALE_MINTED_KEY_TTL_SECONDS, mintTailscaleAuthKey, tailscaleJoinKey } from "../sandbox/tailscale-auth.js";

const SECRET = "tskey-client-kCLIENT1CNTRL-abcdefghijklmnopqrstuvwxyz";
const MINTED = "tskey-auth-kMINTED1CNTRL-zyxwvutsrqponmlkjihgfedcba";
const REF = { owner: "ops", service: "tailscale" };
const store = (authKey?: string) => ({ get: async () => (authKey ? { credentials: { authKey } } : undefined) }) as any;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function mockApi(o: { token?: Response; key?: Response } = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return url.endsWith("/oauth/token") ? (o.token ?? json(200, { access_token: "at-1" })) : (o.key ?? json(200, { id: "k1", key: MINTED }));
  });
  return calls;
}
afterEach(() => vi.unstubAllGlobals());

describe("the key of a join", () => {
  test("an auth key is used as it is, without calling Tailscale; nothing in the vault: undefined", async () => {
    const calls = mockApi();
    expect(await tailscaleJoinKey(store("tskey-auth-kX-y\n"), REF, [])).toBe("tskey-auth-kX-y");
    expect(await tailscaleJoinKey(store(), REF, [])).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test("an OAuth client secret makes a single-use, ephemeral, pre-approved, tagged key that expires soon", async () => {
    const calls = mockApi();
    expect(await tailscaleJoinKey(store(`${SECRET}?ephemeral=false&preauthorized=false`), REF, ["tag:x"], "polpo-sbx_p.nina")).toBe(MINTED);
    expect(calls.map((c) => c.url)).toEqual(["https://api.tailscale.com/api/v2/oauth/token", "https://api.tailscale.com/api/v2/tailnet/-/keys"]);
    expect((calls[0]!.init.body as URLSearchParams).get("client_secret")).toBe(SECRET);
    expect((calls[1]!.init.headers as Record<string, string>).authorization).toBe("Bearer at-1");
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({
      description: "polpo polpo-sbx-p-nina", expirySeconds: TAILSCALE_MINTED_KEY_TTL_SECONDS,
      capabilities: { devices: { create: { reusable: false, ephemeral: true, preauthorized: true, tags: ["tag:x"] } } },
    });
  });

  test("without tags in the settings the default tag is used", async () => {
    const calls = mockApi();
    await mintTailscaleAuthKey(SECRET, []);
    expect(JSON.parse(calls[1]!.init.body as string).capabilities.devices.create.tags).toEqual(["tag:polpo-sandbox"]);
  });

  test("a refusal says which step and why, never the secret", async () => {
    mockApi({ token: json(401, { message: "API token invalid" }) });
    const revoked = await mintTailscaleAuthKey(SECRET, []).catch((e: Error) => e.message);
    expect(revoked).toMatch(/refused the OAuth client secret.*HTTP 401.*API token invalid/);
    expect(revoked).not.toContain(SECRET);
    mockApi({ key: json(403, { message: "requested tags are invalid" }) });
    await expect(mintTailscaleAuthKey(SECRET, ["tag:x"])).rejects.toThrow(/new auth key.*tag:x.*HTTP 403.*requested tags/);
    vi.stubGlobal("fetch", async () => { throw new Error(`connect ${SECRET}`); });
    await expect(mintTailscaleAuthKey(SECRET, [])).rejects.toThrow(/did not answer.*network error/);
  });
});

describe("the computer", () => {
  const ref = { computerId: "nina", hostname: "polpo-sbx-p-nina", tags: ["tag:polpo-sandbox"], authKey: REF, proxyHost: "100.101.55.7", proxyPort: 1080 };
  /** A VM with Tailscale installed, whose `up` fails echoing the key it was given. */
  function vm() {
    const seen: string[] = [];
    let key = "";
    const host: TailnetHost = {
      exec: async (command: string) => {
        seen.push(command);
        if (command.includes(" up --reset ")) return { exitCode: 1, stdout: "", stderr: `nope ${key}` };
        return { exitCode: 0, stdout: "bin=1\ndaemon=0\nforwarder=0\ntarget=\n---status---\n", stderr: "" };
      },
      writeFile: async (_path: string, data: Uint8Array) => { key = new TextDecoder().decode(data); seen.push(key); },
    };
    return { host, seen };
  }

  test("receives only the made key: the client secret never reaches it, and the error masks the key", async () => {
    mockApi();
    const { host, seen } = vm();
    const status = await new TailnetEgress({ vaultStore: store(SECRET) }).ensure(host, ref);
    expect(seen).toContain(MINTED);
    expect(seen.join("\n")).not.toContain(SECRET);
    expect(status).toMatchObject({ tailnet: "down" });
    expect(status.error).toMatch(/tailscale up failed: nope \*\*\*/);
  });

  test("a revoked client: the status says so and nothing is written on the computer", async () => {
    mockApi({ token: json(401, { message: "API token invalid" }) });
    const { host, seen } = vm();
    const status = await new TailnetEgress({ vaultStore: store(SECRET) }).ensure(host, ref);
    expect(status).toMatchObject({ tailnet: "down", proxyReachable: false });
    expect(status.error).toMatch(/refused the OAuth client secret/);
    expect(seen.some((s) => s.startsWith("tskey-"))).toBe(false);
  });
});
