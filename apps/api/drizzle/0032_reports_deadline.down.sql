-- Rollback for 0032_reports_deadline (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
DROP INDEX IF EXISTS "reports_status_due_idx";--> statement-breakpoint
ALTER TABLE "reports" DROP COLUMN IF EXISTS "reporter_workspace_id";--> statement-breakpoint
ALTER TABLE "reports" DROP COLUMN IF EXISTS "due_at";
