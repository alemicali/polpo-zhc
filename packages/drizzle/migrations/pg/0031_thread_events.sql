CREATE TABLE "thread_events" (
	"id" text PRIMARY KEY NOT NULL,
	"thread_kind" text NOT NULL,
	"thread_id" text NOT NULL,
	"seq" integer NOT NULL,
	"ts" text NOT NULL,
	"source" text NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_thread_events_thread_seq" ON "thread_events" USING btree ("thread_kind","thread_id","seq");