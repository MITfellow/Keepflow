-- Rollback for 0030_d12_preview (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
-- Drops the RLS policies + tables (preview_invites first: it FKs
-- preview_channels; indexes go with their tables).
DROP POLICY IF EXISTS "tenancy_lax_default" ON "preview_invites";--> statement-breakpoint
ALTER TABLE "preview_invites" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "preview_invites" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "preview_invites";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "editorial_picks";--> statement-breakpoint
ALTER TABLE "editorial_picks" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "editorial_picks" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "editorial_picks";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "preview_channels";--> statement-breakpoint
ALTER TABLE "preview_channels" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "preview_channels" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "preview_channels";
