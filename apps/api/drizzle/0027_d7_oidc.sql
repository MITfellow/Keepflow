-- D7 OIDC trusted publishing (migration 0027):
--   org_ci_trusted_publishers — per-organization CI allowlist rows.
--   A CI job presents a short-lived OIDC ID token (e.g. GitHub
--   Actions); POST /dev/v1/auth/oidc-exchange verifies its signature
--   (discovery + JWKS), matches repository/ref/workflow against one
--   of these rows, and mints a <=10 minute `releases:submit` API
--   token. `workflow` empty means any workflow in the repo/ref.
--   created_by is nullable: allowlist rows created before attribution
--   or by automation have no user; the minted token falls back to
--   the organization's earliest owner as creator. FKs are restrictive
--   (no cascade deletes). RLS mirrors the 0017/0019/0020/0021/0022
--   lax-default pattern: when app.org_id is unset/empty the policy
--   passes (current app behavior, unchanged); when set inside an
--   org-scoped transaction only rows belonging to that org are
--   visible/writable.
CREATE TABLE "org_ci_trusted_publishers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"repo" text NOT NULL,
	"ref" text NOT NULL,
	"workflow" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_ci_trusted_publishers_org_repo_ref_workflow_unique" UNIQUE("organization_id","repo","ref","workflow")
);
--> statement-breakpoint
ALTER TABLE "org_ci_trusted_publishers" ADD CONSTRAINT "org_ci_trusted_publishers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_ci_trusted_publishers" ADD CONSTRAINT "org_ci_trusted_publishers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "org_ci_trusted_publishers_organization_idx" ON "org_ci_trusted_publishers" USING btree ("organization_id");--> statement-breakpoint
ALTER TABLE "org_ci_trusted_publishers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "org_ci_trusted_publishers" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenancy_lax_default" ON "org_ci_trusted_publishers"
  USING (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END)
  WITH CHECK (CASE WHEN current_setting('app.org_id', true) IS NULL OR current_setting('app.org_id', true) = '' THEN true ELSE "organization_id" = current_setting('app.org_id', true)::uuid END);
