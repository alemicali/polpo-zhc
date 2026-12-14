import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// names that resolve to private addresses (as a hostile DNS, or *.ts.net, would answer)
vi.mock("node:dns", async (orig) => {
  const real = await orig<typeof import("node:dns")>();
  const fakeAnswers: Record<string, { address: string; family: number }[]> = {
    "rebind.example": [{ address: "127.0.0.1", family: 4 }],
    "mixed.example": [{ address: "93.184.215.14", family: 4 }, { address: "10.0.0.5", family: 4 }],
    "tailnet.example": [{ address: "100.101.102.103", family: 4 }],
    "v6local.example": [{ address: "::ffff:127.0.0.1", family: 6 }],
  };
  return {
    ...real,
    lookup: (host: string, opts: any, cb: any) => {
      const done = typeof opts === "function" ? opts : cb;
      const answer = fakeAnswers[host];
      if (answer) return done(null, answer);
      return (real.lookup as any)(host, opts, cb);
    },
  };
});

const { isPublicAddress, publicFetch } = await import("../tools/public-fetch.js");

let server: Server;
let hits = 0;
let port = 0;
beforeAll(async () => {
  server = createServer((_req, res) => { hits++; res.end("instance secret"); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});
afterAll(() => { server.close(); });

describe("public-internet-only fetch (agent endpoints)", () => {
  it("knows which addresses are public", () => {
    for (const ip of ["93.184.215.14", "1.1.1.1", "8.8.8.8", "2606:4700:4700::1111", "100.63.255.255", "100.128.0.1"]) expect(isPublicAddress(ip), ip).toBe(true);
    for (const ip of [
      "127.0.0.1", "127.255.0.9", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
      "100.64.0.1", "100.100.100.100", "100.127.255.254", "198.18.0.1", "224.0.0.1", "255.255.255.255",
      "::", "::1", "fe80::1", "fc00::1", "fd7a:115c:a1e0::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "64:ff9b::a9fe:a9fe", "ff02::1", "not-an-ip",
    ]) expect(isPublicAddress(ip), ip).toBe(false);
  });

  it("refuses local and private targets however they are written", async () => {
    for (const url of [
      `http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://LOCALHOST:${port}/`, `http://[::1]:${port}/`,
      `http://2130706433:${port}/`, `http://0x7f000001:${port}/`, `http://127.1:${port}/`, `http://0177.0.0.1:${port}/`,
      `http://[::ffff:127.0.0.1]:${port}/`, "http://100.100.100.100/", "http://10.0.0.1/", "http://169.254.169.254/latest/meta-data/",
      "http://lumea-dev.tailaf83e5.ts.net/lumea/api/v1/tasks", "http://printer.local/", "http://db.internal/",
      "http://user:pass@example.com/", "file:///etc/passwd", "ftp://example.com/",
    ]) await expect(publicFetch(url), url).rejects.toThrow();
    expect(hits).toBe(0);
  });

  it("checks the address a name actually resolves to (rebinding, mixed answers, Tailscale, mapped IPv6)", async () => {
    for (const host of ["rebind.example", "mixed.example", "tailnet.example", "v6local.example"]) {
      await expect(publicFetch(`http://${host}:${port}/`), host).rejects.toThrow(/non-public|Blocked/);
    }
    expect(hits).toBe(0);
  });
});
