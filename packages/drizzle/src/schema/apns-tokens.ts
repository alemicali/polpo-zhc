import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";
import {
  pgTable,
  text as pgText,
  integer as pgInteger,
  boolean as pgBoolean,
  index as pgIndex,
} from "drizzle-orm/pg-core";

/**
 * Native iOS push (APNs) — mirrors FileApnsTokenStore and FileLiveActivityTokenStore.
 *
 * `apns_tokens`: one device token per installed app (deviceId + bundleId), with the APNs
 * environment it was issued for (a development build's token only works on the sandbox host).
 *
 * `live_activity_tokens`: Live Activity push tokens. `kind = "update"` is one token per running
 * activity (keyed by activity, looked up by task); `kind = "start"` is the device's push-to-start
 * token (one per device and app).
 */

// ── SQLite schema ──────────────────────────────────────────────────────

export const apnsTokensSqlite = sqliteTable("apns_tokens", {
  token: text("token").primaryKey(),
  environment: text("environment").notNull(),
  bundleId: text("bundle_id").notNull(),
  deviceId: text("device_id").notNull(),
  platform: text("platform").notNull(),
  createdAt: text("created_at").notNull(),
  lastSeenAt: text("last_seen_at").notNull(),
  failureCount: integer("failure_count").notNull().default(0),
  disabled: integer("disabled", { mode: "boolean" }).notNull().default(false),
}, (table) => [
  index("idx_apns_tokens_device_id").on(table.deviceId),
]);

export const liveActivityTokensSqlite = sqliteTable("live_activity_tokens", {
  token: text("token").primaryKey(),
  kind: text("kind").notNull(),
  deviceId: text("device_id").notNull(),
  bundleId: text("bundle_id").notNull(),
  environment: text("environment").notNull(),
  activityId: text("activity_id"),
  taskId: text("task_id"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [
  index("idx_live_activity_tokens_task_id").on(table.taskId),
  index("idx_live_activity_tokens_device_id").on(table.deviceId),
]);

// ── PostgreSQL schema ──────────────────────────────────────────────────

export const apnsTokensPg = pgTable("apns_tokens", {
  token: pgText("token").primaryKey(),
  environment: pgText("environment").notNull(),
  bundleId: pgText("bundle_id").notNull(),
  deviceId: pgText("device_id").notNull(),
  platform: pgText("platform").notNull(),
  createdAt: pgText("created_at").notNull(),
  lastSeenAt: pgText("last_seen_at").notNull(),
  failureCount: pgInteger("failure_count").notNull().default(0),
  disabled: pgBoolean("disabled").notNull().default(false),
}, (table) => [
  pgIndex("idx_pg_apns_tokens_device_id").on(table.deviceId),
]);

export const liveActivityTokensPg = pgTable("live_activity_tokens", {
  token: pgText("token").primaryKey(),
  kind: pgText("kind").notNull(),
  deviceId: pgText("device_id").notNull(),
  bundleId: pgText("bundle_id").notNull(),
  environment: pgText("environment").notNull(),
  activityId: pgText("activity_id"),
  taskId: pgText("task_id"),
  createdAt: pgText("created_at").notNull(),
  updatedAt: pgText("updated_at").notNull(),
}, (table) => [
  pgIndex("idx_pg_live_activity_tokens_task_id").on(table.taskId),
  pgIndex("idx_pg_live_activity_tokens_device_id").on(table.deviceId),
]);
