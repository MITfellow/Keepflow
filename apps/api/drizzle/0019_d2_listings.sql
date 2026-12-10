-- D2 developer-portal listings (migration 0019):
--   1. publishers.organization_id (nullable FK, restrict) — the org that
--      owns a publisher profile. Legacy/imported publishers stay
--      unowned (null) and are never claimed by an organization.
--   2. listing_preview_tokens — short-lived (<= 15 min) shareable preview
--      links for draft listings; only SHA-256 hashes of bearer tokens
--      are stored. FKs are restrictive (no cascade deletes).
-- RLS mirrors the 0017/0018 lax-default pattern: when app.org_id is
-- unset/empty the policy passes (current app behavior, unchanged);
-- when set inside an org-scoped transaction only rows belonging to
-- that org are visible/writable. publishers had NO policy in 0017
-- (catalog tables were out of scope there), so one is added here.
-- publishers.organization_id is nullable: when the GUC is set, legacy
-- unowned (null) publishers are hidden from org-scoped transactions —
-- correct, since org paths only ever touch their own publishers.
ALTER TABLE "publishers" ADD COLUMN "organization_id" uuid;--> statement-breakpoint
CREATE TABLE "listing_preview_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"version" text NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "listing_preview_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "publishers" ADD CONSTRAINT "publishers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_preview_tokens" ADD CONSTRAINT "listing_preview_tokens_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_preview_tokens" ADD CONSTRAINT "listing_preview_tokens_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_preview_tokens" ADD CONSTRAINT "listing_preview_tokens_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "publishers_organization_idx" ON "publishers" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "listing_preview_tokens_org_idx" ON "listing_preview_tokens" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "listing_preview_tokens_agent_idx" ON "listing_preview_tokens" USING btree ("agent_id");--> statement-breakpoint
ALTER TABLE "publishers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "publishers" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "publishers"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "listing_preview_tokens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "listing_preview_tokens" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "listing_preview_tokens"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);
