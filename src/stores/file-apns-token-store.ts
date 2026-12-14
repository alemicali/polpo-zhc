import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type ApnsEnvironment = "sandbox" | "production";

/**
 * One native iOS app install registered for APNs. A (deviceId, bundleId) pair holds one token:
 * the same install registering a new token replaces the old one. Tokens disable themselves after
 * three consecutive delivery failures; APNs' "this token is dead" answers remove them outright.
 */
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

/**
 * A Live Activity push token. `update`: one per running activity (iOS rotates it; the newest for an
 * activity wins), looked up by the task it shows. `start`: the device's push-to-start token for the
 * app (one per device and bundle).
 */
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

const FAILURE_THRESHOLD = 3;

/** Atomic JSON file with one array, re-read on every call (several processes may share .polpo). */
class JsonArrayFile<T> {
  constructor(private filePath: string, private key: string, private valid: (v: unknown) => v is T) {}

  read(): T[] {
    if (!existsSync(this.filePath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf-8"));
      const list = parsed?.[this.key];
      return Array.isArray(list) ? list.filter(this.valid) : [];
    } catch {
      return [];
    }
  }

  write(rows: T[]): void {
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify({ [this.key]: rows }, null, 2), "utf-8");
    renameSync(tmp, this.filePath);
  }
}

/** APNs device tokens in `<polpoDir>/apns-tokens.json` (projects without a database). */
export class FileApnsTokenStore {
  private file: JsonArrayFile<ApnsTokenRecord>;

  constructor(polpoDir: string) {
    if (!existsSync(polpoDir)) mkdirSync(polpoDir, { recursive: true });
    this.file = new JsonArrayFile(join(polpoDir, "apns-tokens.json"), "tokens", isApnsTokenRecord);
  }

  saveToken(input: { token: string; environment: ApnsEnvironment; deviceId: string; bundleId: string }): ApnsTokenRecord {
    const now = new Date().toISOString();
    // the same install with a new token: the old one is dead
    const rows = this.file.read().filter((r) => r.token === input.token || r.deviceId !== input.deviceId || r.bundleId !== input.bundleId);
    const existing = rows.find((r) => r.token === input.token);
    if (existing) {
      Object.assign(existing, { lastSeenAt: now, failureCount: 0, disabled: false, environment: input.environment, deviceId: input.deviceId, bundleId: input.bundleId });
      this.file.write(rows);
      return existing;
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
    rows.push(record);
    this.file.write(rows);
    return record;
  }

  removeToken(token: string): boolean {
    const rows = this.file.read();
    const next = rows.filter((r) => r.token !== token);
    if (next.length === rows.length) return false;
    this.file.write(next);
    return true;
  }

  removeByDevice(deviceId: string): number {
    const rows = this.file.read();
    const next = rows.filter((r) => r.deviceId !== deviceId);
    if (next.length !== rows.length) this.file.write(next);
    return rows.length - next.length;
  }

  listAll(): ApnsTokenRecord[] {
    return this.file.read();
  }

  listActive(): ApnsTokenRecord[] {
    return this.listAll().filter((r) => !r.disabled);
  }

  count(): number {
    return this.listAll().length;
  }

  countActive(): number {
    return this.listActive().length;
  }

  markFailed(token: string): void {
    const rows = this.file.read();
    const record = rows.find((r) => r.token === token);
    if (!record) return;
    record.failureCount = (record.failureCount ?? 0) + 1;
    if (record.failureCount >= FAILURE_THRESHOLD) record.disabled = true;
    this.file.write(rows);
  }

  markSuccess(token: string): void {
    const rows = this.file.read();
    const record = rows.find((r) => r.token === token);
    if (!record) return;
    record.failureCount = 0;
    record.disabled = false;
    record.lastSeenAt = new Date().toISOString();
    this.file.write(rows);
  }
}

/** Live Activity tokens in `<polpoDir>/live-activity-tokens.json` (projects without a database). */
export class FileLiveActivityTokenStore {
  private file: JsonArrayFile<LiveActivityTokenRecord>;

  constructor(polpoDir: string) {
    if (!existsSync(polpoDir)) mkdirSync(polpoDir, { recursive: true });
    this.file = new JsonArrayFile(join(polpoDir, "live-activity-tokens.json"), "tokens", isLiveActivityTokenRecord);
  }

  save(input: {
    kind: "start" | "update"; token: string; deviceId: string; bundleId: string;
    environment: ApnsEnvironment; activityId?: string; taskId?: string;
  }): LiveActivityTokenRecord {
    const now = new Date().toISOString();
    const replaced = (r: LiveActivityTokenRecord) => r.token !== input.token && (input.kind === "start"
      ? r.kind === "start" && r.deviceId === input.deviceId && r.bundleId === input.bundleId
      : !!input.activityId && r.kind === "update" && r.activityId === input.activityId);
    const rows = this.file.read().filter((r) => !replaced(r));
    const existing = rows.find((r) => r.token === input.token);
    const record: LiveActivityTokenRecord = {
      token: input.token,
      kind: input.kind,
      deviceId: input.deviceId,
      bundleId: input.bundleId,
      environment: input.environment,
      ...(input.kind === "update" && input.activityId ? { activityId: input.activityId } : {}),
      ...(input.kind === "update" && input.taskId ? { taskId: input.taskId } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.file.write([...rows.filter((r) => r.token !== input.token), record]);
    return record;
  }

  listForTask(taskId: string): LiveActivityTokenRecord[] {
    return this.file.read().filter((r) => r.kind === "update" && r.taskId === taskId);
  }

  listStart(): LiveActivityTokenRecord[] {
    return this.file.read().filter((r) => r.kind === "start");
  }

  listAll(): LiveActivityTokenRecord[] {
    return this.file.read();
  }

  removeToken(token: string): boolean {
    const rows = this.file.read();
    const next = rows.filter((r) => r.token !== token);
    if (next.length === rows.length) return false;
    this.file.write(next);
    return true;
  }

  removeForTask(taskId: string): number {
    const rows = this.file.read();
    const next = rows.filter((r) => !(r.kind === "update" && r.taskId === taskId));
    if (next.length !== rows.length) this.file.write(next);
    return rows.length - next.length;
  }

  followedTaskIds(): string[] {
    return [...new Set(this.file.read().filter((r) => r.kind === "update" && r.taskId).map((r) => r.taskId as string))];
  }
}

function isApnsTokenRecord(value: unknown): value is ApnsTokenRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.token === "string"
    && (r.environment === "sandbox" || r.environment === "production")
    && typeof r.bundleId === "string"
    && typeof r.deviceId === "string"
    && typeof r.createdAt === "string"
    && typeof r.lastSeenAt === "string";
}

function isLiveActivityTokenRecord(value: unknown): value is LiveActivityTokenRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.token === "string"
    && (r.kind === "start" || r.kind === "update")
    && (r.environment === "sandbox" || r.environment === "production")
    && typeof r.bundleId === "string"
    && typeof r.deviceId === "string"
    && typeof r.updatedAt === "string";
}
