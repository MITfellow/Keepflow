-- D-06 device credentials (migration 0036, ADR-0020 follow-on):
--   devices.token_hash       — SHA-256 hex of the per-device bearer
--                              token issued once at registration
--                              (proof-of-possession); NULL for legacy
--                              pre-0036 rows until they re-register
--                              with a valid PoP and adopt a token.
--   devices.public_key_spki  — base64 DER SPKI of the install's
--                              Ed25519 public key that proved
--                              possession at registration; NULL for
--                              legacy rows (adopted on valid PoP
--                              re-register, never overwritten by a
--                              different key — that is a 409).
-- Partial unique index: one row per issued token hash; legacy NULLs
-- stay unlimited.
ALTER TABLE "devices" ADD COLUMN "token_hash" text;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "public_key_spki" text;--> statement-breakpoint
CREATE UNIQUE INDEX "devices_token_hash_idx" ON "devices" USING btree ("token_hash") WHERE "token_hash" IS NOT NULL;
