-- Rollback for 0031_d9_disputes (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
-- Drops the RLS policy + table (indexes go with the table).
DROP POLICY IF EXISTS "tenancy_lax_default" ON "finance_disputes";--> statement-breakpoint
ALTER TABLE "finance_disputes" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "finance_disputes" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "finance_disputes";
