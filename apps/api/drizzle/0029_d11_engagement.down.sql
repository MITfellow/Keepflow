-- Rollback for 0029_d11_engagement (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
-- Drops the RLS policies + tables in dependency order (children
-- first; indexes and constraints go with their tables).
DROP POLICY IF EXISTS "tenancy_lax_default" ON "webhook_deliveries";--> statement-breakpoint
ALTER TABLE "webhook_deliveries" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "webhook_deliveries";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "webhook_endpoints";--> statement-breakpoint
ALTER TABLE "webhook_endpoints" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "webhook_endpoints";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "run_shares";--> statement-breakpoint
ALTER TABLE "run_shares" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "run_shares" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "run_shares";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "support_messages";--> statement-breakpoint
ALTER TABLE "support_messages" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "support_messages" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "support_messages";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "support_threads";--> statement-breakpoint
ALTER TABLE "support_threads" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "support_threads" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "support_threads";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "review_responses";--> statement-breakpoint
ALTER TABLE "review_responses" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "review_responses" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "review_responses";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "reports";--> statement-breakpoint
ALTER TABLE "reports" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reports" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "reports";
