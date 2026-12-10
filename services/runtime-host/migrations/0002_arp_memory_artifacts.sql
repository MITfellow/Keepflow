-- ARP runtime-host M4: memory entries + artifacts (additive, idempotent).
-- Apply in a transaction after backup, e.g. (no psql on dev hosts; any pg
-- client works):
--   node -e "const{Pool}=require('pg');const fs=require('fs');const p=new Pool({connectionString:process.env.DATABASE_URL});p.query(fs.readFileSync('migrations/0002_arp_memory_artifacts.sql','utf8')).then(async()=>{await p.end()})"
-- Re-running is safe: every statement is IF NOT EXISTS / DROP POLICY IF EXISTS.
--
-- Memory payloads are stored inline as JSONB (dev scale). Oversize RESULTS
-- are spilled by the coordinator into arp_artifacts as {$artifact,sha256,
-- bytes} refs; a future object-store extraction moves the `data` column
-- behind the same ArtifactStore port without changing the wire contract
-- (see README "Artifact storage").
--
-- Tenancy / RLS mirrors 0001_arp_history.sql exactly: lax GUCs
-- 'app.tenant_kind' / 'app.tenant_id' unset or empty -> lax pass; either set
-- -> only that tenant's rows are visible/writable. PgMemoryStore /
-- PgArtifactStore set both GUCs transaction-locally on every operation.
-- Service-layer tenant/scope checks (host-derived scope_key) remain the
-- primary boundary; RLS is defence in depth.

CREATE TABLE IF NOT EXISTS arp_memory_entries (
  tenant_kind TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  namespace TEXT NOT NULL CHECK (namespace IN ('run', 'session', 'user', 'agent', 'team')),
  scope_key TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json JSONB NOT NULL,
  labels TEXT[] NOT NULL DEFAULT '{}',
  version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT arp_memory_entries_pkey PRIMARY KEY (tenant_kind, tenant_id, namespace, scope_key, key)
);

CREATE INDEX IF NOT EXISTS arp_memory_entries_labels_gin_idx
  ON arp_memory_entries USING GIN (labels);

CREATE INDEX IF NOT EXISTS arp_memory_entries_expires_idx
  ON arp_memory_entries (tenant_kind, tenant_id, expires_at)
  WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS arp_artifacts (
  tenant_kind TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
  content_type TEXT,
  data BYTEA NOT NULL,
  labels TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT arp_artifacts_pkey PRIMARY KEY (tenant_kind, tenant_id, artifact_id),
  CONSTRAINT arp_artifacts_tenant_sha256_unique UNIQUE (tenant_kind, tenant_id, sha256)
);

CREATE INDEX IF NOT EXISTS arp_artifacts_tenant_created_idx
  ON arp_artifacts (tenant_kind, tenant_id, created_at);

-- --------------------------------------------------------------------- RLS
ALTER TABLE arp_memory_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE arp_memory_entries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_memory_entries;
CREATE POLICY tenancy_lax_default ON arp_memory_entries
  USING (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  )
  WITH CHECK (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  );

ALTER TABLE arp_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE arp_artifacts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_artifacts;
CREATE POLICY tenancy_lax_default ON arp_artifacts
  USING (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  )
  WITH CHECK (
    (CASE WHEN current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '' THEN true ELSE tenant_id = current_setting('app.tenant_id', true) END)
    AND (CASE WHEN current_setting('app.tenant_kind', true) IS NULL OR current_setting('app.tenant_kind', true) = '' THEN true ELSE tenant_kind = current_setting('app.tenant_kind', true) END)
  );
