-- ARP runtime-host M5: PG budget ledger + triggers (additive, idempotent).
-- Apply in a transaction after backup, e.g. (no psql on dev hosts; any pg
-- client works):
--   node -e "const{Pool}=require('pg');const fs=require('fs');const p=new Pool({connectionString:process.env.DATABASE_URL});p.query(fs.readFileSync('migrations/0004_arp_budgets_triggers.sql','utf8')).then(async()=>{await p.end()})"
-- Re-running is safe: every statement is IF NOT EXISTS / DROP POLICY IF EXISTS.
--
-- Budget amounts are integer minor units of the account currency (S-067).
-- This is the RUN budget ledger (reserve/settle/release/escrow), NOT real
-- money movement: revenue attribution leaves via a host hook only (S-072,
-- ADR-0009 boundary). Atomicity lives in PgBudgetLedger: reserve is a
-- single conditional UPDATE ... WHERE reserved+spent+amt <= total inside
-- one transaction with the reservation insert.
--
-- Tenancy / RLS mirrors 0001_arp_history.sql: lax GUCs
-- 'app.tenant_kind'/'app.tenant_id' unset or empty -> lax pass; either set
-- -> only that tenant's rows are visible/writable. Stores set both GUCs
-- transaction-locally on every operation; service-layer checks remain the
-- primary boundary.

CREATE TABLE IF NOT EXISTS arp_budget_accounts (
  tenant_kind TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  total_minor BIGINT NOT NULL CHECK (total_minor >= 0),
  reserved_minor BIGINT NOT NULL DEFAULT 0 CHECK (reserved_minor >= 0),
  spent_minor BIGINT NOT NULL DEFAULT 0 CHECK (spent_minor >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT arp_budget_accounts_pkey PRIMARY KEY (tenant_kind, tenant_id, run_id),
  CONSTRAINT arp_budget_accounts_no_overspend CHECK (reserved_minor + spent_minor <= total_minor)
);

CREATE TABLE IF NOT EXISTS arp_budget_reservations (
  reservation_id TEXT NOT NULL,
  tenant_kind TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  child_run_id TEXT,
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'settled', 'released')),
  purpose TEXT,
  step_path TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ,
  settled_minor BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT arp_budget_reservations_pkey PRIMARY KEY (reservation_id)
);

CREATE INDEX IF NOT EXISTS arp_budget_reservations_run_status_idx
  ON arp_budget_reservations (tenant_kind, tenant_id, run_id, status);

CREATE TABLE IF NOT EXISTS arp_triggers (
  tenant_kind TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  owner_run_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('schedule', 'webhook', 'event')),
  cron_expr TEXT,
  timezone TEXT,
  path TEXT,
  webhook_token TEXT,
  event_name TEXT,
  concurrency_key TEXT,
  overlap_mode TEXT NOT NULL DEFAULT 'allow' CHECK (overlap_mode IN ('allow', 'skip', 'queue', 'cancel_previous', 'debounce')),
  overlap_max_depth INTEGER,
  overlap_window_ms BIGINT,
  input_json JSONB,
  enabled BOOLEAN NOT NULL DEFAULT true,
  last_fired_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT arp_triggers_pkey PRIMARY KEY (tenant_kind, tenant_id, trigger_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS arp_triggers_token_unique_idx
  ON arp_triggers (tenant_kind, tenant_id, webhook_token)
  WHERE webhook_token IS NOT NULL;

CREATE INDEX IF NOT EXISTS arp_triggers_tenant_kind_idx
  ON arp_triggers (tenant_kind, tenant_id, kind, enabled);

CREATE TABLE IF NOT EXISTS arp_dead_letters (
  dead_letter_id TEXT NOT NULL,
  tenant_kind TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  payload_json JSONB,
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT arp_dead_letters_pkey PRIMARY KEY (dead_letter_id)
);

CREATE INDEX IF NOT EXISTS arp_dead_letters_tenant_created_idx
  ON arp_dead_letters (tenant_kind, tenant_id, created_at);

-- --------------------------------------------------------------------- RLS
ALTER TABLE arp_budget_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE arp_budget_accounts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_budget_accounts;
CREATE POLICY tenancy_lax_default ON arp_budget_accounts
  USING (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  )
  WITH CHECK (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  );

ALTER TABLE arp_budget_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE arp_budget_reservations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_budget_reservations;
CREATE POLICY tenancy_lax_default ON arp_budget_reservations
  USING (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  )
  WITH CHECK (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  );

ALTER TABLE arp_triggers ENABLE ROW LEVEL SECURITY;
ALTER TABLE arp_triggers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_triggers;
CREATE POLICY tenancy_lax_default ON arp_triggers
  USING (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  )
  WITH CHECK (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  );

ALTER TABLE arp_dead_letters ENABLE ROW LEVEL SECURITY;
ALTER TABLE arp_dead_letters FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_dead_letters;
CREATE POLICY tenancy_lax_default ON arp_dead_letters
  USING (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  )
  WITH CHECK (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  );
