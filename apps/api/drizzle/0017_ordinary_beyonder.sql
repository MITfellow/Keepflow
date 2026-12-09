CREATE TYPE "public"."agreement_kind" AS ENUM('publisher_agreement', 'monetization_addendum', 'data_processing_addendum');--> statement-breakpoint
CREATE TYPE "public"."agreement_status" AS ENUM('draft', 'published');--> statement-breakpoint
CREATE TYPE "public"."organization_domain_status" AS ENUM('pending', 'verified', 'failed');--> statement-breakpoint
CREATE TYPE "public"."organization_role" AS ENUM('owner', 'admin', 'developer', 'analyst', 'support', 'billing', 'readonly');--> statement-breakpoint
CREATE TYPE "public"."organization_status" AS ENUM('active', 'closed');--> statement-breakpoint
CREATE TYPE "public"."organization_verification_state" AS ENUM('unverified', 'pending', 'verified', 'rejected', 'revoked', 'suspended');--> statement-breakpoint
CREATE TABLE "agreement_acceptances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agreement_id" uuid NOT NULL,
	"typed_name" text NOT NULL,
	"ip_hash" text,
	"accepted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agreement_acceptances_org_agreement_unique" UNIQUE("organization_id","agreement_id")
);
--> statement-breakpoint
CREATE TABLE "agreements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "agreement_kind" NOT NULL,
	"version" text NOT NULL,
	"body_md" text DEFAULT '' NOT NULL,
	"status" "agreement_status" DEFAULT 'draft' NOT NULL,
	"effective_at" timestamp with time zone,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agreements_kind_version_unique" UNIQUE("kind","version")
);
--> statement-breakpoint
CREATE TABLE "organization_domains" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"status" "organization_domain_status" DEFAULT 'pending' NOT NULL,
	"verification_token" text NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_domains_org_domain_unique" UNIQUE("organization_id","domain")
);
--> statement-breakpoint
CREATE TABLE "organization_invitations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"email" text NOT NULL,
	"role" "organization_role" NOT NULL,
	"token_hash" text NOT NULL,
	"invited_by" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_invitations_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "organization_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "organization_role" NOT NULL,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_members_org_user_unique" UNIQUE("organization_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"country_region" text DEFAULT 'IN' NOT NULL,
	"type" text DEFAULT 'company' NOT NULL,
	"status" "organization_status" DEFAULT 'active' NOT NULL,
	"verification_state" "organization_verification_state" DEFAULT 'unverified' NOT NULL,
	"created_by" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organizations_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "organization_id" uuid;--> statement-breakpoint
ALTER TABLE "agreement_acceptances" ADD CONSTRAINT "agreement_acceptances_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agreement_acceptances" ADD CONSTRAINT "agreement_acceptances_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agreement_acceptances" ADD CONSTRAINT "agreement_acceptances_agreement_id_agreements_id_fk" FOREIGN KEY ("agreement_id") REFERENCES "public"."agreements"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_domains" ADD CONSTRAINT "organization_domains_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_invitations" ADD CONSTRAINT "organization_invitations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_invitations" ADD CONSTRAINT "organization_invitations_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "organization_domains_domain_idx" ON "organization_domains" USING btree ("domain");--> statement-breakpoint
CREATE INDEX "organization_invitations_org_expires_idx" ON "organization_invitations" USING btree ("organization_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "organization_invitations_live_org_email_unique" ON "organization_invitations" USING btree ("organization_id","email") WHERE "organization_invitations"."revoked_at" IS NULL AND "organization_invitations"."accepted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "organization_members_user_idx" ON "organization_members" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- =====================================================================
-- RLS (hand-appended to the drizzle-kit generated migration, D1 core).
--
-- Design (documented honestly): this codebase runs as a SINGLE database
-- user (the table owner) and today enforces tenancy in the service layer.
-- Enabling strict RLS with no per-connection GUC would break every
-- existing query path. So every policy here is LAX-BY-DEFAULT:
--   * GUC unset or empty  -> policy passes (current app behavior, unchanged)
--   * GUC set ('app.org_id' / 'app.workspace_id') -> only rows belonging
--     to that tenant are visible/writable (USING + WITH CHECK)
-- FORCE ROW LEVEL SECURITY makes the policies bind the owner role too,
-- so a set GUC actually filters even for this single-user deployment.
-- The org service sets app.org_id with set_config(..., true) (LOCAL)
-- inside each org-scoped transaction; other paths leave it unset and
-- keep relying on service-layer checks (defence in depth, not yet a
-- hard boundary for legacy paths — strict enforcement is a later,
-- separately gated step once every path sets its GUC).
--
-- Scope: org tables keyed on organization_id (organizations on its own
-- id) plus workspace-owned tables with a DIRECT workspace_id column
-- (workspaces on id): workspaces, workspace_members, installations,
-- runs, grants, ledger_entries. Excluded deliberately: approvals (no
-- workspace column — indirect via runs), and platform-global tables
-- (agreements has no org column; users/sessions/catalog tables are not
-- tenant-owned). Other workspace_id tables (invites, holds, invoices,
-- schedules, tool_connections, notifications, subscriptions,
-- payment_methods, audit_events) are NOT covered yet — service checks
-- remain their boundary until a follow-up migration extends coverage.
-- =====================================================================
ALTER TABLE "organizations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organizations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "organizations"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "id" = current_setting('app.org_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "organization_members" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_members" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "organization_members"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "organization_invitations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_invitations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "organization_invitations"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "organization_domains" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_domains" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "organization_domains"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "agreement_acceptances" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agreement_acceptances" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "agreement_acceptances"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "workspaces" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workspaces" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "workspaces"
  USING (CASE WHEN current_setting('app.workspace_id', true) IS NULL OR current_setting('app.workspace_id', true) = '' THEN true ELSE "id" = current_setting('app.workspace_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.workspace_id', true) IS NULL OR current_setting('app.workspace_id', true) = '' THEN true ELSE "id" = current_setting('app.workspace_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "workspace_members" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workspace_members" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "workspace_members"
  USING (CASE WHEN current_setting('app.workspace_id', true) IS NULL OR current_setting('app.workspace_id', true) = '' THEN true ELSE "workspace_id" = current_setting('app.workspace_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.workspace_id', true) IS NULL OR current_setting('app.workspace_id', true) = '' THEN true ELSE "workspace_id" = current_setting('app.workspace_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "installations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "installations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "installations"
  USING (CASE WHEN current_setting('app.workspace_id', true) IS NULL OR current_setting('app.workspace_id', true) = '' THEN true ELSE "workspace_id" = current_setting('app.workspace_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.workspace_id', true) IS NULL OR current_setting('app.workspace_id', true) = '' THEN true ELSE "workspace_id" = current_setting('app.workspace_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "runs"
  USING (CASE WHEN current_setting('app.workspace_id', true) IS NULL OR current_setting('app.workspace_id', true) = '' THEN true ELSE "workspace_id" = current_setting('app.workspace_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.workspace_id', true) IS NULL OR current_setting('app.workspace_id', true) = '' THEN true ELSE "workspace_id" = current_setting('app.workspace_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "grants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "grants" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "grants"
  USING (CASE WHEN current_setting('app.workspace_id', true) IS NULL OR current_setting('app.workspace_id', true) = '' THEN true ELSE "workspace_id" = current_setting('app.workspace_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.workspace_id', true) IS NULL OR current_setting('app.workspace_id', true) = '' THEN true ELSE "workspace_id" = current_setting('app.workspace_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "ledger_entries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ledger_entries" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "ledger_entries"
  USING (CASE WHEN current_setting('app.workspace_id', true) IS NULL OR current_setting('app.workspace_id', true) = '' THEN true ELSE "workspace_id" = current_setting('app.workspace_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.workspace_id', true) IS NULL OR current_setting('app.workspace_id', true) = '' THEN true ELSE "workspace_id" = current_setting('app.workspace_id', true)::uuid END);