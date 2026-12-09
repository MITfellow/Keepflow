-- Rollback for 0001_arp_history (apply manually in a transaction after
-- backup; irreversible for history rows — export before running).
DROP POLICY IF EXISTS tenancy_lax_default ON arp_timers;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_segments;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_history_events;
ALTER TABLE arp_timers NO FORCE ROW LEVEL SECURITY;
ALTER TABLE arp_segments NO FORCE ROW LEVEL SECURITY;
ALTER TABLE arp_history_events NO FORCE ROW LEVEL SECURITY;
ALTER TABLE arp_timers DISABLE ROW LEVEL SECURITY;
ALTER TABLE arp_segments DISABLE ROW LEVEL SECURITY;
ALTER TABLE arp_history_events DISABLE ROW LEVEL SECURITY;
DROP TABLE IF EXISTS arp_timers;
DROP TABLE IF EXISTS arp_segments;
DROP TABLE IF EXISTS arp_history_events;
