-- Rollback for 0024_d8_pricing (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
-- Drops the RLS policies + tables (promo_redemptions first: it FKs
-- promo_codes; indexes go with their tables).
DROP POLICY IF EXISTS "tenancy_lax_default" ON "promo_redemptions";--> statement-breakpoint
ALTER TABLE "promo_redemptions" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "promo_redemptions" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "promo_redemptions";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "promo_codes";--> statement-breakpoint
ALTER TABLE "promo_codes" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "promo_codes" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "promo_codes";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "pricing_plans";--> statement-breakpoint
ALTER TABLE "pricing_plans" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pricing_plans" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "pricing_plans";
