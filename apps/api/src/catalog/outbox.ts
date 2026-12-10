import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { outboxEvents } from "../db/schema.js";

/**
 * Transactional outbox (D3): domain code inserts events via
 * `emitOutbox` inside the same transaction as the state change, so an
 * event can never describe a change that rolled back (or go missing
 * after one committed). A relay drains unpublished rows and stamps
 * `published_at` per row, guarded on the row still being unpublished
 * — drains are idempotent and safe to run concurrently.
 *
 * Like the rest of the codebase, a transaction handle is passed as
 * `tx as unknown as Db`.
 */

export interface OutboxEventInput {
  organizationId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload?: Record<string, unknown>;
}

/**
 * Insert events (db or tx) in one batch; returns the new ids in order.
 * Rows are stamped 1 ms apart within the batch: a multi-row insert in
 * one transaction would otherwise share the transaction's now(), and
 * (created_at, id) ordering could not reproduce emission order.
 */
export async function emitOutbox(
  db: Db,
  rows: readonly OutboxEventInput[],
): Promise<string[]> {
  if (rows.length === 0) return [];
  const base = Date.now();
  const inserted = await db
    .insert(outboxEvents)
    .values(
      rows.map((r, i) => ({
        organizationId: r.organizationId,
        aggregateType: r.aggregateType,
        aggregateId: r.aggregateId,
        eventType: r.eventType,
        payload: r.payload ?? {},
        createdAt: new Date(base + i),
      })),
    )
    .returning({ id: outboxEvents.id });
  return inserted.map((r) => r.id);
}

export interface DrainOutboxResult {
  delivered: number;
  ids: string[];
}

/**
 * Stamp up to `limit` unpublished events (oldest first) as published
 * at `now`. Each row is updated only where still unpublished, so a
 * second drain never changes an existing stamp.
 */
export async function drainOutbox(
  db: Db,
  opts: { limit?: number; now?: Date } = {},
): Promise<DrainOutboxResult> {
  const limit = opts.limit ?? 100;
  const now = opts.now ?? new Date();
  const pending = await db
    .select({ id: outboxEvents.id })
    .from(outboxEvents)
    .where(isNull(outboxEvents.publishedAt))
    .orderBy(asc(outboxEvents.createdAt), asc(outboxEvents.id))
    .limit(limit);
  const ids: string[] = [];
  for (const row of pending) {
    const updated = await db
      .update(outboxEvents)
      .set({ publishedAt: now })
      .where(and(eq(outboxEvents.id, row.id), isNull(outboxEvents.publishedAt)))
      .returning({ id: outboxEvents.id });
    if (updated[0]) ids.push(updated[0].id);
  }
  return { delivered: ids.length, ids };
}

export interface OutboxRelayHandle {
  stop: () => void;
}

/**
 * Background relay: drains every 2s. The timer is unref'd so it never
 * keeps a process (or a test run) alive; overlapping ticks are
 * skipped. Errors are logged as one JSON line and never thrown.
 */
export function startOutboxRelay(db: Db): OutboxRelayHandle {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await drainOutbox(db);
    } catch (err) {
      console.error(
        JSON.stringify({ msg: "outbox relay error", error: String(err).slice(0, 200) }),
      );
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, 2000);
  timer.unref();
  return {
    stop: () => {
      clearInterval(timer);
    },
  };
}
