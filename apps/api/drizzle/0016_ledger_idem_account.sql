-- The 0015 single-column unique index on idempotency_key rejects the
-- legitimate second row of every double-entry pair (both rows share
-- the key). Scope uniqueness per (key, account) instead: replays still
-- collide on the credits row and dedupe; balanced pairs insert cleanly.
DROP INDEX IF EXISTS ledger_entries_idem_unique;--> statement-breakpoint
CREATE UNIQUE INDEX ledger_entries_idem_account_unique ON ledger_entries (idempotency_key, account) WHERE idempotency_key IS NOT NULL;
