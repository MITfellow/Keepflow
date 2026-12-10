-- Rollback for 0025_d10_analytics (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
DROP POLICY IF EXISTS "tenancy_lax_default" ON "agent_metric_rollups";--> statement-breakpoint
ALTER TABLE "agent_metric_rollups" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_metric_rollups" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "agent_metric_rollups";
