-- M4 follow-up: widen the FTS document to include canDo/limitations/
-- tools/permissions/pricing (fields users actually search). Drops and
-- recreates the 0003 index with the expanded expression so the planner
-- can use it for the same expression the service queries with.
DROP INDEX IF EXISTS agent_versions_search_fts_idx;--> statement-breakpoint
CREATE INDEX agent_versions_search_fts_idx ON agent_versions USING GIN (
  to_tsvector('english',
    coalesce(manifest->>'name', '') || ' ' ||
    coalesce(manifest->>'tagline', '') || ' ' ||
    coalesce(manifest->>'description', '') || ' ' ||
    coalesce(manifest->'categories' #>> '{}', '') || ' ' ||
    coalesce(manifest->'canDo' #>> '{}', '') || ' ' ||
    coalesce(manifest->'limitations' #>> '{}', '') || ' ' ||
    coalesce(manifest->'toolsUsed' #>> '{}', '') || ' ' ||
    coalesce(manifest->'permissions' #>> '{}', '') || ' ' ||
    coalesce(manifest->'pricing'->>'model', '') || ' ' ||
    coalesce(manifest->'pricing'->>'displayText', '') || ' ' ||
    coalesce(manifest->'publisher'->>'name', ''))
);
