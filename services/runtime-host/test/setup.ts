/**
 * Global test setup (D13 fresh-clone fix): live-PG suites assume the
 * runtime-host schema (migrations 0001-0004) exists on DATABASE_URL.
 * Historically the long-lived dev DB had them applied manually, so a
 * fresh database failed 13 tests with missing-relation errors. These
 * migrations are idempotent (IF NOT EXISTS throughout), so applying
 * them here makes every live-PG suite self-sufficient on any database.
 *
 * Test files run in parallel processes, so application is serialized
 * with a session advisory lock — concurrent DDL otherwise deadlocks.
 */
import { readFileSync } from "node:fs";
import { Pool } from "pg";

const MIGRATIONS = [
  "0001_arp_history.sql",
  "0002_arp_memory_artifacts.sql",
  "0003_arp_memory_labels.sql",
  "0004_arp_budgets_triggers.sql",
];
const LOCK_KEY = 727_272_727;

const url = process.env.DATABASE_URL;
if (url) {
  const pool = new Pool({ connectionString: url });
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    try {
      for (const file of MIGRATIONS) {
        const sql = readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8");
        await client.query(sql);
      }
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
    }
  } finally {
    client.release();
    await pool.end();
  }
}
