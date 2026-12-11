-- D13 follow-ups (migration 0032): report deadline tracking.
--   due_at                — review deadline stamped at submit time
--                           (created_at + REPORT_DUE_DAYS, default 7d);
--                           backfilled here for still-open reports.
--   reporter_workspace_id — reporter's newest workspace at submit
--                           time (text, mirroring
--                           support_threads.consumer_workspace_id; no
--                           FK) so completion receipts can be routed
--                           to the reporter's notifications inbox.
-- Index (status, due_at) serves the reviewer queue overdue scan.
ALTER TABLE "reports" ADD COLUMN "due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "reporter_workspace_id" text;--> statement-breakpoint
UPDATE "reports" SET "due_at" = "created_at" + interval '7 days' WHERE "due_at" IS NULL AND "status" IN ('open', 'triaged');--> statement-breakpoint
CREATE INDEX "reports_status_due_idx" ON "reports" USING btree ("status", "due_at");
