-- D12 developer-portal preview channels + editorial (migration 0030):
--   1. preview_channels — invite-only channels pinning exactly one
--      agent version (any existing version state; preview runs are
--      dry-run recorded, never real execution). status open|closed.
--   2. preview_invites — single-use, expiring invites per channel.
--      Only the SHA-256 hash of the bearer token is stored (shown
--      once at mint); redeemed_by records the redeeming user.
--      Channel linkage for installations lives here (installations
--      has no channel column in this slice).
--   3. editorial_picks — platform-global curation records (one per
--      agent, UNIQUE). Placement derives from this record only; it
--      never fabricates ratings/ranks or computed stats.
-- FKs are restrictive except preview_invites.channel_id, which
-- cascades with its channel. RLS mirrors the 0017/0019/0020/0021/
-- 0022/0023 lax-default pattern: when app.org_id is unset/empty the
-- policy passes (current app behavior, unchanged); when set inside
-- an org-scoped transaction only rows belonging to that org are
-- visible/writable. Tables with no organization_id column
-- (preview_invites via its channel, editorial_picks platform-global)
-- deny when a GUC is set (fail-closed, same as 0023 reviewer tables).
CREATE TABLE "preview_channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"agent_slug" text NOT NULL,
	"version" text NOT NULL,
	"name" text,
	"status" text DEFAULT 'open' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "preview_channels_status_check" CHECK ("status" IN ('open','closed'))
);
--> statement-breakpoint
CREATE TABLE "preview_invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel_id" uuid NOT NULL,
	"email" text NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"redeemed_at" timestamp with time zone,
	"redeemed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "preview_invites_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "editorial_picks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_id" uuid NOT NULL,
	"placement" text DEFAULT 'featured' NOT NULL,
	"label" text DEFAULT 'Editorial pick' NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "editorial_picks_agent_id_unique" UNIQUE("agent_id")
);
--> statement-breakpoint
ALTER TABLE "preview_channels" ADD CONSTRAINT "preview_channels_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preview_channels" ADD CONSTRAINT "preview_channels_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preview_channels" ADD CONSTRAINT "preview_channels_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preview_invites" ADD CONSTRAINT "preview_invites_channel_id_preview_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."preview_channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preview_invites" ADD CONSTRAINT "preview_invites_redeemed_by_users_id_fk" FOREIGN KEY ("redeemed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "editorial_picks" ADD CONSTRAINT "editorial_picks_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "editorial_picks" ADD CONSTRAINT "editorial_picks_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "preview_channels_organization_idx" ON "preview_channels" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "preview_channels_agent_idx" ON "preview_channels" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "preview_invites_channel_created_idx" ON "preview_invites" USING btree ("channel_id","created_at");--> statement-breakpoint
CREATE INDEX "preview_invites_redeemed_by_idx" ON "preview_invites" USING btree ("redeemed_by");--> statement-breakpoint
CREATE INDEX "editorial_picks_placement_idx" ON "editorial_picks" USING btree ("placement");--> statement-breakpoint
ALTER TABLE "preview_channels" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "preview_channels" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "preview_channels"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);--> statement-breakpoint
ALTER TABLE "preview_invites" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "preview_invites" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "preview_invites"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE false END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE false END);--> statement-breakpoint
ALTER TABLE "editorial_picks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "editorial_picks" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "editorial_picks"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE false END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE false END);
