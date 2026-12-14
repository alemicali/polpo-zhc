import type { NotificationChannel, Notification } from "../types.js";
import type { ExpoTokenStoreLike } from "../../stores/notification-device-stores.js";
import type { ExpoPushChannel } from "./expo-push.js";
import type { ApnsPushChannel } from "./apns-push.js";

/**
 * The "Mobile app" channel (config type `expo-push`): the Expo push to the Expo app's devices and,
 * when APNs is configured and a native iOS app registered, APNs to those devices too. Rules and
 * gates keep naming the same channel.
 *
 * Without APNs (not configured, or no native device) it is exactly the Expo push. With both, it
 * succeeds when either side delivered and throws only when both failed.
 */
export class MobilePushChannel implements NotificationChannel {
  readonly type = "expo-push";

  constructor(
    private expo: ExpoPushChannel,
    private expoStore: ExpoTokenStoreLike,
    private apns: ApnsPushChannel,
  ) {}

  async send(notification: Notification): Promise<void> {
    const [expoDevices, apnsReady] = await Promise.all([
      Promise.resolve(this.expoStore.countActive()),
      this.apns.ready().catch(() => false),
    ]);
    if (!apnsReady) return this.expo.send(notification);
    if (expoDevices === 0) return this.apns.send(notification);

    const results = await Promise.allSettled([this.expo.send(notification), this.apns.send(notification)]);
    const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : []));
    if (errors.length === results.length) throw new Error(`Mobile push failed: ${errors.join("; ")}`);
  }

  async test(): Promise<boolean> {
    if (await this.apns.ready().catch(() => false)) return true;
    return this.expo.test();
  }

  async sendTest(): Promise<void> {
    if (!(await this.apns.ready().catch(() => false))) return this.expo.sendTest();
    await this.send({
      id: "expo-push-test",
      channel: "expo-push",
      title: "Polpo push test",
      body: "Push notifications are working for this device.",
      severity: "info",
      sourceEvent: "notification:test",
      sourceData: { test: true },
      ruleId: "expo-push-test",
      timestamp: new Date().toISOString(),
    });
  }
}
