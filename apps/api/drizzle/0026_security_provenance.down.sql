DROP INDEX IF EXISTS eval_results_org_idx;
DROP INDEX IF EXISTS eval_results_suite_idx;
ALTER TABLE eval_results DROP COLUMN organization_id;
ALTER TABLE eval_results DROP COLUMN suite_id;
ALTER TABLE agent_versions DROP COLUMN archive_hash;
