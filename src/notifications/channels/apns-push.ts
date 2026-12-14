import type { NotificationChannel, Notification } from "../types.js";
import type { ApnsTokenStoreLike, ApnsTokenRecord } from "../../stores/notification-device-stores.js";
import type { PushHints } from "../push-payload.js";
import { apnsAlertPayload } from "../apns/payload.js";
import { maskToken, type ApnsClient, type ApnsResult } from "../apns/client.js";
import type { PushHintsResolver } from "./expo-push.js";

/** What one delivery round did, per token (tokens masked). */
export interface ApnsDeliveryReport {
  sent: number;
  failed: number;
  /** Tokens APNs called dead (410, BadDeviceToken, DeviceTokenNotForTopic), removed from the store. */
  removed: number;
  results: Array<{ token: string; deviceId: string; environment: string; status: number; ok: boolean; reason?: string }>;
}

/** Alerts expire after a day if the phone stays unreachable. */
const ALERT_EXPIRATION_S = 24 * 60 * 60;

/**
 * Native iOS push through APNs: fans a notification out to every active APNs token (one per
 * installed app). Same contract as the Expo push (link, category, badge, choices), mapped to APNs
 * (see apns/payload.ts).
 *
 * Failure handling: a dead token (410 / BadDeviceToken / DeviceTokenNotForTopic) is removed; any
 * other error counts a failure, three in a row disable the token. Throws only when nothing at all
 * was delivered.
 */
export class ApnsPushChannel implements NotificationChannel {
  readonly type = "apns";

  constructor(
    private store: ApnsTokenStoreLike,
    /** The client, or undefined when APNs is not configured (read on every send: config can change). */
    private client: () => ApnsClient | undefined,
    private opts: { hints?: PushHintsResolver } = {},
  ) {}

  /** Configured and at least one active device. */
  async ready(): Promise<boolean> {
    return !!this.client() && (await this.store.countActive()) > 0;
  }

  async send(notification: Notification): Promise<void> {
    const report = await this.deliver(notification);
    if (report.sent === 0) {
      const first = report.results.find((r) => !r.ok);
      throw new Error(first ? `APNs delivery failed: ${first.reason ?? `HTTP ${first.status}`}` : "APNs delivery failed for all tokens");
    }
  }

  /**
   * Send to every active token, or only to `only` (tokens). Returns what happened per token
   * instead of throwing on per-device failures.
   */
  async deliver(notification: Notification, only?: string[]): Promise<ApnsDeliveryReport> {
    const client = this.client();
    if (!client) throw new Error("APNs is not configured: set APNS_KEY_PATH, APNS_KEY_ID and APNS_TEAM_ID (see docs/mobile-push.md).");
    let tokens = await this.store.listActive();
    if (only) tokens = tokens.filter((t) => only.includes(t.token));
    if (tokens.length === 0) {
      throw new Error("No APNs device tokens registered. Register a device via POST /api/v1/apns/register-token first.");
    }

    let hints: PushHints | undefined;
    try {
      hints = await this.opts.hints?.(notification);
    } catch {
      hints = undefined; // a push without buttons or badge still goes out
    }
    const payload = apnsAlertPayload(notification, hints);
    const expiration = Math.floor(Date.now() / 1000) + ALERT_EXPIRATION_S;

    const report: ApnsDeliveryReport = { sent: 0, failed: 0, removed: 0, results: [] };
    await Promise.all(tokens.map(async (t: ApnsTokenRecord) => {
      let result: ApnsResult;
      try {
        result = await client.send({
          token: t.token,
          environment: t.environment,
          topic: t.bundleId,
          pushType: "alert",
          priority: 10,
          payload,
          expiration,
        });
      } catch (err) {
        // network trouble: not the token's fault, nothing is marked
        report.failed++;
        report.results.push({ token: maskToken(t.token), deviceId: t.deviceId, environment: t.environment, status: 0, ok: false, reason: err instanceof Error ? err.message : String(err) });
        return;
      }
      report.results.push({ token: maskToken(t.token), deviceId: t.deviceId, environment: t.environment, status: result.status, ok: result.ok, ...(result.reason ? { reason: result.reason } : {}) });
      if (result.ok) {
        report.sent++;
        await this.store.markSuccess(t.token);
      } else if (result.dead) {
        report.failed++;
        report.removed++;
        await this.store.removeToken(t.token);
      } else {
        report.failed++;
        await this.store.markFailed(t.token);
      }
    }));
    return report;
  }

  async test(): Promise<boolean> {
    if (!this.client()) throw new Error("APNs is not configured.");
    if ((await this.store.countActive()) === 0) throw new Error("No active APNs device tokens registered.");
    return true;
  }
}
