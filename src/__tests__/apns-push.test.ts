import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, verify, createPublicKey } from "node:crypto";
import { createServer, type Http2Server, type IncomingHttpHeaders } from "node:http2";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import {
  ApnsClient,
  isDeadTokenResponse,
  resolveApnsConfig,
  signApnsJwt,
  type ApnsConfig,
  type ApnsRequest,
  type ApnsResult,
  type ApnsTransport,
} from "../notifications/apns/client.js";
import {
  apnsAlertPayload,
  liveActivityPayload,
  liveActivityStatus,
  MAX_APNS_PAYLOAD_BYTES,
} from "../notifications/apns/payload.js";
import { ApnsPushChannel } from "../notifications/channels/apns-push.js";
import { MobilePushChannel } from "../notifications/channels/mobile-push.js";
import { LiveActivityPusher } from "../notifications/apns/live-activities.js";
import { FileApnsTokenStore, FileLiveActivityTokenStore } from "../stores/file-apns-token-store.js";
import { apnsRoutes, expoLiveActivityRoutes, type ApnsRouteDeps } from "../server/routes/apns.js";
import { changelogEntries, changelogRoutes } from "../server/routes/changelog.js";
import { CHANGELOG } from "../changelog/entries.js";
import type { Notification } from "../notifications/types.js";
import type { ExpoPushChannel } from "../notifications/channels/expo-push.js";

// ── helpers ──────────────────────────────────────────────────────────────

function p8(): { pem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
}

const KEY = p8();
const CONFIG: ApnsConfig = { keyPem: KEY.pem, keyId: "ABC123DEFG", teamId: "49RNJ77FL6", bundleId: "zhc.polpo.ios", expoBundleId: "zhc.polpo.sh" };
const TOKEN_A = "a".repeat(64);
const TOKEN_B = "b".repeat(64);
const TOKEN_C = "c".repeat(64);
const TOKEN_D = "d".repeat(64);

const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

function notification(over: Partial<Notification> = {}): Notification {
  return {
    id: "n1",
    channel: "expo-push",
    title: "**Approval** needed",
    body: "Publish the `logo`?",
    severity: "warning",
    sourceEvent: "task:transition",
    sourceData: { taskId: "t1" },
    ruleId: "r1",
    timestamp: "2026-12-14T10:00:00.000Z",
    ...over,
  };
}

/** A fake APNs client: answers per token, records what was sent. */
function fakeClient(answer: (req: ApnsRequest) => Partial<ApnsResult> = () => ({})) {
  const sent: ApnsRequest[] = [];
  const client = {
    config: CONFIG,
    send: vi.fn(async (req: ApnsRequest): Promise<ApnsResult> => {
      sent.push(req);
      const a = answer(req);
      const status = a.status ?? 200;
      return { token: req.token, status, ok: status === 200, dead: a.dead ?? isDeadTokenResponse(status, a.reason), ...(a.reason ? { reason: a.reason } : {}) };
    }),
  };
  return { client: client as unknown as ApnsClient, sent };
}

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "polpo-apns-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

// ── provider token (JWT) ─────────────────────────────────────────────────

describe("signApnsJwt", () => {
  it("signs an ES256 JWT that verifies with the key's public half", () => {
    const jwt = signApnsJwt({ key: KEY.pem, keyId: "ABC123DEFG", teamId: "49RNJ77FL6", issuedAt: 1_765_000_000 });
    const [h, c, sig] = jwt.split(".");
    expect(decode(h)).toEqual({ alg: "ES256", kid: "ABC123DEFG" });
    expect(decode(c)).toEqual({ iss: "49RNJ77FL6", iat: 1_765_000_000 });
    const signature = Buffer.from(sig, "base64url");
    expect(signature.length).toBe(64); // raw r||s, as JWS wants
    const ok = verify("sha256", Buffer.from(`${h}.${c}`), { key: createPublicKey(KEY.publicPem), dsaEncoding: "ieee-p1363" }, signature);
    expect(ok).toBe(true);
    // a different key does not verify it
    const other = p8();
    expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: createPublicKey(other.publicPem), dsaEncoding: "ieee-p1363" }, signature)).toBe(false);
  });

  it("the client reuses the token for ~50 minutes, then signs a new one", () => {
    let now = 1_765_000_000_000;
    const client = new ApnsClient(CONFIG, { transport: async () => ({ status: 200, headers: {}, body: "" }), now: () => now });
    const first = client.providerToken();
    now += 49 * 60_000;
    expect(client.providerToken()).toBe(first);
    now += 2 * 60_000;
    const second = client.providerToken();
    expect(second).not.toBe(first);
    expect(decode(second.split(".")[1]).iat).toBe(Math.floor(now / 1000));
  });

  it("signs again and retries once when APNs says the provider token expired", async () => {
    let now = 1_765_000_000_000;
    const auths: string[] = [];
    const transport: ApnsTransport = async ({ headers }) => {
      auths.push(headers.authorization);
      now += 1000; // the re-signed token gets a new iat
      return auths.length === 1
        ? { status: 403, headers: {}, body: JSON.stringify({ reason: "ExpiredProviderToken" }) }
        : { status: 200, headers: { "apns-id": "id-1" }, body: "" };
    };
    const client = new ApnsClient(CONFIG, { transport, now: () => now });
    const res = await client.send({ token: TOKEN_A, environment: "production", topic: "zhc.polpo.ios", pushType: "alert", priority: 10, payload: { aps: {} } });
    expect(res).toMatchObject({ ok: true, status: 200, apnsId: "id-1", dead: false });
    expect(auths).toHaveLength(2);
    expect(auths[0]).not.toBe(auths[1]);
  });
});

describe("isDeadTokenResponse", () => {
  it.each([
    [410, "Unregistered", true],
    [410, "ExpiredToken", true],
    [400, "BadDeviceToken", true],
    [400, "DeviceTokenNotForTopic", true],
    [400, "BadTopic", false],
    [429, "TooManyRequests", false],
    [500, "InternalServerError", false],
  ])("%i %s → %s", (status, reason, dead) => {
    expect(isDeadTokenResponse(status, reason)).toBe(dead);
  });
});

// ── HTTP/2 transport against a local server ──────────────────────────────

describe("ApnsClient over HTTP/2", () => {
  let server: Http2Server;
  let origin: string;
  const seen: Array<{ headers: IncomingHttpHeaders; body: string }> = [];

  beforeEach(async () => {
    seen.length = 0;
    server = createServer();
    server.on("stream", (stream, headers) => {
      let body = "";
      stream.setEncoding("utf8");
      stream.on("data", (c) => { body += c; });
      stream.on("end", () => {
        seen.push({ headers, body });
        const path = String(headers[":path"]);
        if (path.endsWith(TOKEN_B)) {
          stream.respond({ ":status": 410, "apns-id": "gone" });
          stream.end(JSON.stringify({ reason: "Unregistered", timestamp: 1 }));
        } else {
          stream.respond({ ":status": 200, "apns-id": "ok-1" });
          stream.end();
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("posts to /3/device/<token> with the APNs headers and the JSON payload", async () => {
    const client = new ApnsClient(CONFIG, { origins: { sandbox: origin, production: origin } });
    try {
      const ok = await client.send({ token: TOKEN_A, environment: "sandbox", topic: "zhc.polpo.ios.push-type.liveactivity", pushType: "liveactivity", priority: 5, payload: { aps: { event: "update" } }, expiration: 0 });
      expect(ok).toMatchObject({ ok: true, status: 200, apnsId: "ok-1" });
      const gone = await client.send({ token: TOKEN_B, environment: "production", topic: "zhc.polpo.ios", pushType: "alert", priority: 10, payload: { aps: {} } });
      expect(gone).toMatchObject({ ok: false, status: 410, reason: "Unregistered", dead: true });

      const [first] = seen;
      expect(first.headers[":method"]).toBe("POST");
      expect(first.headers[":path"]).toBe(`/3/device/${TOKEN_A}`);
      expect(first.headers["apns-topic"]).toBe("zhc.polpo.ios.push-type.liveactivity");
      expect(first.headers["apns-push-type"]).toBe("liveactivity");
      expect(first.headers["apns-priority"]).toBe("5");
      expect(first.headers["apns-expiration"]).toBe("0");
      expect(String(first.headers.authorization)).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
      expect(JSON.parse(first.body)).toEqual({ aps: { event: "update" } });
    } finally {
      client.close();
    }
  });
});

// ── configuration ────────────────────────────────────────────────────────

describe("resolveApnsConfig", () => {
  it("reports what is missing", () => {
    const s = resolveApnsConfig(undefined, dir, {});
    expect(s.config).toBeUndefined();
    expect(s.missing).toEqual(["APNS_KEY_PATH", "APNS_KEY_ID", "APNS_TEAM_ID"]);
    expect(s.bundleId).toBe("zhc.polpo.ios");
    expect(s.expoBundleId).toBe("zhc.polpo.sh");
  });

  it("reads settings.apns (keyPath relative to .polpo) and lets the environment win", () => {
    writeFileSync(join(dir, "AuthKey.p8"), KEY.pem);
    const fromSettings = resolveApnsConfig({ keyPath: "AuthKey.p8", keyId: "SETTINGSKEY", teamId: "TEAM1", bundleId: "com.example.app" }, dir, {});
    expect(fromSettings.config).toMatchObject({ keyId: "SETTINGSKEY", teamId: "TEAM1", bundleId: "com.example.app" });
    expect(fromSettings.keySource).toBe("settings.apns.keyPath");

    const envPath = join(dir, "env.p8");
    writeFileSync(envPath, KEY.pem);
    const fromEnv = resolveApnsConfig({ keyPath: "missing.p8", keyId: "SETTINGSKEY", teamId: "TEAM1" }, dir, { APNS_KEY_PATH: envPath, APNS_KEY_ID: "ENVKEY", APNS_BUNDLE_ID: "zhc.polpo.ios" });
    expect(fromEnv.config).toMatchObject({ keyId: "ENVKEY", teamId: "TEAM1", bundleId: "zhc.polpo.ios" });
    expect(fromEnv.keySource).toBe("APNS_KEY_PATH");
  });

  it("flags an unreadable or invalid key without throwing", () => {
    expect(resolveApnsConfig(undefined, dir, { APNS_KEY_PATH: join(dir, "nope.p8"), APNS_KEY_ID: "K", APNS_TEAM_ID: "T" }).missing).toEqual(["APNS_KEY_PATH (unreadable)"]);
    writeFileSync(join(dir, "bad.p8"), "not a key");
    expect(resolveApnsConfig(undefined, dir, { APNS_KEY_PATH: join(dir, "bad.p8"), APNS_KEY_ID: "K", APNS_TEAM_ID: "T" }).missing).toEqual(["APNS_KEY_PATH (not a valid .p8 key)"]);
    // the PEM itself, with escaped newlines (one-line env files)
    const inline = resolveApnsConfig(undefined, dir, { APNS_KEY: KEY.pem.replace(/\n/g, "\\n"), APNS_KEY_ID: "K", APNS_TEAM_ID: "T" });
    expect(inline.config?.keyPem.trim()).toBe(KEY.pem.trim());
  });
});

// ── payload mapping ──────────────────────────────────────────────────────

describe("apnsAlertPayload", () => {
  it("maps an approval with choices: category, time-sensitive, badge, thread, top-level data", () => {
    const payload = apnsAlertPayload(
      notification({ sourceEvent: "approval:requested", sourceData: { requestId: "req-1", taskId: "t1" } }),
      { badge: 3, choices: [{ key: "a", label: "Blue logo", recommended: true }, { key: "b", label: "Red logo" }] },
    );
    const aps = payload.aps as Record<string, unknown>;
    expect(aps.alert).toEqual({ title: "Approval needed", body: "Publish the logo?\nA · Blue logo (recommended)\nB · Red logo" });
    expect(aps.badge).toBe(3);
    expect(aps.sound).toBe("default");
    expect(aps.category).toBe("approval-choice-2");
    expect(aps["thread-id"]).toBe("approvals");
    expect(aps["interruption-level"]).toBe("time-sensitive");
    expect(aps["mutable-content"]).toBe(1);
    expect(payload).toMatchObject({
      link: "approvals/req-1",
      kind: "approval",
      approvalId: "req-1",
      event: "approval:requested",
      notificationId: "n1",
      choices: [{ key: "a", label: "Blue logo", recommended: true }, { key: "b", label: "Red logo" }],
    });
    expect(payload).not.toHaveProperty("sourceData");
  });

  it("maps a waiting decision node", () => {
    const payload = apnsAlertPayload(notification({
      sourceEvent: "decision:node",
      sourceData: { status: "awaiting", group: "m1", node: "pick", suggested: "ship", branches: ["ship", "hold", "drop"] },
    }));
    const aps = payload.aps as Record<string, unknown>;
    expect(aps.category).toBe("decision-3");
    expect(aps["thread-id"]).toBe("decisions");
    expect(aps["interruption-level"]).toBe("time-sensitive");
    expect(payload).toMatchObject({ kind: "decision", group: "m1", node: "pick", suggested: "ship", link: "approvals/pick" });
  });

  it("an ordinary event: no category, active, threaded by its target", () => {
    const payload = apnsAlertPayload(notification());
    const aps = payload.aps as Record<string, unknown>;
    expect(aps.category).toBeUndefined();
    expect(aps.badge).toBeUndefined();
    expect(aps["interruption-level"]).toBe("active");
    expect(aps["thread-id"]).toBe("task/t1");
    expect(payload.link).toBe("task/t1");
  });

  it("stays under the 4 KB APNs limit, keeping the options", () => {
    const payload = apnsAlertPayload(
      notification({ body: "x".repeat(10_000), sourceEvent: "approval:requested", sourceData: { requestId: "r" } }),
      { choices: [{ key: "a", label: "One" }, { key: "b", label: "Two" }] },
    );
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(MAX_APNS_PAYLOAD_BYTES);
    const body = (payload.aps as { alert: { body: string } }).alert.body;
    expect(body).toMatch(/x…\nA · One\nB · Two$/);
  });
});

describe("liveActivityPayload", () => {
  it("update: timestamp, stale date and exactly the ContentState keys", () => {
    const p = liveActivityPayload({ event: "update", now: 1000, staleAfter: 300, state: { status: "running", line: "Running tests", toolCalls: 31.7, updatedAt: 1000 } });
    expect(p).toEqual({ aps: { timestamp: 1000, event: "update", "stale-date": 1300, "content-state": { status: "running", line: "Running tests", toolCalls: 31, updatedAt: 1000 } } });
  });

  it("end: dismissal date and endedAt", () => {
    const p = liveActivityPayload({ event: "end", now: 2000, state: { status: "done", line: "", toolCalls: 4, updatedAt: 2000, endedAt: 2000 } });
    expect(p.aps).toMatchObject({ event: "end", "dismissal-date": 2000 + 900, "content-state": { status: "done", endedAt: 2000 } });
  });

  it.each([["in_progress", "running"], ["assigned", "running"], ["review", "review"], ["awaiting_approval", "review"], ["paused", "paused"], ["done", "done"], ["failed", "failed"], ["cancelled", "failed"]])("%s → %s", (task, activity) => {
    expect(liveActivityStatus(task)).toBe(activity);
  });
});

// ── stores ───────────────────────────────────────────────────────────────

describe("file stores", () => {
  it("APNs tokens: one per install, re-registering refreshes it", () => {
    const s = new FileApnsTokenStore(dir);
    s.saveToken({ token: TOKEN_A, environment: "sandbox", deviceId: "d1", bundleId: "zhc.polpo.ios" });
    s.saveToken({ token: TOKEN_B, environment: "production", deviceId: "d2", bundleId: "zhc.polpo.ios" });
    s.saveToken({ token: TOKEN_C, environment: "sandbox", deviceId: "d1", bundleId: "zhc.polpo.ios" });
    expect(s.listAll().map((r) => r.token).sort()).toEqual([TOKEN_B, TOKEN_C]);
    s.markFailed(TOKEN_B); s.markFailed(TOKEN_B); s.markFailed(TOKEN_B);
    expect(s.countActive()).toBe(1);
    s.saveToken({ token: TOKEN_B, environment: "production", deviceId: "d2", bundleId: "zhc.polpo.ios" });
    expect(s.countActive()).toBe(2);
    // another process sees the same file
    expect(new FileApnsTokenStore(dir).count()).toBe(2);
  });

  it("Live Activity tokens: rotation per activity, one start token per device", () => {
    const s = new FileLiveActivityTokenStore(dir);
    const base = { deviceId: "d1", bundleId: "zhc.polpo.ios", environment: "production" as const };
    s.save({ ...base, kind: "update", token: "aa", activityId: "act", taskId: "t1" });
    s.save({ ...base, kind: "update", token: "bb", activityId: "act", taskId: "t1" });
    s.save({ ...base, kind: "start", token: "cc" });
    s.save({ ...base, kind: "start", token: "dd" });
    expect(s.listForTask("t1").map((r) => r.token)).toEqual(["bb"]);
    expect(s.listStart().map((r) => r.token)).toEqual(["dd"]);
    expect(s.followedTaskIds()).toEqual(["t1"]);
    expect(s.removeForTask("t1")).toBe(1);
    expect(s.followedTaskIds()).toEqual([]);
  });
});

// ── channel: delivery and pruning ────────────────────────────────────────

describe("ApnsPushChannel", () => {
  it("delivers to every active token and prunes dead ones", async () => {
    const store = new FileApnsTokenStore(dir);
    store.saveToken({ token: TOKEN_A, environment: "production", deviceId: "d1", bundleId: "zhc.polpo.ios" });
    store.saveToken({ token: TOKEN_B, environment: "sandbox", deviceId: "d2", bundleId: "zhc.polpo.ios" });
    store.saveToken({ token: TOKEN_C, environment: "production", deviceId: "d3", bundleId: "zhc.polpo.ios" });
    store.saveToken({ token: TOKEN_D, environment: "production", deviceId: "d4", bundleId: "zhc.polpo.ios" });
    const { client, sent } = fakeClient((req) => ({
      [TOKEN_A]: { status: 410, reason: "Unregistered" },
      [TOKEN_B]: { status: 400, reason: "BadDeviceToken" },
      [TOKEN_C]: { status: 500, reason: "InternalServerError" },
    } as Record<string, Partial<ApnsResult>>)[req.token] ?? {});
    const channel = new ApnsPushChannel(store, () => client, { hints: async () => ({ badge: 2 }) });

    const report = await channel.deliver(notification());
    expect(report).toMatchObject({ sent: 1, failed: 3, removed: 2 });
    expect(store.listAll().map((r) => r.token).sort()).toEqual([TOKEN_C, TOKEN_D]);
    expect(store.listAll().find((r) => r.token === TOKEN_C)?.failureCount).toBe(1);

    const toB = sent.find((r) => r.token === TOKEN_B)!;
    expect(toB).toMatchObject({ environment: "sandbox", topic: "zhc.polpo.ios", pushType: "alert", priority: 10 });
    expect((toB.payload.aps as { badge: number }).badge).toBe(2);
  });

  it("send throws only when nothing was delivered", async () => {
    const store = new FileApnsTokenStore(dir);
    store.saveToken({ token: TOKEN_A, environment: "production", deviceId: "d1", bundleId: "zhc.polpo.ios" });
    const { client } = fakeClient(() => ({ status: 410, reason: "Unregistered" }));
    await expect(new ApnsPushChannel(store, () => client).send(notification())).rejects.toThrow(/Unregistered/);
    await expect(new ApnsPushChannel(store, () => client).send(notification())).rejects.toThrow(/No APNs device tokens/);
    await expect(new ApnsPushChannel(store, () => undefined).send(notification())).rejects.toThrow(/not configured/);
  });
});

describe("MobilePushChannel (the expo-push channel)", () => {
  const expoStub = (countActive: number) => {
    const expo = { send: vi.fn(async () => {}), test: vi.fn(async () => true), sendTest: vi.fn(async () => {}) };
    return { expo, store: { countActive: () => countActive } };
  };

  it("is exactly the Expo push when APNs has no device", async () => {
    const { expo, store } = expoStub(1);
    const apns = new ApnsPushChannel(new FileApnsTokenStore(dir), () => fakeClient().client);
    const channel = new MobilePushChannel(expo as unknown as ExpoPushChannel, store as never, apns);
    await channel.send(notification());
    expect(expo.send).toHaveBeenCalledTimes(1);
    await channel.sendTest();
    expect(expo.sendTest).toHaveBeenCalledTimes(1);
  });

  it("fans out to both, and succeeds when one side delivered", async () => {
    const tokens = new FileApnsTokenStore(dir);
    tokens.saveToken({ token: TOKEN_A, environment: "production", deviceId: "d1", bundleId: "zhc.polpo.ios" });
    const { client, sent } = fakeClient();
    const { expo, store } = expoStub(1);
    expo.send.mockRejectedValueOnce(new Error("expo down"));
    const channel = new MobilePushChannel(expo as unknown as ExpoPushChannel, store as never, new ApnsPushChannel(tokens, () => client));
    await channel.send(notification());
    expect(expo.send).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);

    // no Expo device: APNs only
    const none = expoStub(0);
    await new MobilePushChannel(none.expo as unknown as ExpoPushChannel, none.store as never, new ApnsPushChannel(tokens, () => client)).send(notification());
    expect(none.expo.send).not.toHaveBeenCalled();
    expect(sent).toHaveLength(2);
  });
});

// ── Live Activity pusher ─────────────────────────────────────────────────

describe("LiveActivityPusher", () => {
  function setup() {
    const store = new FileLiveActivityTokenStore(dir);
    const { client, sent } = fakeClient((req) => (req.token === "dead00" ? { status: 410, reason: "Unregistered" } : {}));
    let now = 1_765_000_000_000;
    const timers: Array<{ fn: () => void; at: number }> = [];
    let activity = { summary: "Running the tests\nmore", toolCalls: 31 };
    const pusher = new LiveActivityPusher({
      store: () => store,
      client: () => client,
      activity: async () => activity,
      taskStatus: async () => "in_progress",
      now: () => now,
      throttleMs: 15_000,
      setTimer: (fn, ms) => { const t = { fn, at: now + ms }; timers.push(t); return t; },
      clearTimer: (t) => { const i = timers.indexOf(t as never); if (i >= 0) timers.splice(i, 1); },
    });
    return {
      store, sent, pusher,
      advance: async (ms: number) => {
        now += ms;
        for (const t of [...timers]) if (t.at <= now) { timers.splice(timers.indexOf(t), 1); t.fn(); }
        await pusher.flush();
      },
      setActivity: (a: typeof activity) => { activity = a; },
      timers,
    };
  }

  it("pushes updates for a followed task, throttled, then ends it and drops its tokens", async () => {
    const { store, sent, pusher, advance, setActivity, timers } = setup();
    store.save({ kind: "update", token: "aa11", deviceId: "d1", bundleId: "zhc.polpo.ios", environment: "production", activityId: "act1", taskId: "t1" });
    store.save({ kind: "update", token: "dead00", deviceId: "d2", bundleId: "zhc.polpo.sh", environment: "sandbox", activityId: "act2", taskId: "t1" });

    // not followed: nothing
    pusher.onActivity({ taskId: "other", tool: "Bash" });
    await pusher.flush();
    expect(sent).toHaveLength(0);

    pusher.onActivity({ taskId: "t1", summary: "Running the tests" });
    await pusher.flush();
    expect(sent).toHaveLength(2);
    const [first, second] = sent;
    expect(first).toMatchObject({ token: "aa11", topic: "zhc.polpo.ios.push-type.liveactivity", pushType: "liveactivity", priority: 5, environment: "production" });
    expect(second).toMatchObject({ topic: "zhc.polpo.sh.push-type.liveactivity", environment: "sandbox" });
    expect((first.payload.aps as Record<string, unknown>)["content-state"]).toEqual({ status: "running", line: "Running the tests", toolCalls: 31, updatedAt: 1_765_000_000 });
    // the dead token is gone
    expect(store.listForTask("t1").map((t) => t.token)).toEqual(["aa11"]);

    // within the throttle window: held, then the latest state goes out
    setActivity({ summary: "Writing the report", toolCalls: 40 });
    pusher.onActivity({ taskId: "t1", summary: "Writing" });
    pusher.onActivity({ taskId: "t1", summary: "Writing the report" });
    await pusher.flush();
    expect(sent).toHaveLength(2);
    expect(timers).toHaveLength(1);
    await advance(15_000);
    expect(sent).toHaveLength(3);
    expect((sent[2].payload.aps as Record<string, unknown>)["content-state"]).toMatchObject({ line: "Writing the report", toolCalls: 40 });

    // review: pushed at once
    pusher.onTransition({ taskId: "t1", to: "review" });
    await pusher.flush();
    expect(sent).toHaveLength(4);
    expect((sent[3].payload.aps as Record<string, unknown>)["content-state"]).toMatchObject({ status: "review" });

    // done: an end push at priority 10, then the task's tokens are dropped
    await advance(1000);
    pusher.onTransition({ taskId: "t1", to: "done" });
    await pusher.flush();
    expect(sent).toHaveLength(5);
    expect(sent[4].priority).toBe(10);
    expect(sent[4].payload.aps).toMatchObject({ event: "end", "content-state": { status: "done", endedAt: 1_765_000_016 } });
    expect(store.listForTask("t1")).toEqual([]);

    pusher.onActivity({ taskId: "t1", summary: "late" });
    await pusher.flush();
    expect(sent).toHaveLength(5);
    pusher.stop();
  });

  it("a token stored after the cache was read is followed at once", async () => {
    const { store, sent, pusher } = setup();
    pusher.onActivity({ taskId: "t9" }); // reads the (empty) followed set
    await pusher.flush();
    store.save({ kind: "update", token: "bb22", deviceId: "d1", bundleId: "zhc.polpo.ios", environment: "production", taskId: "t9" });
    pusher.noteFollowed("t9");
    pusher.onActivity({ taskId: "t9", tool: "Edit", file: "src/a/b.ts" });
    await pusher.flush();
    expect(sent).toHaveLength(1);
  });
});

// ── routes ───────────────────────────────────────────────────────────────

describe("APNs routes", () => {
  function routes(over: Partial<ApnsRouteDeps> = {}) {
    const followed: string[] = [];
    const deps: ApnsRouteDeps = {
      polpoDir: () => dir,
      settings: () => undefined,
      onLiveActivityToken: (t) => followed.push(t),
      ...over,
    };
    return { app: apnsRoutes(deps), expo: expoLiveActivityRoutes(deps), followed };
  }
  const post = (app: { request: (path: string, init: RequestInit) => Response | Promise<Response> }, path: string, body: unknown) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("registers, reports and unregisters devices", async () => {
    const { app } = routes();
    const bad = await post(app, "/register-token", { token: "not-hex", environment: "sandbox", deviceId: "d1" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/token/);
    expect((await post(app, "/register-token", { token: TOKEN_A, deviceId: "d1" })).status).toBe(400);

    const res = await post(app, "/register-token", { token: `<${TOKEN_A.toUpperCase().slice(0, 32)} ${TOKEN_A.slice(32)}>`, environment: "sandbox", deviceId: "d1", platform: "ios" });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ token: TOKEN_A, environment: "sandbox", bundleId: "zhc.polpo.ios", platform: "ios", deviceId: "d1" });
    await post(app, "/register-token", { token: TOKEN_B, environment: "production", deviceId: "d2", bundleId: "zhc.polpo.ios" });

    const status = await (await app.request("/status")).json();
    expect(status.data).toMatchObject({ configured: false, tokens: 2, active: 2, environments: { sandbox: 1, production: 1 }, bundleId: "zhc.polpo.ios" });
    expect(status.data.missing.length).toBeGreaterThan(0);

    expect((await (await post(app, "/unregister-token", { token: TOKEN_A })).json()).data.removed).toBe(true);
    expect((await (await post(app, "/unregister-token", { token: TOKEN_A })).json()).data.removed).toBe(false);
  });

  it("test: 503 without configuration, a per-device report with it", async () => {
    expect((await post(routes().app, "/test", {})).status).toBe(503);

    const { client, sent } = fakeClient((req) => (req.token === TOKEN_B ? { status: 410, reason: "Unregistered" } : {}));
    const { app } = routes({ client: () => client });
    expect((await post(app, "/test", {})).status).toBe(404); // nobody registered
    await post(app, "/register-token", { token: TOKEN_A, environment: "sandbox", deviceId: "d1" });
    await post(app, "/register-token", { token: TOKEN_B, environment: "production", deviceId: "d2" });

    const one = await (await post(app, "/test", { token: TOKEN_A, title: "Hi" })).json();
    expect(one.data).toMatchObject({ sent: 1, failed: 0, removed: 0 });
    expect(sent).toHaveLength(1);
    expect((sent[0].payload.aps as { alert: { title: string } }).alert.title).toBe("Hi");

    const all = await (await post(app, "/test", { event: "approval:requested", data: { requestId: "r1" } })).json();
    expect(all.data).toMatchObject({ sent: 1, failed: 1, removed: 1 });
    expect(all.data.results.every((r: { token: string }) => r.token.includes("…"))).toBe(true);
    expect((sent[1].payload.aps as { category: string }).category).toBe("approval");
    expect((await post(app, "/test", { token: TOKEN_B })).status).toBe(404); // pruned
  });

  it("stores Live Activity tokens from the native and the Expo app", async () => {
    const { app, expo, followed } = routes();
    const missingTask = await post(app, "/live-activity", { deviceId: "d1", kind: "update", token: "ab".repeat(40) });
    expect(missingTask.status).toBe(400);

    const native = await (await post(app, "/live-activity", { deviceId: "d1", kind: "update", activityId: "a1", taskId: "t1", token: "ab".repeat(40), environment: "sandbox" })).json();
    expect(native.data).toEqual({ kind: "update", deviceId: "d1", environment: "sandbox", bundleId: "zhc.polpo.ios", taskId: "t1", activityId: "a1" });
    // the Expo app's body (platform, no environment): its bundle, production
    const fromExpo = await (await post(expo, "/live-activity", { deviceId: "d2", platform: "ios", kind: "update", activityId: "a2", taskId: "t1", token: "cd".repeat(40) })).json();
    expect(fromExpo.data).toMatchObject({ bundleId: "zhc.polpo.sh", environment: "production" });
    const start = await post(expo, "/live-activity", { deviceId: "d2", platform: "ios", kind: "start", token: "ef".repeat(40) });
    expect(start.status).toBe(200);

    expect(followed).toEqual(["t1", "t1"]);
    const status = await (await app.request("/status")).json();
    expect(status.data.liveActivities).toEqual({ start: 1, update: 2, followedTasks: 1 });
  });
});

describe("changelog", () => {
  it("serves the UI's entries, newest first, with limit and since", async () => {
    const app = changelogRoutes();
    const res = await (await app.request("/?limit=3")).json();
    expect(res.ok).toBe(true);
    expect(res.data.total).toBe(CHANGELOG.length);
    expect(res.data.entries).toHaveLength(Math.min(3, CHANGELOG.length));
    expect(res.data.entries[0]).toEqual(changelogEntries()[0]);
    expect((await app.request("/?since=2026-13")).status).toBe(400);
  });

  it("sorts by date and keeps the written order inside a day", () => {
    const e = (id: string, date: string) => ({ id, date, kind: "new" as const, title: id, summary: id, body: id });
    const list = changelogEntries({}, [e("b", "2026-01-02"), e("a", "2026-01-03"), e("c", "2026-01-02")]);
    expect(list.map((x) => x.id)).toEqual(["a", "b", "c"]);
    expect(changelogEntries({ since: "2026-01-03" }, [e("b", "2026-01-02"), e("a", "2026-01-03")]).map((x) => x.id)).toEqual(["a"]);
  });
});
