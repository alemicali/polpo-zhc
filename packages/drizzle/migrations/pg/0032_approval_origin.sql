ALTER TABLE "approvals" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "session_id" text;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "origin" jsonb;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "preview" jsonb;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "decision" jsonb;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "answers" jsonb;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "resolution" jsonb;--> statement-breakpoint
CREATE INDEX "idx_pg_approvals_session_id" ON "approvals" USING btree ("session_id");