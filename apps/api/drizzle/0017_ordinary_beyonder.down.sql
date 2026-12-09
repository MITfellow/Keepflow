-- Rollback for 0017_ordinary_beyonder (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
-- Drops RLS first, then the FK column, tables (FK-safe order), enums.
DROP POLICY IF EXISTS "tenancy_lax_default" ON "ledger_entries";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "grants";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "runs";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "installations";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "workspace_members";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "workspaces";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "agreement_acceptances";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "organization_domains";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "organization_invitations";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "organization_members";--> statement-breakpoint
DROP POLICY IF EXISTS "tenancy_lax_default" ON "organizations";--> statement-breakpoint
ALTER TABLE "ledger_entries" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "grants" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "runs" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "installations" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workspace_members" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agreement_acceptances" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_domains" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_invitations" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_members" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organizations" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workspaces" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ledger_entries" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "grants" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "runs" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "installations" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workspace_members" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workspaces" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agreement_acceptances" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_domains" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_invitations" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_members" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organizations" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workspaces" DROP COLUMN IF EXISTS "organization_id";--> statement-breakpoint
DROP TABLE IF EXISTS "agreement_acceptances";--> statement-breakpoint
DROP TABLE IF EXISTS "organization_domains";--> statement-breakpoint
DROP TABLE IF EXISTS "organization_invitations";--> statement-breakpoint
DROP TABLE IF EXISTS "organization_members";--> statement-breakpoint
DROP TABLE IF EXISTS "agreements";--> statement-breakpoint
DROP TABLE IF EXISTS "organizations";--> statement-breakpoint
DROP TYPE IF EXISTS "agreement_kind";--> statement-breakpoint
DROP TYPE IF EXISTS "agreement_status";--> statement-breakpoint
DROP TYPE IF EXISTS "organization_domain_status";--> statement-breakpoint
DROP TYPE IF EXISTS "organization_role";--> statement-breakpoint
DROP TYPE IF EXISTS "organization_status";--> statement-breakpoint
DROP TYPE IF EXISTS "organization_verification_state";
