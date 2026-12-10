-- D10 analytics rollups (migration 0025):
--   agent_metric_rollups — one materialized row per
--   (agent, metric, window_end). `value_bp` is basis points
--   (0..10000) for success_rate / eval_score and the raw integer
--   count/minor-units for runs_total / runs_completed / runs_failed /
--   cost_minor_total / installations (column name kept uniform).
--   organization_id is the agent publisher's org (NULL for legacy
--   unowned publishers); agent_id cascades with the agent.
-- RLS mirrors the 0017/0019/0020/0021/0022 lax-default pattern:
-- when app.org_id is unset/empty the policy passes (current app
-- behavior, unchanged); when set, only that org's rows are visible
-- (rows with organization_id NULL are invisible under a set GUC).
CREATE TABLE "agent_metric_rollups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid,
	"agent_id" uuid NOT NULL,
	"agent_slug" text NOT NULL,
	"version" text,
	"metric" text NOT NULL,
	"value_bp" integer NOT NULL,
	"sample_size" integer NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"window_end" timestamp with time zone NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_metric_rollups_agent_metric_window_unique" UNIQUE("agent_id","metric","window_end"),
	CONSTRAINT "agent_metric_rollups_metric_check" CHECK ("metric" IN ('runs_total','runs_completed','runs_failed','success_rate','cost_minor_total','installations','eval_score'))
);
--> statement-breakpoint
ALTER TABLE "agent_metric_rollups" ADD CONSTRAINT "agent_metric_rollups_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_metric_rollups" ADD CONSTRAINT "agent_metric_rollups_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_metric_rollups_organization_idx" ON "agent_metric_rollups" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "agent_metric_rollups_slug_window_idx" ON "agent_metric_rollups" USING btree ("agent_slug","window_end");--> statement-breakpoint
ALTER TABLE "agent_metric_rollups" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_metric_rollups" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "agent_metric_rollups"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);
