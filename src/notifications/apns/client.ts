/**
 * Apple Push Notification service: HTTP/2 to api.push.apple.com (api.sandbox.push.apple.com for
 * development builds) with token-based auth — an ES256 JWT signed with the team's .p8 key, reused
 * for ~50 minutes (Apple rejects tokens older than an hour and throttles refreshing more often
 * than every 20 minutes). node:http2 and node:crypto only.
 *
 * Configuration: APNS_KEY_PATH (or APNS_KEY, the PEM itself), APNS_KEY_ID, APNS_TEAM_ID,
 * APNS_BUNDLE_ID (default zhc.polpo.ios) and APNS_EXPO_BUNDLE_ID (default zhc.polpo.sh), or the
 * same keys under settings.apns; the environment wins. See docs/mobile-push.md.
 */
import { createPrivateKey, createHash, sign, type KeyObject } from "node:crypto";
import { connect, constants as h2, type ClientHttp2Session } from "node:http2";
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ApnsSettings } from "../../core/types.js";
import type { ApnsEnvironment } from "../../stores/file-apns-token-store.js";

export type { ApnsEnvironment };

export const DEFAULT_APNS_BUNDLE_ID = "zhc.polpo.ios";
export const DEFAULT_EXPO_BUNDLE_ID = "zhc.polpo.sh";

export const APNS_ORIGINS: Record<ApnsEnvironment, string> = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};

/** Reuse the provider token this long (Apple: valid ≤ 60 min, refresh no more than every 20). */
const JWT_TTL_MS = 50 * 60_000;
/** A single request gives up after this long. */
const REQUEST_TIMEOUT_MS = 15_000;
/** Idle HTTP/2 connections are closed after this long. */
const SESSION_IDLE_MS = 5 * 60_000;

export interface ApnsConfig {
  /** PEM of the .p8 key (never logged or returned). */
  keyPem: string;
  keyId: string;
  teamId: string;
  /** The native app's bundle id: the topic of its alerts. */
  bundleId: string;
  /** The Expo app's bundle id: the topic of its Live Activity tokens. */
  expoBundleId: string;
}

export interface ApnsConfigStatus {
  /** Set when everything needed to send is there. */
  config?: ApnsConfig;
  /** Which values are missing or unusable (env var names), empty when configured. */
  missing: string[];
  bundleId: string;
  expoBundleId: string;
  keyId?: string;
  teamId?: string;
  /** Where the key comes from: "APNS_KEY", "APNS_KEY_PATH" or "settings.apns.keyPath". */
  keySource?: string;
}

const clean = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/**
 * The APNs configuration from the environment and settings.apns (environment first). Reads the
 * key file; a missing or unreadable key is reported in `missing`, never thrown.
 */
export function resolveApnsConfig(settings?: ApnsSettings, polpoDir?: string, env: NodeJS.ProcessEnv = process.env): ApnsConfigStatus {
  const keyId = clean(env.APNS_KEY_ID) ?? clean(settings?.keyId);
  const teamId = clean(env.APNS_TEAM_ID) ?? clean(settings?.teamId);
  const bundleId = clean(env.APNS_BUNDLE_ID) ?? clean(settings?.bundleId) ?? DEFAULT_APNS_BUNDLE_ID;
  const expoBundleId = clean(env.APNS_EXPO_BUNDLE_ID) ?? clean(settings?.expoBundleId) ?? DEFAULT_EXPO_BUNDLE_ID;
  const missing: string[] = [];

  let keyPem: string | undefined;
  let keySource: string | undefined;
  const inline = clean(env.APNS_KEY);
  const path = clean(env.APNS_KEY_PATH) ?? clean(settings?.keyPath);
  if (inline) {
    keyPem = inline.replace(/\\n/g, "\n");
    keySource = "APNS_KEY";
  } else if (path) {
    keySource = clean(env.APNS_KEY_PATH) ? "APNS_KEY_PATH" : "settings.apns.keyPath";
    const full = isAbsolute(path) ? path : resolve(polpoDir ?? process.cwd(), path);
    try {
      keyPem = readFileSync(full, "utf8");
    } catch {
      missing.push(`${keySource} (unreadable)`);
    }
  } else {
    missing.push("APNS_KEY_PATH");
  }
  if (keyPem) {
    try {
      createPrivateKey(keyPem);
    } catch {
      missing.push(`${keySource} (not a valid .p8 key)`);
      keyPem = undefined;
    }
  }
  if (!keyId) missing.push("APNS_KEY_ID");
  if (!teamId) missing.push("APNS_TEAM_ID");

  const status: ApnsConfigStatus = { missing, bundleId, expoBundleId, keyId, teamId, keySource };
  if (keyPem && keyId && teamId) status.config = { keyPem, keyId, teamId, bundleId, expoBundleId };
  return status;
}

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString("base64url");

/**
 * The provider authentication token: a JWT signed ES256 with the .p8 key,
 * header `{ alg: "ES256", kid }`, claims `{ iss: teamId, iat }`.
 */
export function signApnsJwt(opts: { key: string | KeyObject; keyId: string; teamId: string; issuedAt?: number }): string {
  const key = typeof opts.key === "string" ? createPrivateKey(opts.key) : opts.key;
  const iat = opts.issuedAt ?? Math.floor(Date.now() / 1000);
  const input = `${b64url(JSON.stringify({ alg: "ES256", kid: opts.keyId }))}.${b64url(JSON.stringify({ iss: opts.teamId, iat }))}`;
  // JWS wants the raw r||s signature, not DER
  const signature = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return `${input}.${b64url(signature)}`;
}

export type ApnsPushType = "alert" | "background" | "liveactivity";

export interface ApnsRequest {
  token: string;
  environment: ApnsEnvironment;
  /** apns-topic: the bundle id, `<bundle>.push-type.liveactivity` for Live Activities. */
  topic: string;
  pushType: ApnsPushType;
  /** 10 = now, 5 = power-friendly (iOS budgets priority 10 for Live Activities). */
  priority: 5 | 10;
  payload: Record<string, unknown>;
  /** apns-expiration (seconds since 1970); 0 = deliver once or drop. */
  expiration?: number;
  /** apns-collapse-id: newer pushes with the same id replace older ones on the device. */
  collapseId?: string;
}

export interface ApnsResult {
  token: string;
  status: number;
  ok: boolean;
  /** APNs' reason ("BadDeviceToken", "Unregistered", …) when not ok. */
  reason?: string;
  apnsId?: string;
  /** The token will never work again (remove it). */
  dead: boolean;
}

/** One HTTP/2 POST; swappable so tests can stand in for Apple. */
export type ApnsTransport = (req: { origin: string; path: string; headers: Record<string, string>; body: string }) =>
  Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>;

/** Answers that mean the device token is gone for good. */
export function isDeadTokenResponse(status: number, reason?: string): boolean {
  if (status === 410) return true; // Unregistered / ExpiredToken
  return status === 400 && (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic");
}

/** HTTP/2 transport with one kept-alive connection per origin. */
export class Http2Transport {
  private sessions = new Map<string, ClientHttp2Session>();
  /** Requests in flight per session: the session keeps the process alive only while it has some. */
  private inFlight = new WeakMap<ClientHttp2Session, number>();

  private hold(s: ClientHttp2Session, delta: 1 | -1): void {
    const n = Math.max(0, (this.inFlight.get(s) ?? 0) + delta);
    this.inFlight.set(s, n);
    if (s.destroyed) return;
    if (n > 0) s.ref();
    else s.unref();
  }

  private session(origin: string): ClientHttp2Session {
    const open = this.sessions.get(origin);
    if (open && !open.closed && !open.destroyed) return open;
    const s = connect(origin);
    const drop = () => { if (this.sessions.get(origin) === s) this.sessions.delete(origin); };
    s.on("error", drop);
    s.on("close", drop);
    s.on("goaway", () => { drop(); s.close(); });
    s.setTimeout(SESSION_IDLE_MS, () => { drop(); s.close(); });
    s.unref();
    this.sessions.set(origin, s);
    return s;
  }

  readonly send: ApnsTransport = ({ origin, path, headers, body }) => new Promise((done, fail) => {
    let req: ReturnType<ClientHttp2Session["request"]>;
    let session: ClientHttp2Session;
    try {
      session = this.session(origin);
      req = session.request({
        [h2.HTTP2_HEADER_METHOD]: "POST",
        [h2.HTTP2_HEADER_PATH]: path,
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)),
        ...headers,
      });
    } catch (err) {
      fail(err);
      return;
    }
    this.hold(session, 1);
    let settled = false;
    const release = () => { if (!settled) { settled = true; this.hold(session, -1); } };
    let status = 0;
    let resHeaders: Record<string, string | string[] | undefined> = {};
    const chunks: string[] = [];
    req.setEncoding("utf8");
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.close(h2.NGHTTP2_CANCEL);
      release();
      fail(new Error("APNs request timed out"));
    });
    req.on("response", (h) => {
      status = Number(h[h2.HTTP2_HEADER_STATUS]) || 0;
      resHeaders = h as Record<string, string | string[] | undefined>;
    });
    req.on("data", (c: string) => chunks.push(c));
    req.on("end", () => { release(); done({ status, headers: resHeaders, body: chunks.join("") }); });
    req.on("error", (err) => { release(); fail(err); });
    req.on("close", release);
    req.end(body);
  });

  close(): void {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
}

export interface ApnsClientOptions {
  transport?: ApnsTransport;
  /** Override the hosts (tests). */
  origins?: Partial<Record<ApnsEnvironment, string>>;
  /** Clock in ms (tests). */
  now?: () => number;
}

/** Sends to APNs with a cached provider token; one instance per key (see apnsClientFor). */
export class ApnsClient {
  readonly config: ApnsConfig;
  private key: KeyObject;
  private transport: ApnsTransport;
  private ownTransport?: Http2Transport;
  private origins: Record<ApnsEnvironment, string>;
  private now: () => number;
  private jwt?: { token: string; at: number };

  constructor(config: ApnsConfig, opts: ApnsClientOptions = {}) {
    this.config = config;
    this.key = createPrivateKey(config.keyPem);
    if (opts.transport) {
      this.transport = opts.transport;
    } else {
      this.ownTransport = new Http2Transport();
      this.transport = this.ownTransport.send;
    }
    this.origins = { ...APNS_ORIGINS, ...opts.origins };
    this.now = opts.now ?? Date.now;
  }

  /** The current provider token, signed again after ~50 minutes (or when `fresh`). */
  providerToken(fresh = false): string {
    const now = this.now();
    if (!fresh && this.jwt && now - this.jwt.at < JWT_TTL_MS) return this.jwt.token;
    const token = signApnsJwt({ key: this.key, keyId: this.config.keyId, teamId: this.config.teamId, issuedAt: Math.floor(now / 1000) });
    this.jwt = { token, at: now };
    return token;
  }

  async send(req: ApnsRequest): Promise<ApnsResult> {
    const body = JSON.stringify(req.payload);
    const attempt = async (fresh: boolean) => {
      const headers: Record<string, string> = {
        authorization: `bearer ${this.providerToken(fresh)}`,
        "apns-topic": req.topic,
        "apns-push-type": req.pushType,
        "apns-priority": String(req.priority),
      };
      if (req.expiration !== undefined) headers["apns-expiration"] = String(req.expiration);
      if (req.collapseId) headers["apns-collapse-id"] = req.collapseId.slice(0, 64);
      return this.transport({ origin: this.origins[req.environment], path: `/3/device/${req.token}`, headers, body });
    };

    let res = await attempt(false);
    let reason = parseReason(res.body);
    // the provider token expired or was refused: sign a new one and try once more
    if (res.status === 403 && (reason === "ExpiredProviderToken" || reason === "InvalidProviderToken")) {
      res = await attempt(true);
      reason = parseReason(res.body);
    }
    const apnsId = typeof res.headers["apns-id"] === "string" ? res.headers["apns-id"] : undefined;
    const ok = res.status === 200;
    return {
      token: req.token,
      status: res.status,
      ok,
      ...(ok ? {} : { reason: reason ?? `HTTP ${res.status}` }),
      ...(apnsId ? { apnsId } : {}),
      dead: !ok && isDeadTokenResponse(res.status, reason),
    };
  }

  close(): void {
    this.ownTransport?.close();
  }
}

function parseReason(body: string): string | undefined {
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body) as { reason?: unknown };
    return typeof parsed.reason === "string" ? parsed.reason : undefined;
  } catch {
    return undefined;
  }
}

const clients = new Map<string, ApnsClient>();

/**
 * The shared client for this configuration (connections and provider token are reused), or
 * undefined when APNs is not configured.
 */
export function apnsClientFor(settings?: ApnsSettings, polpoDir?: string): ApnsClient | undefined {
  const { config } = resolveApnsConfig(settings, polpoDir);
  if (!config) return undefined;
  const id = createHash("sha256").update(`${config.keyId}\n${config.teamId}\n${config.bundleId}\n${config.expoBundleId}\n${config.keyPem}`).digest("hex");
  let client = clients.get(id);
  if (!client) {
    client = new ApnsClient(config);
    clients.set(id, client);
  }
  return client;
}

/** Shorten a device token for logs and API answers ("a1b2c3…f9e8"). */
export const maskToken = (token: string) => (token.length > 12 ? `${token.slice(0, 6)}…${token.slice(-4)}` : token);
