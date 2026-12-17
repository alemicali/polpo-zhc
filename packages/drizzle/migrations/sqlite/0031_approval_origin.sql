ALTER TABLE `approvals` ADD `kind` text;--> statement-breakpoint
ALTER TABLE `approvals` ADD `session_id` text;--> statement-breakpoint
ALTER TABLE `approvals` ADD `origin` text;--> statement-breakpoint
ALTER TABLE `approvals` ADD `preview` text;--> statement-breakpoint
ALTER TABLE `approvals` ADD `decision` text;--> statement-breakpoint
ALTER TABLE `approvals` ADD `answers` text;--> statement-breakpoint
ALTER TABLE `approvals` ADD `resolution` text;--> statement-breakpoint
CREATE INDEX `idx_approvals_session_id` ON `approvals` (`session_id`);