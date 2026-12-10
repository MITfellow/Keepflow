-- Rollback for 0004_arp_budgets_triggers (apply manually in a transaction
-- after backup; irreversible for budget/trigger rows -- export before running).
DROP POLICY IF EXISTS tenancy_lax_default ON arp_dead_letters;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_triggers;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_budget_reservations;
DROP POLICY IF EXISTS tenancy_lax_default ON arp_budget_accounts;
ALTER TABLE arp_dead_letters NO FORCE ROW LEVEL SECURITY;
ALTER TABLE arp_triggers NO FORCE ROW LEVEL SECURITY;
ALTER TABLE arp_budget_reservations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE arp_budget_accounts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE arp_dead_letters DISABLE ROW LEVEL SECURITY;
ALTER TABLE arp_triggers DISABLE ROW LEVEL SECURITY;
ALTER TABLE arp_budget_reservations DISABLE ROW LEVEL SECURITY;
ALTER TABLE arp_budget_accounts DISABLE ROW LEVEL SECURITY;
DROP TABLE IF EXISTS arp_dead_letters;
DROP TABLE IF EXISTS arp_triggers;
DROP TABLE IF EXISTS arp_budget_reservations;
DROP TABLE IF EXISTS arp_budget_accounts;
