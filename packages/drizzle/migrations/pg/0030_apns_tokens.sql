CREATE TABLE "apns_tokens" (
	"token" text PRIMARY KEY NOT NULL,
	"environment" text NOT NULL,
	"bundle_id" text NOT NULL,
	"device_id" text NOT NULL,
	"platform" text NOT NULL,
	"created_at" text NOT NULL,
	"last_seen_at" text NOT NULL,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"disabled" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "live_activity_tokens" (
	"token" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"device_id" text NOT NULL,
	"bundle_id" text NOT NULL,
	"environment" text NOT NULL,
	"activity_id" text,
	"task_id" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_pg_apns_tokens_device_id" ON "apns_tokens" USING btree ("device_id");--> statement-breakpoint
CREATE INDEX "idx_pg_live_activity_tokens_task_id" ON "live_activity_tokens" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "idx_pg_live_activity_tokens_device_id" ON "live_activity_tokens" USING btree ("device_id");