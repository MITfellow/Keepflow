-- D9 completion: finance disputes / refunds / chargebacks / payout
-- failures (migration 0031):
--   finance_disputes — one dispute per refund/chargeback/payout-failure
--     event against an organization. statement_id / payout_id are
--     nullable links (payout_failure disputes are auto-opened by the
--     payout path with both set; manual refund/chargeback disputes may
--     reference either or neither). kind is refund | chargeback |
--     payout_failure; status is open | resolved | rejected (default
--     open, closed disputes never reopen — re-resolving is a 409 in
--     the service). reversal_tx_id records the compensating reversal
--     reference when a refund/chargeback dispute is resolved; in the
--     current test-mode deployment this is a labelled test-mode
--     reference ('test_reversal_<hex>') because the M8 ledger is
--     workspace-scoped and has no org-payable posting path (see
--     finance/service.ts) — no string here claims real money moved.
--     resolution_note defaults to '' and carries the resolver's note
--     (or the test-mode default note on refund/chargeback resolution).
-- FKs are restrictive (no cascade deletes). RLS mirrors the
-- 0028 lax-default pattern: when app.org_id is unset/empty the policy
-- passes (current app behavior, unchanged); when set inside an
-- org-scoped transaction only rows belonging to that org are
-- visible/writable. The service-layer membership checks remain the
-- boundary.
CREATE TABLE "finance_disputes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"statement_id" uuid,
	"payout_id" uuid,
	"kind" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"resolution_note" text DEFAULT '' NOT NULL,
	"reversal_tx_id" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "finance_disputes_kind_check" CHECK ("kind" IN ('refund','chargeback','payout_failure')),
	CONSTRAINT "finance_disputes_status_check" CHECK ("status" IN ('open','resolved','rejected'))
);
--> statement-breakpoint
ALTER TABLE "finance_disputes" ADD CONSTRAINT "finance_disputes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_disputes" ADD CONSTRAINT "finance_disputes_statement_id_publisher_statements_id_fk" FOREIGN KEY ("statement_id") REFERENCES "public"."publisher_statements"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_disputes" ADD CONSTRAINT "finance_disputes_payout_id_payouts_id_fk" FOREIGN KEY ("payout_id") REFERENCES "public"."payouts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_disputes" ADD CONSTRAINT "finance_disputes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "finance_disputes_organization_idx" ON "finance_disputes" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "finance_disputes_organization_status_idx" ON "finance_disputes" USING btree ("organization_id","status");--> statement-breakpoint
ALTER TABLE "finance_disputes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "finance_disputes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "finance_disputes"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);
