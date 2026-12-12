-- Rollback for 0036_device_credentials (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
-- Drops the partial unique index, then the credential columns.
DROP INDEX IF EXISTS "devices_token_hash_idx";--> statement-breakpoint
ALTER TABLE "devices" DROP COLUMN IF EXISTS "token_hash";--> statement-breakpoint
ALTER TABLE "devices" DROP COLUMN IF EXISTS "public_key_spki";
