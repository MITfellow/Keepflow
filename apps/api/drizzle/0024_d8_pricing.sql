-- D8 developer-portal pricing (migration 0024):
--   1. pricing_plans — immutable price-version rows per agent. The
--      "current" plan is the latest effective_at <= now; a price
--      change is a NEW row (never an update), so history and
--      grandfathering windows stay reconstructable. amount_minor /
--      currency are nullable (free plans carry no amount); coherence
--      (free => no amount, paid => amount + ISO currency) is enforced
--      in the service layer, mirroring catalog/validate.ts.
--   2. promo_codes — per-org promo codes. Only the SHA-256 hash of the
--      plaintext code is stored (plaintext shown once at creation);
--      (organization_id, code_hash) is unique. redeemed_count is the
--      capacity counter guarded by the conditional-increment update
--      in the redeem transaction.
--   3. promo_redemptions — one row per (promo, workspace); the unique
--      constraint makes replay idempotent. workspace_id is plain text
--      (consumer workspace id) to avoid coupling this publisher-side
--      table to the consumer workspaces table.
-- FKs are restrictive (no cascade deletes). RLS mirrors the
-- 0017/0019/0020/0021/0022 lax-default pattern: when app.org_id is
-- unset/empty the policy passes (current app behavior, unchanged);
-- when set inside an org-scoped transaction only rows belonging to
-- that org are visible/writable. promo_redemptions has no
-- organization_id column, so its policy resolves tenancy through the
-- parent promo code (upload_parts pattern, migration 0020).
CREATE TABLE "pricing_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"name" text NOT NULL,
	"model" text NOT NULL,
	"amount_minor" integer,
	"currency" text,
	"display_text" text NOT NULL,
	"trial_run_count" integer DEFAULT 0 NOT NULL,
	"max_cost_per_run_minor" integer,
	"effective_at" timestamp with time zone NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "promo_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"kind" text NOT NULL,
	"value" integer NOT NULL,
	"max_redemptions" integer,
	"redeemed_count" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "promo_codes_organization_hash_unique" UNIQUE("organization_id","code_hash")
);
--> statement-breakpoint
CREATE TABLE "promo_redemptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"promo_id" uuid NOT NULL,
	"workspace_id" text NOT NULL,
	"redeemed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "promo_redemptions_promo_workspace_unique" UNIQUE("promo_id","workspace_id")
);
--> statement-breakpoint
ALTER TABLE "pricing_plans" ADD CONSTRAINT "pricing_plans_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pricing_plans" ADD CONSTRAINT "pricing_plans_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pricing_plans" ADD CONSTRAINT "pricing_plans_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promo_codes" ADD CONSTRAINT "promo_codes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promo_codes" ADD CONSTRAINT "promo_codes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promo_redemptions" ADD CONSTRAINT "promo_redemptions_promo_id_promo_codes_id_fk" FOREIGN KEY ("promo_id") REFERENCES "public"."promo_codes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pricing_plans_agent_effective_idx" ON "pricing_plans" USING btree ("agent_id","effective_at");--> statement-breakpoint
CREATE INDEX "pricing_plans_organization_idx" ON "pricing_plans" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "promo_codes_organization_idx" ON "promo_codes" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "promo_redemptions_promo_idx" ON "promo_redemptions" USING btree ("promo_id");--> statement-breakpoint
ALTER TABLE "pricing_plans" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pricing_plans" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "pricing_plans"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "promo_codes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "promo_codes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "promo_codes"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "promo_redemptions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "promo_redemptions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- NULLIF guards the cast: with the EXISTS subquery Postgres may evaluate
-- the initplan even when the CASE lax branch is taken, and a pooled
-- connection can carry app.org_id='' after a LOCAL set in a prior
-- transaction — ''::uuid would error. NULLIF('','') is NULL.
CREATE POLICY "tenancy_lax_default" ON "promo_redemptions"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE EXISTS (SELECT 1 FROM "promo_codes" AS "pc" WHERE "pc"."id" = "promo_redemptions"."promo_id" AND "pc"."organization_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE EXISTS (SELECT 1 FROM "promo_codes" AS "pc" WHERE "pc"."id" = "promo_redemptions"."promo_id" AND "pc"."organization_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) END);
