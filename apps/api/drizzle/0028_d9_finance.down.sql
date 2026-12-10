-- Rollback for 0028_d9_finance (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
-- Drops the RLS policies + tables (payouts first: it FKs
-- publisher_statements; indexes go with their tables).
DROP POLICY IF EXISTS "tenancy_lax_default" ON "payouts";--> statement-breakpoint
ALTER TABLE "payouts" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payouts" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "payouts";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "finance_holds";--> statement-breakpoint
ALTER TABLE "finance_holds" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "finance_holds" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "finance_holds";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "publisher_statements";--> statement-breakpoint
ALTER TABLE "publisher_statements" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "publisher_statements" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "publisher_statements";
