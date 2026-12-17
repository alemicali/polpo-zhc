import { sqliteTable, text, integer, uniqueIndex } from "drizzle-orm/sqlite-core";
import { pgTable, text as pgText, integer as pgInteger, jsonb, uniqueIndex as pgUniqueIndex } from "drizzle-orm/pg-core";

// ── Thread state events (docs/autonomy.md §8): one row per event, per chat session or task ──

export const threadEventsSqlite = sqliteTable("thread_events", {
  id: text("id").primaryKey(),
  threadKind: text("thread_kind").notNull(),
  threadId: text("thread_id").notNull(),
  seq: integer("seq").notNull(),
  ts: text("ts").notNull(),
  source: text("source").notNull(),
  type: text("type").notNull(),
  payload: text("payload").notNull(), // JSON
}, (table) => [
  uniqueIndex("idx_thread_events_thread_seq").on(table.threadKind, table.threadId, table.seq),
]);

export const threadEventsPg = pgTable("thread_events", {
  id: pgText("id").primaryKey(),
  threadKind: pgText("thread_kind").notNull(),
  threadId: pgText("thread_id").notNull(),
  seq: pgInteger("seq").notNull(),
  ts: pgText("ts").notNull(),
  source: pgText("source").notNull(),
  type: pgText("type").notNull(),
  payload: jsonb("payload").notNull(),
}, (table) => [
  pgUniqueIndex("idx_thread_events_thread_seq").on(table.threadKind, table.threadId, table.seq),
]);
