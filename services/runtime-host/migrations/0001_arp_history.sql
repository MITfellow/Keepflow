-- ARP runtime-host M3: durable history + timers (additive, idempotent).
-- Apply in a transaction after backup, e.g.:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 0001_arp_history.sql
-- Re-running is safe: every statement is IF NOT EXISTS / DROP POLICY IF EXISTS.
--
-- Tenancy / RLS (mirrors apps/api 0017 lax-GUC pattern, adapted to TEXT
-- tenant columns: tenant ids here are not necessarily uuids, so the GUC
-- comparison is text = text rather than a ::uuid cast):
--   * GUCs 'app.tenant_kind' / 'app.tenant_id' unset or empty -> lax pass
--     (scheduler scans and legacy paths keep today's behaviour).
--   * Either GUC set -> only rows of that tenant are visible/writable
--     (USING + WITH CHECK). PgHistoryStore/PgTimerStore set both GUCs
--     transaction-locally (set_config(..., true)) on every tenant-scoped
--     operation. FORCE makes the policy bind the table-owner role too.
-- Service-layer tenant checks remain the primary boundary for paths that
-- do not set the GUC; RLS is defence in depth, not a hard boundary yet
-- (same honest status as 0017).

CREATE TABLE IF NOT EXISTS arp_history_events (
  tenant_kind TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  segment_seq INTEGER NOT NULL DEFAULT 0,
  event_seq BIGINT NOT NULL,
  kind TEXT NOT NULL,
  step_path TEXT NOT NULL DEFAULT '',
  fingerprint TEXT,
  payload_json JSONB,
  labels TEXT[] NOT NULL DEFAULT '{}',
  recorded_at TIMESTAMPTZ NOT NULL,
  byte_len BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT arp_history_events_pkey PRIMARY KEY (tenant_kind, tenant_id, run_id, event_seq)
);

CREATE INDEX IF NOT EXISTS arp_history_events_chain_idx
  ON arp_history_events (chain_id);

CREATE INDEX IF NOT EXISTS arp_history_events_run_seq_idx
  ON arp_history_events (run_id, event_seq);

CREATE TABLE IF NOT EXISTS arp_segments (
  tenant_kind TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  segment_seq INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  predecessor_run_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT arp_segments_pkey PRIMARY KEY (tenant_kind, tenant_id, chain_id, segment_seq)
);

CREATE TABLE IF NOT EXISTS arp_timers (
  tenant_kind TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  chain_id TEXT,
  segment_seq INTEGER,
  timer_id TEXT NOT NULL,
  wait_id TEXT NOT NULL,
  step_path TEXT NOT NULL DEFAULT '',
  group_id TEXT,
  scheduled_for TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'fired', 'cancelled')),
  creation_seq BIGINT NOT NULL DEFAULT 0,
  owner_id TEXT,
  lease_expires_at TIMESTAMPTZ,
  fencing_token BIGINT NOT NULL DEFAULT 0,
  fired_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT arp_timers_pkey PRIMARY KEY (tenant_kind, tenant_id, run_id, timer_id)
);

CREATE INDEX IF NOT EXISTS arp_timers_due_idx
  ON arp_timers (tenant_kind, tenant_id, run_id, status, scheduled_for);

CREATE INDEX IF NOT EXISTS arp_timers_global_due_idx
  ON arp_timers (status, scheduled_for);

-- --------------------------------------------------------------------- RLS
ALTER TABLE arp_history_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE arp_history_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_history_events;
CREATE POLICY tenancy_lax_default ON arp_history_events
  USING (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  )
  WITH CHECK (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  );

ALTER TABLE arp_segments ENABLE ROW LEVEL SECURITY;
ALTER TABLE arp_segments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_segments;
CREATE POLICY tenancy_lax_default ON arp_segments
  USING (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  )
  WITH CHECK (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  );

ALTER TABLE arp_timers ENABLE ROW LEVEL SECURITY;
ALTER TABLE arp_timers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_timers;
CREATE POLICY tenancy_lax_default ON arp_timers
  USING (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  )
  WITH CHECK (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  );
