// @ts-nocheck
import { Pool } from "pg";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema.js";

/**
 * Database client (M0). One pool per process; connections come only
 * from DATABASE_URL (validated env, never hardcoded credentials).
 * `ping` backs /readyz: SELECT 1 with a hard timeout so readiness
 * fails closed instead of hanging.
 */
export type Db = NodePgDatabase<typeof schema>;

let pool: Pool | null = null;
let db: Db | null = null;

export function getDb(databaseUrl: string | undefined): Db | null {
  if (!databaseUrl) return null;
  if (!pool) {
    pool = new Pool({ connectionString: databaseUrl, max: 10 });
    db = drizzle(pool, { schema });
  }
  return db;
}

export async function pingDb(databaseUrl: string | undefined): Promise<boolean> {
  if (!databaseUrl) return false;
  const client = getDb(databaseUrl);
  if (!client || !pool) return false;
  try {
    const conn = await Promise.race([
      pool.connect(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("db connect timeout")), 2000),
      ),
    ]);
    try {
      await conn.query("SELECT 1");
      return true;
    } finally {
      conn.release();
    }
  } catch {
    return false;
  }
}

export async function closeDb(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
    db = null;
  }
}
