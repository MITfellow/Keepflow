import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import { creditHolds, ledgerEntries } from "../db/schema.js";

/**
 * Double-entry ledger + credit holds (M8).
 * Every transaction posts a balanced pair sharing one txId:
 *   credits +amount  /  clearing −amount     (top-up, redemption)
 *   credits −amount  /  revenue +amount      (run capture)
 *   revenue +amount  /  clearing −amount     (subscription charge)
 * Invariant (property-tested): Σ per txId = 0; credits balance is the
 * spendable net of the credits account; holds reserve against it
 * without moving money until capture.
 */

export type LedgerAccount = "credits" | "revenue" | "clearing";

export interface LedgerEntryView {
  txId: string;
  account: string;
  amountMinor: number;
}

export function isBalanced(entries: LedgerEntryView[]): boolean {
  const byTx = new Map<string, number>();
  for (const e of entries) byTx.set(e.txId, (byTx.get(e.txId) ?? 0) + e.amountMinor);
  return [...byTx.values()].every((sum) => sum === 0);
}

export function creditsBalance(entries: LedgerEntryView[]): number {
  return entries.filter((e) => e.account === "credits").reduce((a, e) => a + e.amountMinor, 0);
}

export function availableBalance(balance: number, heldMinor: number): number {
  return balance - heldMinor;
}

export class BillingError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BillingError";
  }
}

export async function postTransaction(
  db: Db,
  input: {
    workspaceId: string;
    kind: string;
    label: string;
    amountMinor: number;
    currency?: string;
    idempotencyKey?: string;
    from: LedgerAccount;
    to: LedgerAccount;
    actor?: string;
  },
): Promise<{ txId: string; deduped: boolean }> {
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new BillingError("validation_error", "amountMinor must be a positive integer (minor units).");
  }
  if (input.from === input.to) {
    throw new BillingError("validation_error", "from and to accounts must differ.");
  }
  if (input.idempotencyKey) {
    const existing = await db
      .select({ txId: ledgerEntries.txId })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.idempotencyKey, input.idempotencyKey))
      .limit(1);
    if (existing[0]?.txId) return { txId: existing[0].txId, deduped: true };
  }

  const txId = randomUUID();
  const currency = input.currency ?? "USD";
  try {
    await db.insert(ledgerEntries).values([
      {
        workspaceId: input.workspaceId,
        account: input.to,
        txId,
        kind: input.kind,
        label: input.label,
        amountMinor: input.amountMinor,
        currency,
        idempotencyKey: input.idempotencyKey ?? null,
      },
      {
        workspaceId: input.workspaceId,
        account: input.from,
        txId,
        kind: input.kind,
        label: input.label,
        amountMinor: -input.amountMinor,
        currency,
        idempotencyKey: input.idempotencyKey ?? null,
      },
    ]);
  } catch (e) {
    // Unique-violation race on the idempotency key: the winner posted;
    // return its tx instead of double-posting.
    if (input.idempotencyKey && (e as { code?: string }).code === "23505") {
      const winner = await db
        .select({ txId: ledgerEntries.txId })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.idempotencyKey, input.idempotencyKey))
        .limit(1);
      if (winner[0]?.txId) return { txId: winner[0].txId, deduped: true };
    }
    throw e;
  }

  if (input.actor) {
    await recordAudit(db, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      action: `ledger.${input.kind}`,
      target: "ledger_transaction",
      inputSummary: { amountMinor: input.amountMinor, from: input.from, to: input.to },
      result: "ok",
    });
  }
  return { txId, deduped: false };
}

export async function workspaceEntries(db: Db, workspaceId: string): Promise<LedgerEntryView[]> {
  const rows = await db
    .select()
    .from(ledgerEntries)
    .where(eq(ledgerEntries.workspaceId, workspaceId))
    .orderBy(asc(ledgerEntries.createdAt));
  return rows.map((r) => ({ txId: r.txId, account: r.account, amountMinor: r.amountMinor }));
}

export async function getBalance(db: Db, workspaceId: string): Promise<number> {
  const entries = await workspaceEntries(db, workspaceId);
  return creditsBalance(entries);
}

export async function activeHoldsMinor(db: Db, workspaceId: string): Promise<number> {
  const rows = await db
    .select()
    .from(creditHolds)
    .where(and(eq(creditHolds.workspaceId, workspaceId), eq(creditHolds.state, "held")));
  return rows.reduce((a, h) => a + h.amountMinor, 0);
}

export async function availableCredits(db: Db, workspaceId: string): Promise<number> {
  return availableBalance(await getBalance(db, workspaceId), await activeHoldsMinor(db, workspaceId));
}

export async function holdCredits(
  db: Db,
  input: {
    workspaceId: string;
    amountMinor: number;
    runId?: string | null;
    idempotencyKey?: string;
    actor?: string;
  },
) {
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new BillingError("validation_error", "amountMinor must be a positive integer (minor units).");
  }
  if (input.idempotencyKey) {
    const existing = await db
      .select()
      .from(creditHolds)
      .where(eq(creditHolds.idempotencyKey, input.idempotencyKey))
      .limit(1);
    if (existing[0]) return existing[0];
  }
  // Serialize balance-check + insert per workspace (advisory lock) so
  // parallel holds cannot each pass against the same available balance.
  const row = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${input.workspaceId}))`);
    if (input.idempotencyKey) {
      const raced = await tx
        .select()
        .from(creditHolds)
        .where(eq(creditHolds.idempotencyKey, input.idempotencyKey))
        .limit(1);
      if (raced[0]) return raced[0];
    }
    const entries = await tx
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.workspaceId, input.workspaceId));
    const balance = creditsBalance(
      entries.map((e) => ({ txId: e.txId, account: e.account, amountMinor: e.amountMinor })),
    );
    const heldRows = await tx
      .select()
      .from(creditHolds)
      .where(and(eq(creditHolds.workspaceId, input.workspaceId), eq(creditHolds.state, "held")));
    const held = heldRows.reduce((a, h) => a + h.amountMinor, 0);
    const available = availableBalance(balance, held);
    if (input.amountMinor > available) {
      throw new BillingError(
        "insufficient_credits",
        `Insufficient credits: need ${input.amountMinor}, available ${available} (minor units). Top up first.`,
      );
    }
    const [inserted] = await tx
      .insert(creditHolds)
      .values({
        workspaceId: input.workspaceId,
        runId: input.runId ?? null,
        amountMinor: input.amountMinor,
        state: "held",
        idempotencyKey: input.idempotencyKey ?? null,
      })
      .returning();
    if (!inserted) throw new Error("hold insert returned nothing");
    return inserted;
  });
  if (input.actor) {
    await recordAudit(db, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      action: "credits.held",
      target: "credit_hold",
      inputSummary: { amountMinor: input.amountMinor, runId: input.runId ?? null },
      result: "ok",
    });
  }
  return row;
}

export async function captureHold(
  db: Db,
  input: { holdId: string; actualMinor: number; actor?: string },
) {
  const rows = await db.select().from(creditHolds).where(eq(creditHolds.id, input.holdId));
  const hold = rows[0];
  if (!hold) throw new BillingError("not_found", "Hold not found.");
  if (hold.state !== "held") {
    throw new BillingError("conflict", `Hold already ${hold.state}.`);
  }
  if (!Number.isInteger(input.actualMinor) || input.actualMinor < 0 || input.actualMinor > hold.amountMinor) {
    throw new BillingError("validation_error", "actualMinor must be between 0 and the held amount.");
  }
  // Atomic claim: only one concurrent capture can transition held→captured.
  const claimed = await db
    .update(creditHolds)
    .set({ state: "captured", capturedMinor: input.actualMinor, updatedAt: new Date() })
    .where(and(eq(creditHolds.id, hold.id), eq(creditHolds.state, "held")))
    .returning({ id: creditHolds.id });
  if (!claimed[0]) {
    const again = await db.select().from(creditHolds).where(eq(creditHolds.id, hold.id));
    throw new BillingError("conflict", `Hold already ${again[0]?.state ?? "unknown"}.`);
  }
  if (input.actualMinor > 0) {
    await postTransaction(db, {
      workspaceId: hold.workspaceId,
      kind: "run_capture",
      label: `Run capture ${hold.id.slice(0, 8)}`,
      amountMinor: input.actualMinor,
      from: "credits",
      to: "revenue",
      idempotencyKey: `capture:${hold.id}`,
    });
  }
  if (input.actor) {
    await recordAudit(db, {
      workspaceId: hold.workspaceId,
      actor: input.actor,
      action: "credits.captured",
      target: "credit_hold",
      inputSummary: { heldMinor: hold.amountMinor, capturedMinor: input.actualMinor },
      result: "ok",
    });
  }
  return { ...hold, state: "captured", capturedMinor: input.actualMinor };
}

export async function releaseHold(db: Db, input: { holdId: string; actor?: string }) {
  const rows = await db.select().from(creditHolds).where(eq(creditHolds.id, input.holdId));
  const hold = rows[0];
  if (!hold) throw new BillingError("not_found", "Hold not found.");
  if (hold.state !== "held") {
    throw new BillingError("conflict", `Hold already ${hold.state}.`);
  }
  const claimed = await db
    .update(creditHolds)
    .set({ state: "released", updatedAt: new Date() })
    .where(and(eq(creditHolds.id, hold.id), eq(creditHolds.state, "held")))
    .returning({ id: creditHolds.id });
  if (!claimed[0]) {
    const again = await db.select().from(creditHolds).where(eq(creditHolds.id, hold.id));
    throw new BillingError("conflict", `Hold already ${again[0]?.state ?? "unknown"}.`);
  }
  if (input.actor) {
    await recordAudit(db, {
      workspaceId: hold.workspaceId,
      actor: input.actor,
      action: "credits.released",
      target: "credit_hold",
      inputSummary: { amountMinor: hold.amountMinor },
      result: "ok",
    });
  }
  return { ...hold, state: "released" };
}
