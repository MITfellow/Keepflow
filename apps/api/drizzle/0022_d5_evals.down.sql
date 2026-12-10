-- Rollback for 0022_d5_evals (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
-- Drops the RLS policies + tables (eval_runs first: it FKs eval_suites;
-- indexes go with their tables).
DROP POLICY IF EXISTS "tenancy_lax_default" ON "eval_runs";--> statement-breakpoint
ALTER TABLE "eval_runs" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "eval_runs" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "eval_runs";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "eval_suites";--> statement-breakpoint
ALTER TABLE "eval_suites" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "eval_suites" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "eval_suites";
