-- 0026 security provenance columns (independent D2-D5 review follow-ups):
-- archive_hash binds the exact submitted ZIP bytes to the version row;
-- eval_results provenance (suite_id/organization_id) replaces name-only
-- attribution so storefront/gate reads can join to eval_runs precisely.
ALTER TABLE agent_versions ADD COLUMN archive_hash text;
ALTER TABLE eval_results ADD COLUMN suite_id uuid REFERENCES eval_suites(id) ON DELETE RESTRICT;
ALTER TABLE eval_results ADD COLUMN organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT;
CREATE INDEX eval_results_suite_idx ON eval_results (suite_id, created_at DESC);
CREATE INDEX eval_results_org_idx ON eval_results (organization_id, created_at DESC);
