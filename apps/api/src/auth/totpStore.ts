import { and, eq, sql } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { userTotp } from "../db/schema.js";
import type {
  StoredTwoFactor,
  TwoFactorStore,
  TwoFactorStoreWrite,
} from "../routes/twoFactor.js";

/**
 * PostgreSQL-backed TwoFactorStore (D1 coordinator wiring) over the
 * `user_totp` table (migration 0018).
 *
 * - save() is a single-row upsert keyed by user_id.
 * - consumeRecovery() is atomic: one UPDATE removes the hash iff it is
 *   present (`hash = ANY(recovery_hashes)`), so concurrent redemptions
 *   of the same code produce exactly one winner.
 * - Secrets are stored only as gateway-vault envelopes (the route
 *   layer encrypts before calling save); this store never sees
 *   plaintext base32.
 */
export function createDbTwoFactorStore(databaseUrl?: string): TwoFactorStore {
  const requireDb = () => {
    const db = getDb(databaseUrl);
    if (!db) throw new Error("two-factor store: database not configured");
    return db;
  };
  return {
    async get(userId: string): Promise<StoredTwoFactor | null> {
      const db = requireDb();
      const [row] = await db
        .select({
          secretEncrypted: userTotp.secretEncrypted,
          recoveryHashes: userTotp.recoveryHashes,
          verifiedAt: userTotp.verifiedAt,
          lastUsedStep: userTotp.lastUsedStep,
        })
        .from(userTotp)
        .where(eq(userTotp.userId, userId));
      if (!row) return null;
      return {
        secretEncrypted: row.secretEncrypted ?? null,
        recoveryHashes: row.recoveryHashes ?? [],
        verifiedAt: row.verifiedAt ? row.verifiedAt.toISOString() : null,
        lastUsedStep: row.lastUsedStep ?? null,
      };
    },

    async save(userId: string, data: TwoFactorStoreWrite): Promise<void> {
      const db = requireDb();
      const values = {
        userId,
        secretEncrypted: data.secretEncrypted,
        recoveryHashes: data.recoveryHashes,
        verifiedAt: data.verifiedAt ? new Date(data.verifiedAt) : null,
        lastUsedStep: data.lastUsedStep,
        updatedAt: new Date(),
      };
      await db
        .insert(userTotp)
        .values(values)
        .onConflictDoUpdate({
          target: userTotp.userId,
          set: {
            secretEncrypted: values.secretEncrypted,
            recoveryHashes: values.recoveryHashes,
            verifiedAt: values.verifiedAt,
            lastUsedStep: values.lastUsedStep,
            updatedAt: values.updatedAt,
          },
        });
    },

    async consumeRecovery(userId: string, hash: string): Promise<boolean> {
      const db = requireDb();
      const rows = await db
        .update(userTotp)
        .set({
          recoveryHashes: sql`array_remove(${userTotp.recoveryHashes}, ${hash})`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(userTotp.userId, userId),
            sql`${hash} = ANY(${userTotp.recoveryHashes})`,
          ),
        )
        .returning({ userId: userTotp.userId });
      return rows.length > 0;
    },
  };
}
