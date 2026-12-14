import { and, eq, ne } from "drizzle-orm";
import { type Dialect, affectedRows } from "../utils.js";

export type ApnsEnvironment = "sandbox" | "production";

/** One native iOS app install registered for APNs. */
export interface ApnsTokenRecord {
  token: string;
  environment: ApnsEnvironment;
  bundleId: string;
  deviceId: string;
  platform: "ios";
  createdAt: string;
  lastSeenAt: string;
  failureCount: number;
  disabled: boolean;
}

/** A Live Activity push token: per running activity ("update") or the device's push-to-start ("start"). */
export interface LiveActivityTokenRecord {
  token: string;
  kind: "start" | "update";
  deviceId: string;
  bundleId: string;
  environment: ApnsEnvironment;
  activityId?: string;
  taskId?: string;
  createdAt: string;
  updatedAt: string;
}

type AnyTable = any;

const FAILURE_THRESHOLD = 3;

const env = (v: unknown): ApnsEnvironment => (v === "sandbox" ? "sandbox" : "production");

/**
 * Drizzle implementation of the APNs device token store (same semantics as FileApnsTokenStore):
 * one token per (deviceId, bundleId) — a new token from the same install replaces the old one.
 */
export class DrizzleApnsTokenStore {
  constructor(
    private db: any,
    private tokens: AnyTable,
    private dialect: Dialect,
  ) {}

  private rowToRecord(row: any): ApnsTokenRecord {
    return {
      token: row.token,
      environment: env(row.environment),
      bundleId: row.bundleId,
      deviceId: row.deviceId,
      platform: "ios",
      createdAt: row.createdAt,
      lastSeenAt: row.lastSeenAt,
      failureCount: row.failureCount ?? 0,
      disabled: row.disabled === true || row.disabled === 1,
    };
  }

  async saveToken(input: { token: string; environment: ApnsEnvironment; deviceId: string; bundleId: string }): Promise<ApnsTokenRecord> {
    const now = new Date().toISOString();
    // the same install registering a new token: the old one is dead
    await this.db.delete(this.tokens).where(and(
      eq(this.tokens.deviceId, input.deviceId),
      eq(this.tokens.bundleId, input.bundleId),
      ne(this.tokens.token, input.token),
    ));
    const existing: any[] = await this.db.select().from(this.tokens).where(eq(this.tokens.token, input.token));
    if (existing.length > 0) {
      const patch = { lastSeenAt: now, failureCount: 0, disabled: false, environment: input.environment, deviceId: input.deviceId, bundleId: input.bundleId };
      await this.db.update(this.tokens).set(patch).where(eq(this.tokens.token, input.token));
      return this.rowToRecord({ ...existing[0], ...patch });
    }
    const record: ApnsTokenRecord = {
      token: input.token,
      environment: input.environment,
      bundleId: input.bundleId,
      deviceId: input.deviceId,
      platform: "ios",
      createdAt: now,
      lastSeenAt: now,
      failureCount: 0,
      disabled: false,
    };
    await this.db.insert(this.tokens).values(record);
    return record;
  }

  async removeToken(token: string): Promise<boolean> {
    const result: any = await this.db.delete(this.tokens).where(eq(this.tokens.token, token));
    return affectedRows(result) > 0;
  }

  async removeByDevice(deviceId: string): Promise<number> {
    const result: any = await this.db.delete(this.tokens).where(eq(this.tokens.deviceId, deviceId));
    return affectedRows(result);
  }

  async listAll(): Promise<ApnsTokenRecord[]> {
    const rows: any[] = await this.db.select().from(this.tokens);
    return rows.map((r) => this.rowToRecord(r));
  }

  async listActive(): Promise<ApnsTokenRecord[]> {
    return (await this.listAll()).filter((r) => !r.disabled);
  }

  async count(): Promise<number> {
    return (await this.listAll()).length;
  }

  async countActive(): Promise<number> {
    return (await this.listActive()).length;
  }

  async markFailed(token: string): Promise<void> {
    const rows: any[] = await this.db.select().from(this.tokens).where(eq(this.tokens.token, token));
    if (rows.length === 0) return;
    const next = (rows[0].failureCount ?? 0) + 1;
    await this.db.update(this.tokens)
      .set({ failureCount: next, disabled: next >= FAILURE_THRESHOLD })
      .where(eq(this.tokens.token, token));
  }

  async markSuccess(token: string): Promise<void> {
    await this.db.update(this.tokens)
      .set({ failureCount: 0, disabled: false, lastSeenAt: new Date().toISOString() })
      .where(eq(this.tokens.token, token));
  }
}

/**
 * Drizzle implementation of the Live Activity token store (same semantics as
 * FileLiveActivityTokenStore): an "update" token replaces the previous token of the same activity
 * (tokens rotate), a "start" token replaces the device's previous push-to-start token for the app.
 */
export class DrizzleLiveActivityTokenStore {
  constructor(
    private db: any,
    private tokens: AnyTable,
    private dialect: Dialect,
  ) {}

  private rowToRecord(row: any): LiveActivityTokenRecord {
    return {
      token: row.token,
      kind: row.kind === "start" ? "start" : "update",
      deviceId: row.deviceId,
      bundleId: row.bundleId,
      environment: env(row.environment),
      ...(row.activityId ? { activityId: row.activityId } : {}),
      ...(row.taskId ? { taskId: row.taskId } : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async save(input: {
    kind: "start" | "update"; token: string; deviceId: string; bundleId: string;
    environment: ApnsEnvironment; activityId?: string; taskId?: string;
  }): Promise<LiveActivityTokenRecord> {
    const now = new Date().toISOString();
    const t = this.tokens;
    if (input.kind === "start") {
      await this.db.delete(t).where(and(eq(t.kind, "start"), eq(t.deviceId, input.deviceId), eq(t.bundleId, input.bundleId), ne(t.token, input.token)));
    } else if (input.activityId) {
      await this.db.delete(t).where(and(eq(t.kind, "update"), eq(t.activityId, input.activityId), ne(t.token, input.token)));
    }
    const existing: any[] = await this.db.select().from(t).where(eq(t.token, input.token));
    const values = {
      kind: input.kind,
      deviceId: input.deviceId,
      bundleId: input.bundleId,
      environment: input.environment,
      activityId: input.kind === "update" ? input.activityId ?? null : null,
      taskId: input.kind === "update" ? input.taskId ?? null : null,
      updatedAt: now,
    };
    if (existing.length > 0) {
      await this.db.update(t).set(values).where(eq(t.token, input.token));
      return this.rowToRecord({ ...existing[0], ...values });
    }
    await this.db.insert(t).values({ token: input.token, createdAt: now, ...values });
    return this.rowToRecord({ token: input.token, createdAt: now, ...values });
  }

  async listForTask(taskId: string): Promise<LiveActivityTokenRecord[]> {
    const rows: any[] = await this.db.select().from(this.tokens)
      .where(and(eq(this.tokens.kind, "update"), eq(this.tokens.taskId, taskId)));
    return rows.map((r) => this.rowToRecord(r));
  }

  async listStart(): Promise<LiveActivityTokenRecord[]> {
    const rows: any[] = await this.db.select().from(this.tokens).where(eq(this.tokens.kind, "start"));
    return rows.map((r) => this.rowToRecord(r));
  }

  async listAll(): Promise<LiveActivityTokenRecord[]> {
    const rows: any[] = await this.db.select().from(this.tokens);
    return rows.map((r) => this.rowToRecord(r));
  }

  async removeToken(token: string): Promise<boolean> {
    const result: any = await this.db.delete(this.tokens).where(eq(this.tokens.token, token));
    return affectedRows(result) > 0;
  }

  async removeForTask(taskId: string): Promise<number> {
    const result: any = await this.db.delete(this.tokens)
      .where(and(eq(this.tokens.kind, "update"), eq(this.tokens.taskId, taskId)));
    return affectedRows(result);
  }

  /** Task ids with at least one update token (the tasks someone follows live). */
  async followedTaskIds(): Promise<string[]> {
    const rows = await this.listAll();
    return [...new Set(rows.filter((r) => r.kind === "update" && r.taskId).map((r) => r.taskId as string))];
  }
}
