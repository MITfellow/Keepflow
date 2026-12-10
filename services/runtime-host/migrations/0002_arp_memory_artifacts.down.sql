-- Rollback for 0002_arp_memory_artifacts (apply manually in a transaction
-- after backup; irreversible for memory/artifact rows -- export before running).
DROP POLICY IF EXISTS tenancy_lax_default ON arp_artifacts;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_memory_entries;
ALTER TABLE arp_artifacts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE arp_memory_entries NO FORCE ROW LEVEL SECURITY;
ALTER TABLE arp_artifacts DISABLE ROW LEVEL SECURITY;
ALTER TABLE arp_memory_entries DISABLE ROW LEVEL SECURITY;
DROP TABLE IF EXISTS arp_artifacts;
DROP TABLE IF EXISTS arp_memory_entries;
