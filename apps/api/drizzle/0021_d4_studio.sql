-- D4 developer-portal studio (migration 0021):
--   1. runs.source / runs.organization_id — playground (developer_test)
--      runs are tagged with their owning organization so Portal Studio
--      can list/read them org-scoped, distinct from production runs
--      (source 'production', organization_id null). Existing runs keep
--      the 'production' default via the column default.
--   2. organizations.live_test_enabled — explicit owner/admin opt-in
--      required before any live-test (real provider/tool) playground
--      run may execute for the organization. Defaults false.
--   3. org_tools — per-organization tool registry entries declared by
--      publishers (slug, scopes, risk, optional https endpoint). A
--      manifest permission is "covered" when an org tool scope covers
--      it (see catalog/scopeLint.ts). (organization_id, slug) unique;
--      disabling a tool is a soft enabled=false update, rows are kept.
-- FKs are restrictive (no cascade deletes). RLS mirrors the
-- 0017/0018/0019/0020 lax-default pattern: when app.org_id is
-- unset/empty the policy passes (current app behavior, unchanged);
-- when set inside an org-scoped transaction only rows belonging to
-- that org are visible/writable.
ALTER TABLE "runs" ADD COLUMN "source" text DEFAULT 'production' NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "organization_id" uuid;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "live_test_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE TABLE "org_tools" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text,
	"description" text DEFAULT '',
	"scopes" jsonb DEFAULT '[]' NOT NULL,
	"risk" text DEFAULT 'medium' NOT NULL,
	"endpoint_url" text,
	"enabled" boolean DEFAULT true,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_tools_organization_slug_unique" UNIQUE("organization_id","slug")
);
--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_tools" ADD CONSTRAINT "org_tools_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_tools" ADD CONSTRAINT "org_tools_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runs_organization_source_idx" ON "runs" USING btree ("organization_id","source");--> statement-breakpoint
CREATE INDEX "org_tools_organization_idx" ON "org_tools" USING btree ("organization_id");--> statement-breakpoint
ALTER TABLE "org_tools" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "org_tools" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "org_tools"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);
