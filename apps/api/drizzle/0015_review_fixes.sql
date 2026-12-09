ALTER TYPE "public"."subscription_state" ADD VALUE 'pending' BEFORE 'active';--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "created_by_actor" text DEFAULT '' NOT NULL;
-- postTransaction writes the same idempotency key to BOTH legs of a balanced
-- pair (debit and credit). A unique index on the key alone rejects every
-- keyed write. Account differs between the legs (enforced by postTransaction),
-- so key + account is the correct uniqueness boundary.
DROP INDEX IF EXISTS ledger_entries_idem_unique;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS ledger_entries_idem_unique ON ledger_entries (idempotency_key, account) WHERE idempotency_key IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS credit_holds_idem_unique ON credit_holds (idempotency_key) WHERE idempotency_key IS NOT NULL;
