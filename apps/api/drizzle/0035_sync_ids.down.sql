-- Rollback for 0035_sync_ids (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
-- Drops the partial unique indexes, then the client_id columns.
DROP INDEX IF EXISTS "threads_workspace_client_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "messages_thread_client_idx";--> statement-breakpoint
ALTER TABLE "threads" DROP COLUMN IF EXISTS "client_id";--> statement-breakpoint
ALTER TABLE "messages" DROP COLUMN IF EXISTS "client_id";
