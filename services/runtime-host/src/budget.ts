/**
 * BudgetLedger implementations (SDK M5, migration 0004): PostgreSQL and
 * in-memory parity. Amounts are integer minor units (S-067); floats are
 * rejected. This is the RUN budget ledger (reserve/settle/release/escrow
 * split) — never real-money movement (ADR-0009: revenue leaves via the
 * RevenueLedger hook only).
 *
 * Atomicity: the PG reserve/settle/release/spend paths mutate the account
 * row with a conditional UPDATE (... WHERE reserved+spent+amt <= total)
 * inside the same transaction as the reservation-row write, so concurrent
 * reservers cannot overspend (red-team A2). The in-memory implementation
 * performs check+mutate synchronously with no await in between, giving the
 * same single-threaded atomicity.
 */
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import { resolvePgPool, type PgStoreOptions } from "./history-pg.js";
import {
  HostError,
  makeErrorBody,
  type BudgetLedger,
  type BudgetOpenInput,
  type BudgetReservation,
  type BudgetReserveInput,
  type BudgetSnapshot,
  type BudgetSplitResult,
  type RunKey,
  type TenantRef,
} from "./ports.js";

function fail(
  code: string,
  message: string,
  opts: { retryable?: boolean; subcode?: string; details?: Record<string, unknown> } = {},
): never {
  throw new HostError(makeErrorBody(code, message, opts));
}

function assertIntMinor(value: number, field: string, min: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    fail("invalid_argument", `${field} must be an integer >= ${min} minor units (no float money)`, { subcode: "invalid_amount" });
  }
  return value;
}

function accountKey(key: RunKey): string {
  return `${key.tenantKind}\u0000${key.tenantId}\u0000${key.runId}`;
}

interface AccountRec {
  currency: string;
  totalMinor: number;
  reservedMinor: number;
  spentMinor: number;
}

interface ReservationRec {
  reservationId: string;
  runKeyString: string;
  amountMinor: number;
  currency: string;
  purpose?: string;
  stepPath: string;
  childRunId?: string;
  status: "open" | "settled" | "released";
}

// ------------------------------------------------------------------ in-memory

export class InMemoryBudgetLedger implements BudgetLedger {
  private readonly accounts = new Map<string, AccountRec>();
  private readonly reservations = new Map<string, ReservationRec>();

  private snapshotOf(key: RunKey): BudgetSnapshot {
    const acc = this.accounts.get(accountKey(key)) as AccountRec;
    const reservations: BudgetReservation[] = [];
    for (const rec of this.reservations.values()) {
      if (rec.status === "open" && rec.runKeyString === accountKey(key)) {
        reservations.push({
          reservation_id: rec.reservationId,
          amount_minor: rec.amountMinor,
          currency: rec.currency,
          ...(rec.purpose !== undefined ? { purpose: rec.purpose } : {}),
        });
      }
    }
    return {
      currency: acc.currency,
      total_minor: acc.totalMinor,
      reserved_minor: acc.reservedMinor,
      spent_minor: acc.spentMinor,
      reservations,
    };
  }

  private requireAccount(key: RunKey): AccountRec {
    const acc = this.accounts.get(accountKey(key));
    if (acc === undefined) fail("not_found", "budget account not found for this run", { subcode: "budget_account_missing" });
    return acc;
  }

  private requireOpenReservation(key: RunKey, reservationId: string): ReservationRec {
    const rec = this.reservations.get(reservationId);
    if (rec === undefined || rec.status !== "open" || rec.runKeyString !== accountKey(key)) {
      fail("not_found", "unknown or closed reservation_id", { subcode: "reservation_not_open" });
    }
    return rec;
  }

  async open(key: RunKey, init: BudgetOpenInput): Promise<BudgetSnapshot> {
    assertIntMinor(init.totalMinor, "totalMinor", 0);
    const existing = this.accounts.get(accountKey(key));
    if (existing !== undefined) {
      if (existing.currency !== init.currency) {
        fail("invalid_argument", "budget currency mismatch for existing account", { subcode: "currency_mismatch" });
      }
      return this.snapshotOf(key);
    }
    this.accounts.set(accountKey(key), { currency: init.currency, totalMinor: init.totalMinor, reservedMinor: 0, spentMinor: 0 });
    return this.snapshotOf(key);
  }

  async reserve(key: RunKey, input: BudgetReserveInput): Promise<BudgetSnapshot> {
    assertIntMinor(input.amountMinor, "amountMinor", 1);
    const acc = this.requireAccount(key);
    if (input.currency !== undefined && input.currency !== acc.currency) {
      fail("invalid_argument", "budget currency mismatch", { subcode: "currency_mismatch" });
    }
    if (this.reservations.has(input.reservationId)) {
      fail("conflict", "reservation_id already exists", { subcode: "reservation_exists" });
    }
    if (acc.reservedMinor + acc.spentMinor + input.amountMinor > acc.totalMinor) {
      fail("budget_exceeded", "reservation exceeds available budget", { subcode: "budget_exceeded" });
    }
    acc.reservedMinor += input.amountMinor;
    this.reservations.set(input.reservationId, {
      reservationId: input.reservationId,
      runKeyString: accountKey(key),
      amountMinor: input.amountMinor,
      currency: acc.currency,
      ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
      stepPath: input.stepPath ?? "",
      status: "open",
    });
    return this.snapshotOf(key);
  }

  async settle(key: RunKey, reservationId: string, actualMinor: number): Promise<BudgetSnapshot> {
    assertIntMinor(actualMinor, "actualMinor", 0);
    const acc = this.requireAccount(key);
    const rec = this.requireOpenReservation(key, reservationId);
    if (actualMinor > rec.amountMinor) {
      fail("budget_exceeded", "settlement exceeds reservation amount", { subcode: "budget_exceeded" });
    }
    acc.spentMinor += actualMinor;
    acc.reservedMinor -= rec.amountMinor;
    rec.status = "settled";
    return this.snapshotOf(key);
  }

  async release(key: RunKey, reservationId: string, amountMinor?: number): Promise<BudgetSnapshot> {
    const acc = this.requireAccount(key);
    const rec = this.requireOpenReservation(key, reservationId);
    let amount = rec.amountMinor;
    if (amountMinor !== undefined) {
      assertIntMinor(amountMinor, "amountMinor", 1);
      amount = Math.min(amountMinor, rec.amountMinor);
    }
    rec.amountMinor -= amount;
    acc.reservedMinor -= amount;
    if (rec.amountMinor <= 0) rec.status = "released";
    return this.snapshotOf(key);
  }

  async split(parentKey: RunKey, childKey: RunKey, amountMinor: number, opts: { reservationId?: string; stepPath?: string } = {}): Promise<BudgetSplitResult> {
    assertIntMinor(amountMinor, "amountMinor", 0);
    const parent = this.requireAccount(parentKey);
    const existingChild = this.accounts.get(accountKey(childKey));
    if (existingChild !== undefined && existingChild.totalMinor !== amountMinor) {
      fail("conflict", "child budget account already exists with a different total", { subcode: "child_budget_exists" });
    }
    if (parent.reservedMinor + parent.spentMinor + amountMinor > parent.totalMinor) {
      fail("budget_exceeded", "split exceeds available parent budget", { subcode: "budget_exceeded" });
    }
    const reservationId = opts.reservationId ?? randomUUID();
    if (this.reservations.has(reservationId)) {
      fail("conflict", "reservation_id already exists", { subcode: "reservation_exists" });
    }
    if (existingChild === undefined) {
      this.accounts.set(accountKey(childKey), { currency: parent.currency, totalMinor: amountMinor, reservedMinor: 0, spentMinor: 0 });
    }
    parent.reservedMinor += amountMinor;
    if (amountMinor > 0) {
      this.reservations.set(reservationId, {
        reservationId,
        runKeyString: accountKey(parentKey),
        amountMinor,
        currency: parent.currency,
        purpose: `child_escrow:${childKey.runId}`,
        stepPath: opts.stepPath ?? "",
        childRunId: childKey.runId,
        status: "open",
      });
    }
    return { parent: this.snapshotOf(parentKey), child: this.snapshotOf(childKey), reservationId };
  }

  async spendDirect(key: RunKey, amountMinor: number): Promise<BudgetSnapshot> {
    assertIntMinor(amountMinor, "amountMinor", 0);
    const acc = this.requireAccount(key);
    if (amountMinor === 0) return this.snapshotOf(key);
    if (acc.reservedMinor + acc.spentMinor + amountMinor > acc.totalMinor) {
      fail("budget_exceeded", "spend exceeds available budget", { subcode: "budget_exceeded" });
    }
    acc.spentMinor += amountMinor;
    return this.snapshotOf(key);
  }

  async snapshot(key: RunKey): Promise<BudgetSnapshot | null> {
    if (!this.accounts.has(accountKey(key))) return null;
    return this.snapshotOf(key);
  }

  async releaseAll(key: RunKey): Promise<BudgetSnapshot> {
    const acc = this.requireAccount(key);
    for (const rec of this.reservations.values()) {
      if (rec.status === "open" && rec.runKeyString === accountKey(key)) rec.status = "released";
    }
    acc.reservedMinor = 0;
    return this.snapshotOf(key);
  }

  async resetAccount(key: RunKey, init: BudgetOpenInput): Promise<BudgetSnapshot> {
    assertIntMinor(init.totalMinor, "totalMinor", 0);
    const acc = this.accounts.get(accountKey(key));
    if (acc === undefined) return this.open(key, init);
    for (const rec of this.reservations.values()) {
      if (rec.status === "open" && rec.runKeyString === accountKey(key)) rec.status = "released";
    }
    acc.currency = init.currency;
    acc.totalMinor = init.totalMinor;
    acc.reservedMinor = 0;
    acc.spentMinor = 0;
    return this.snapshotOf(key);
  }

  async copyAccount(fromKey: RunKey, toKey: RunKey): Promise<BudgetSnapshot> {
    const from = this.requireAccount(fromKey);
    const existing = this.accounts.get(accountKey(toKey));
    if (existing === undefined) {
      this.accounts.set(accountKey(toKey), { currency: from.currency, totalMinor: from.totalMinor, reservedMinor: 0, spentMinor: from.spentMinor });
    }
    return this.snapshotOf(toKey);
  }

  async close(): Promise<void> {
    this.accounts.clear();
    this.reservations.clear();
  }
}

// ------------------------------------------------------------------ PostgreSQL

async function withTenantTx<T>(pool: Pool, tenant: TenantRef, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_kind', $1, true), set_config('app.tenant_id', $2, true)", [
      tenant.tenantKind,
      tenant.tenantId,
    ]);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

interface AccountRow {
  tenant_kind: string;
  tenant_id: string;
  run_id: string;
  currency: string;
  total_minor: string;
  reserved_minor: string;
  spent_minor: string;
}

interface ReservationRow {
  reservation_id: string;
  amount_minor: string;
  purpose: string | null;
}

const ACCOUNT_COLUMNS = "tenant_kind, tenant_id, run_id, currency, total_minor, reserved_minor, spent_minor";

async function readSnapshot(client: PoolClient, key: RunKey, acc: AccountRow): Promise<BudgetSnapshot> {
  const res = await client.query<ReservationRow>(
    "SELECT reservation_id, amount_minor, purpose FROM arp_budget_reservations WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3 AND status='open' ORDER BY created_at, reservation_id",
    [key.tenantKind, key.tenantId, key.runId],
  );
  return {
    currency: acc.currency,
    total_minor: Number(acc.total_minor),
    reserved_minor: Number(acc.reserved_minor),
    spent_minor: Number(acc.spent_minor),
    reservations: res.rows.map((r) => ({
      reservation_id: r.reservation_id,
      amount_minor: Number(r.amount_minor),
      currency: acc.currency,
      ...(r.purpose !== null ? { purpose: r.purpose } : {}),
    })),
  };
}

async function selectAccount(client: PoolClient, key: RunKey): Promise<AccountRow | null> {
  const res = await client.query<AccountRow>(`SELECT ${ACCOUNT_COLUMNS} FROM arp_budget_accounts WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3`, [
    key.tenantKind,
    key.tenantId,
    key.runId,
  ]);
  return res.rows[0] ?? null;
}

export class PgBudgetLedger implements BudgetLedger {
  readonly pool: Pool;
  private readonly ownedPool: boolean;

  constructor(opts: PgStoreOptions | string = {}) {
    const resolved = resolvePgPool(opts);
    this.pool = resolved.pool;
    this.ownedPool = resolved.owned;
  }

  async close(): Promise<void> {
    if (this.ownedPool) await this.pool.end();
  }

  async open(key: RunKey, init: BudgetOpenInput): Promise<BudgetSnapshot> {
    assertIntMinor(init.totalMinor, "totalMinor", 0);
    return withTenantTx(this.pool, key, async (client) => {
      await client.query(
        "INSERT INTO arp_budget_accounts (tenant_kind, tenant_id, run_id, currency, total_minor) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_kind, tenant_id, run_id) DO NOTHING",
        [key.tenantKind, key.tenantId, key.runId, init.currency, init.totalMinor],
      );
      const acc = (await selectAccount(client, key)) as AccountRow;
      if (acc.currency !== init.currency) {
        fail("invalid_argument", "budget currency mismatch for existing account", { subcode: "currency_mismatch" });
      }
      return readSnapshot(client, key, acc);
    });
  }

  async reserve(key: RunKey, input: BudgetReserveInput): Promise<BudgetSnapshot> {
    assertIntMinor(input.amountMinor, "amountMinor", 1);
    return withTenantTx(this.pool, key, async (client) => {
      const existing = await selectAccount(client, key);
      if (existing === null) fail("not_found", "budget account not found for this run", { subcode: "budget_account_missing" });
      if (input.currency !== undefined && input.currency !== existing.currency) {
        fail("invalid_argument", "budget currency mismatch", { subcode: "currency_mismatch" });
      }
      const dup = await client.query("SELECT reservation_id FROM arp_budget_reservations WHERE reservation_id=$1", [input.reservationId]);
      if (dup.rows[0] !== undefined) fail("conflict", "reservation_id already exists", { subcode: "reservation_exists" });
      const updated = await client.query<AccountRow>(
        `UPDATE arp_budget_accounts SET reserved_minor = reserved_minor + $4, updated_at = now()
         WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3 AND reserved_minor + spent_minor + $4 <= total_minor
         RETURNING ${ACCOUNT_COLUMNS}`,
        [key.tenantKind, key.tenantId, key.runId, input.amountMinor],
      );
      const acc = updated.rows[0];
      if (acc === undefined) {
        fail("budget_exceeded", "reservation exceeds available budget", { subcode: "budget_exceeded" });
      }
      await client.query(
        "INSERT INTO arp_budget_reservations (reservation_id, tenant_kind, tenant_id, run_id, amount_minor, purpose, step_path, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        [
          input.reservationId,
          key.tenantKind,
          key.tenantId,
          key.runId,
          input.amountMinor,
          input.purpose ?? null,
          input.stepPath ?? "",
          input.expiresAtIso ?? null,
        ],
      );
      return readSnapshot(client, key, acc);
    });
  }

  async settle(key: RunKey, reservationId: string, actualMinor: number): Promise<BudgetSnapshot> {
    assertIntMinor(actualMinor, "actualMinor", 0);
    return withTenantTx(this.pool, key, async (client) => {
      const res = await client.query<{ amount_minor: string; status: string }>(
        "SELECT amount_minor, status FROM arp_budget_reservations WHERE reservation_id=$1 AND tenant_kind=$2 AND tenant_id=$3 AND run_id=$4 FOR UPDATE",
        [reservationId, key.tenantKind, key.tenantId, key.runId],
      );
      const row = res.rows[0];
      if (row === undefined || row.status !== "open") {
        fail("not_found", "unknown or closed reservation_id", { subcode: "reservation_not_open" });
      }
      const amount = Number(row.amount_minor);
      if (actualMinor > amount) {
        fail("budget_exceeded", "settlement exceeds reservation amount", { subcode: "budget_exceeded" });
      }
      const updated = await client.query<AccountRow>(
        `UPDATE arp_budget_accounts SET spent_minor = spent_minor + $4, reserved_minor = reserved_minor - $5, updated_at = now()
         WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3 RETURNING ${ACCOUNT_COLUMNS}`,
        [key.tenantKind, key.tenantId, key.runId, actualMinor, amount],
      );
      await client.query("UPDATE arp_budget_reservations SET status='settled', settled_minor=$2, updated_at=now() WHERE reservation_id=$1", [
        reservationId,
        actualMinor,
      ]);
      return readSnapshot(client, key, updated.rows[0] as AccountRow);
    });
  }

  async release(key: RunKey, reservationId: string, amountMinor?: number): Promise<BudgetSnapshot> {
    return withTenantTx(this.pool, key, async (client) => {
      const res = await client.query<{ amount_minor: string; status: string }>(
        "SELECT amount_minor, status FROM arp_budget_reservations WHERE reservation_id=$1 AND tenant_kind=$2 AND tenant_id=$3 AND run_id=$4 FOR UPDATE",
        [reservationId, key.tenantKind, key.tenantId, key.runId],
      );
      const row = res.rows[0];
      if (row === undefined || row.status !== "open") {
        fail("not_found", "unknown or closed reservation_id", { subcode: "reservation_not_open" });
      }
      const held = Number(row.amount_minor);
      let amount = held;
      if (amountMinor !== undefined) {
        assertIntMinor(amountMinor, "amountMinor", 1);
        amount = Math.min(amountMinor, held);
      }
      const remaining = held - amount;
      const updated = await client.query<AccountRow>(
        `UPDATE arp_budget_accounts SET reserved_minor = reserved_minor - $4, updated_at = now()
         WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3 RETURNING ${ACCOUNT_COLUMNS}`,
        [key.tenantKind, key.tenantId, key.runId, amount],
      );
      await client.query("UPDATE arp_budget_reservations SET amount_minor=$2, status=$3, updated_at=now() WHERE reservation_id=$1", [
        reservationId,
        remaining,
        remaining <= 0 ? "released" : "open",
      ]);
      return readSnapshot(client, key, updated.rows[0] as AccountRow);
    });
  }

  async split(parentKey: RunKey, childKey: RunKey, amountMinor: number, opts: { reservationId?: string; stepPath?: string } = {}): Promise<BudgetSplitResult> {
    assertIntMinor(amountMinor, "amountMinor", 0);
    const tenant: TenantRef = { tenantKind: parentKey.tenantKind, tenantId: parentKey.tenantId };
    return withTenantTx(this.pool, tenant, async (client) => {
      const parent = await selectAccount(client, parentKey);
      if (parent === null) fail("not_found", "budget account not found for this run", { subcode: "budget_account_missing" });
      const existingChild = await selectAccount(client, childKey);
      if (existingChild !== null && Number(existingChild.total_minor) !== amountMinor) {
        fail("conflict", "child budget account already exists with a different total", { subcode: "child_budget_exists" });
      }
      const reservationId = opts.reservationId ?? randomUUID();
      if (amountMinor > 0) {
        const dup = await client.query("SELECT reservation_id FROM arp_budget_reservations WHERE reservation_id=$1", [reservationId]);
        if (dup.rows[0] !== undefined) fail("conflict", "reservation_id already exists", { subcode: "reservation_exists" });
      }
      const updated = await client.query<AccountRow>(
        `UPDATE arp_budget_accounts SET reserved_minor = reserved_minor + $4, updated_at = now()
         WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3 AND reserved_minor + spent_minor + $4 <= total_minor
         RETURNING ${ACCOUNT_COLUMNS}`,
        [parentKey.tenantKind, parentKey.tenantId, parentKey.runId, amountMinor],
      );
      const parentAcc = updated.rows[0];
      if (parentAcc === undefined) {
        fail("budget_exceeded", "split exceeds available parent budget", { subcode: "budget_exceeded" });
      }
      await client.query(
        "INSERT INTO arp_budget_accounts (tenant_kind, tenant_id, run_id, currency, total_minor) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_kind, tenant_id, run_id) DO NOTHING",
        [childKey.tenantKind, childKey.tenantId, childKey.runId, parentAcc.currency, amountMinor],
      );
      if (amountMinor > 0) {
        await client.query(
          "INSERT INTO arp_budget_reservations (reservation_id, tenant_kind, tenant_id, run_id, child_run_id, amount_minor, purpose, step_path) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
          [
            reservationId,
            parentKey.tenantKind,
            parentKey.tenantId,
            parentKey.runId,
            childKey.runId,
            amountMinor,
            `child_escrow:${childKey.runId}`,
            opts.stepPath ?? "",
          ],
        );
      }
      const childAcc = (await selectAccount(client, childKey)) as AccountRow;
      return {
        parent: await readSnapshot(client, parentKey, parentAcc),
        child: await readSnapshot(client, childKey, childAcc),
        reservationId: amountMinor > 0 ? reservationId : reservationId,
      };
    });
  }

  async spendDirect(key: RunKey, amountMinor: number): Promise<BudgetSnapshot> {
    assertIntMinor(amountMinor, "amountMinor", 0);
    return withTenantTx(this.pool, key, async (client) => {
      const existing = await selectAccount(client, key);
      if (existing === null) fail("not_found", "budget account not found for this run", { subcode: "budget_account_missing" });
      if (amountMinor === 0) return readSnapshot(client, key, existing);
      const updated = await client.query<AccountRow>(
        `UPDATE arp_budget_accounts SET spent_minor = spent_minor + $4, updated_at = now()
         WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3 AND reserved_minor + spent_minor + $4 <= total_minor
         RETURNING ${ACCOUNT_COLUMNS}`,
        [key.tenantKind, key.tenantId, key.runId, amountMinor],
      );
      const acc = updated.rows[0];
      if (acc === undefined) fail("budget_exceeded", "spend exceeds available budget", { subcode: "budget_exceeded" });
      return readSnapshot(client, key, acc);
    });
  }

  async snapshot(key: RunKey): Promise<BudgetSnapshot | null> {
    return withTenantTx(this.pool, key, async (client) => {
      const acc = await selectAccount(client, key);
      if (acc === null) return null;
      return readSnapshot(client, key, acc);
    });
  }

  async releaseAll(key: RunKey): Promise<BudgetSnapshot> {
    return withTenantTx(this.pool, key, async (client) => {
      await client.query(
        "UPDATE arp_budget_reservations SET status='released', updated_at=now() WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3 AND status='open'",
        [key.tenantKind, key.tenantId, key.runId],
      );
      const updated = await client.query<AccountRow>(
        `UPDATE arp_budget_accounts SET reserved_minor = 0, updated_at = now() WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3 RETURNING ${ACCOUNT_COLUMNS}`,
        [key.tenantKind, key.tenantId, key.runId],
      );
      const acc = updated.rows[0];
      if (acc === undefined) fail("not_found", "budget account not found for this run", { subcode: "budget_account_missing" });
      return readSnapshot(client, key, acc);
    });
  }

  async resetAccount(key: RunKey, init: BudgetOpenInput): Promise<BudgetSnapshot> {
    assertIntMinor(init.totalMinor, "totalMinor", 0);
    return withTenantTx(this.pool, key, async (client) => {
      await client.query(
        "UPDATE arp_budget_reservations SET status='released', updated_at=now() WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3 AND status='open'",
        [key.tenantKind, key.tenantId, key.runId],
      );
      const updated = await client.query<AccountRow>(
        `INSERT INTO arp_budget_accounts (tenant_kind, tenant_id, run_id, currency, total_minor, reserved_minor, spent_minor)
         VALUES ($1,$2,$3,$4,$5,0,0)
         ON CONFLICT (tenant_kind, tenant_id, run_id)
         DO UPDATE SET currency=EXCLUDED.currency, total_minor=EXCLUDED.total_minor, reserved_minor=0, spent_minor=0, updated_at=now()
         RETURNING ${ACCOUNT_COLUMNS}`,
        [key.tenantKind, key.tenantId, key.runId, init.currency, init.totalMinor],
      );
      return readSnapshot(client, key, updated.rows[0] as AccountRow);
    });
  }

  async copyAccount(fromKey: RunKey, toKey: RunKey): Promise<BudgetSnapshot> {
    const tenant: TenantRef = { tenantKind: fromKey.tenantKind, tenantId: fromKey.tenantId };
    return withTenantTx(this.pool, tenant, async (client) => {
      const from = await selectAccount(client, fromKey);
      if (from === null) fail("not_found", "budget account not found for this run", { subcode: "budget_account_missing" });
      await client.query(
        "INSERT INTO arp_budget_accounts (tenant_kind, tenant_id, run_id, currency, total_minor, reserved_minor, spent_minor) VALUES ($1,$2,$3,$4,$5,0,$6) ON CONFLICT (tenant_kind, tenant_id, run_id) DO NOTHING",
        [toKey.tenantKind, toKey.tenantId, toKey.runId, from.currency, from.total_minor, from.spent_minor],
      );
      const to = (await selectAccount(client, toKey)) as AccountRow;
      return readSnapshot(client, toKey, to);
    });
  }
}
