-- D9 developer-portal finance (migration 0028):
--   1. publisher_statements — one immutable monthly statement per
--      (organization, period, currency). draft -> finalized; once
--      finalized the row is never mutated (the service rejects
--      regeneration/amendment with 409). `document` is the JSONB
--      snapshot (per-agent breakdown, fee basis points, KYB state at
--      generation time) captured when the statement is generated so
--      later runs never rewrite a closed period. Money is integer
--      minor units (bigint).
--   2. payouts — at most one payout row per statement (UNIQUE on
--      statement_id; the idempotency boundary for payout requests).
--      provider defaults to 'test_mode': the only implemented payout
--      provider moves no real money (see finance/service.ts). Status
--      vocabulary here: pending | paid | failed | held.
--   3. finance_holds — fraud/compliance holds against an
--      organization's payable. active rows sum against a statement's
--      net before any payout is released; releasing sets
--      active=false + released_at (rows are never deleted).
-- FKs are restrictive (no cascade deletes). RLS mirrors the
-- 0017/0019/0020/0021/0022/0024/0027 lax-default pattern: when
-- app.org_id is unset/empty the policy passes (current app behavior,
-- unchanged); when set inside an org-scoped transaction only rows
-- belonging to that org are visible/writable.
CREATE TABLE "publisher_statements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"period" text NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"gross_minor" bigint NOT NULL,
	"fee_minor" bigint NOT NULL,
	"net_minor" bigint NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"document" jsonb DEFAULT '{}' NOT NULL,
	"generated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finalized_at" timestamp with time zone,
	CONSTRAINT "publisher_statements_org_period_currency_unique" UNIQUE("organization_id","period","currency")
);
--> statement-breakpoint
CREATE TABLE "payouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"statement_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"provider" text DEFAULT 'test_mode' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"provider_ref" text,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_at" timestamp with time zone,
	CONSTRAINT "payouts_statement_unique" UNIQUE("statement_id")
);
--> statement-breakpoint
CREATE TABLE "finance_holds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"amount_minor" bigint NOT NULL,
	"reason" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "publisher_statements" ADD CONSTRAINT "publisher_statements_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publisher_statements" ADD CONSTRAINT "publisher_statements_generated_by_users_id_fk" FOREIGN KEY ("generated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_statement_id_publisher_statements_id_fk" FOREIGN KEY ("statement_id") REFERENCES "public"."publisher_statements"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_holds" ADD CONSTRAINT "finance_holds_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_holds" ADD CONSTRAINT "finance_holds_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payouts_organization_idx" ON "payouts" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "finance_holds_organization_active_idx" ON "finance_holds" USING btree ("organization_id","active");--> statement-breakpoint
ALTER TABLE "publisher_statements" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "publisher_statements" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "publisher_statements"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "payouts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payouts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "payouts"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "finance_holds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "finance_holds" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "finance_holds"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);
