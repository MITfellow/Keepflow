-- Rollback for 0019_d2_listings (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
-- Drops RLS first, then the token table, then the publishers FK/column.
DROP POLICY IF EXISTS "tenancy_lax_default" ON "listing_preview_tokens";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "publishers";--> statement-breakpoint
ALTER TABLE "listing_preview_tokens" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "publishers" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "listing_preview_tokens" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "publishers" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "listing_preview_tokens";--> statement-breakpoint
DROP INDEX IF EXISTS "publishers_organization_idx";--> statement-breakpoint
ALTER TABLE "publishers" DROP CONSTRAINT IF EXISTS "publishers_organization_id_organizations_id_fk";--> statement-breakpoint
ALTER TABLE "publishers" DROP COLUMN IF EXISTS "organization_id";
