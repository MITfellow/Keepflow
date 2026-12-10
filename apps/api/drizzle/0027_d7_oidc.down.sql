-- Rollback for 0027_d7_oidc (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
-- Drops the RLS policy + table (indexes go with the table).
DROP POLICY IF EXISTS "tenancy_lax_default" ON "org_ci_trusted_publishers";--> statement-breakpoint
ALTER TABLE "org_ci_trusted_publishers" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "org_ci_trusted_publishers" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "org_ci_trusted_publishers";
