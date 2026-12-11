-- Rollback for 0034_devices (companion down file; drizzle-kit
-- migrations here are up-only, so this is applied manually with psql
-- in a transaction after backup — never partially).
DROP TABLE IF EXISTS "devices";
