-- Rollback for 0020_d3_releases (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
-- Drops RLS policies + flags first, then the tables in dependency
-- order (upload_parts before upload_sessions; indexes/constraint
-- names go with their tables).
DROP POLICY IF EXISTS "tenancy_lax_default" ON "org_signing_keys";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "upload_parts";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "upload_sessions";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "outbox_events";--> statement-breakpoint
ALTER TABLE "org_signing_keys" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "upload_parts" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "upload_sessions" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "outbox_events" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "org_signing_keys" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "upload_parts" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "upload_sessions" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "outbox_events" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "upload_parts";--> statement-breakpoint
DROP TABLE IF EXISTS "upload_sessions";--> statement-breakpoint
DROP TABLE IF EXISTS "org_signing_keys";--> statement-breakpoint
DROP TABLE IF EXISTS "outbox_events";
