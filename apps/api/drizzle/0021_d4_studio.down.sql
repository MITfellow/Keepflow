-- Rollback for 0021_d4_studio (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
-- Drops the org_tools RLS policy + table, then the runs index/FK/
-- columns and the organizations flag (indexes/constraint names go
-- with their tables/columns).
DROP POLICY IF EXISTS "tenancy_lax_default" ON "org_tools";--> statement-breakpoint
ALTER TABLE "org_tools" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "org_tools" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "org_tools";--> statement-breakpoint
DROP INDEX IF EXISTS "runs_organization_source_idx";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT IF EXISTS "runs_organization_id_organizations_id_fk";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN IF EXISTS "organization_id";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN IF EXISTS "source";--> statement-breakpoint
ALTER TABLE "organizations" DROP COLUMN IF EXISTS "live_test_enabled";
