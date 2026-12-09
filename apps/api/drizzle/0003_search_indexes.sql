-- M4 search indexes: FTS + trigram over the JSONB manifest.
-- Expression indexes verified against PostgreSQL 18 (no schema change
-- needed; manifest fields are extracted in the index expressions).
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS agent_versions_search_fts_idx ON agent_versions USING GIN (
  to_tsvector('english',
    coalesce(manifest->>'name', '') || ' ' ||
    coalesce(manifest->>'tagline', '') || ' ' ||
    coalesce(manifest->>'description', '') || ' ' ||
    coalesce(manifest->'categories' #>> '{}', '') || ' ' ||
    coalesce(manifest->'publisher'->>'name', ''))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS agent_versions_name_trgm_idx ON agent_versions USING GIN (
  (coalesce(manifest->>'name', '') || ' ' || coalesce(manifest->>'tagline', '')) gin_trgm_ops
);
