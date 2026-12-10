-- Rollback for 0023_d6_review (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
-- Drops the RLS policies + new tables (appeals/messages first: they FK
-- strikes/decisions), then the agent_versions rollout columns.
DROP POLICY IF EXISTS "tenancy_lax_default" ON "appeals";--> statement-breakpoint
ALTER TABLE "appeals" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "appeals" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "appeals";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "review_messages";--> statement-breakpoint
ALTER TABLE "review_messages" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "review_messages" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "review_messages";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "review_decisions";--> statement-breakpoint
ALTER TABLE "review_decisions" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "review_decisions" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "review_decisions";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "strikes";--> statement-breakpoint
ALTER TABLE "strikes" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "strikes" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "strikes";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "reviewer_credentials";--> statement-breakpoint
ALTER TABLE "reviewer_credentials" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reviewer_credentials" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "reviewer_credentials";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "reviewer_access";--> statement-breakpoint
ALTER TABLE "reviewer_access" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reviewer_access" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "reviewer_access";--> statement-breakpoint
ALTER TABLE "agent_versions" DROP COLUMN IF EXISTS "scheduled_publish_at";--> statement-breakpoint
ALTER TABLE "agent_versions" DROP COLUMN IF EXISTS "rollout_state";--> statement-breakpoint
ALTER TABLE "agent_versions" DROP COLUMN IF EXISTS "rollout_percent";
