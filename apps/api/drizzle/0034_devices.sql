-- C-2 devices v1 (migration 0034, ADR-0020 follow-on):
--   devices — paired Local Core installs, scoped to a consumer
--             workspace. One row per (workspace, public-key
--             fingerprint): re-registering the same install upserts
--             the same row and touches last_seen_at, so a stable
--             Ed25519 install identity maps to one deviceId.
--             status is active | revoked; revoke is reversible only
--             by re-registering under a NEW fingerprint (a revoked
--             row stays revoked on upsert).
CREATE TABLE "devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"os" text NOT NULL,
	"arch" text NOT NULL,
	"core_version" text,
	"public_key_fingerprint" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "devices_status_check" CHECK ("status" IN ('active','revoked')),
	CONSTRAINT "devices_workspace_fingerprint_unique" UNIQUE ("workspace_id","public_key_fingerprint")
);
--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "devices_workspace_created_idx" ON "devices" USING btree ("workspace_id","created_at" DESC);
