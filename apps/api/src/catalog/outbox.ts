import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { outboxEvents } from "../db/schema.js";

/**
 * Transactional outbox (D3): domain code inserts events via
 * `emitOutbox` inside the same transaction as the state change, so an
 * event can never describe a change that rolled back (or go missing
 * after one committed). A relay drains unpublished rows oldest-first
 * and stamps `published_at` per row, guarded on the row still being
 * unpublished — drains are idempotent and safe to run concurrently.
 *
 * Consumption is at-least-once: when an `onEvent` consumer is given,
 * each row is handed to it BEFORE its stamp, and the drain stops at
 * the first failure, leaving that row (and every later row) pending
 * for the next drain. Consumers dedupe on the outbox event id, so the
 * replay after a crash between consume and stamp cannot duplicate
 * side effects. Without `onEvent` the legacy stamp-and-return
 * behavior is unchanged.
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

export interface OutboxDrainedEvent {
  id: string;
  organizationId: string;
  eventType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
}

export interface DrainOutboxResult {
  /** Rows stamped by this drain (0-row concurrent stamps are not counted). */
  delivered: number;
  ids: string[];
  events: OutboxDrainedEvent[];
  /** Id of the event whose consume (or stamp) failed, or null on full success. */
  failedAt: string | null;
  /** The consume/stamp error when `failedAt` is set. */
  error?: unknown;
}

interface PendingOutboxRow {
  id: string;
  organizationId: string;
  eventType: string;
  aggregateId: string;
  payload: unknown;
}

async function selectPending(db: Db, limit: number): Promise<PendingOutboxRow[]> {
  return db
    .select({
      id: outboxEvents.id,
      organizationId: outboxEvents.organizationId,
      eventType: outboxEvents.eventType,
      aggregateId: outboxEvents.aggregateId,
      payload: outboxEvents.payload,
    })
    .from(outboxEvents)
    .where(isNull(outboxEvents.publishedAt))
    .orderBy(asc(outboxEvents.createdAt), asc(outboxEvents.id))
    .limit(limit);
}

function toDrainedEvent(row: PendingOutboxRow): OutboxDrainedEvent {
  return {
    id: row.id,
    organizationId: row.organizationId,
    eventType: row.eventType,
    aggregateId: row.aggregateId,
    payload:
      row.payload !== null && typeof row.payload === "object" && !Array.isArray(row.payload)
        ? (row.payload as Record<string, unknown>)
        : {},
  };
}

/** Stamp one row if still unpublished; false when a concurrent drain beat us. */
async function stampPublished(db: Db, id: string, now: Date): Promise<boolean> {
  const updated = await db
    .update(outboxEvents)
    .set({ publishedAt: now })
    .where(and(eq(outboxEvents.id, id), isNull(outboxEvents.publishedAt)))
    .returning({ id: outboxEvents.id });
  return updated[0] !== undefined;
}

/**
 * Drain up to `limit` unpublished events (oldest first).
 *
 * Legacy mode (no `onEvent`): stamp each row and return the stamped
 * events, as before — a second drain never changes an existing stamp.
 *
 * At-least-once mode (`onEvent` given): each event is awaited through
 * `onEvent` BEFORE its row is stamped. If `onEvent` throws, the drain
 * stops immediately — the failed row and every later row stay pending
 * for the next drain — and returns what was stamped so far with
 * `failedAt`/`error` set instead of throwing. If a concurrent drain
 * stamps a row we already consumed, the event counts as consumed-ok
 * but is not included in `delivered`/`ids`/`events` (the rowCount of
 * our own guarded update decides).
 */
export async function drainOutbox(
  db: Db,
  opts: {
    limit?: number;
    now?: Date;
    onEvent?: (event: OutboxDrainedEvent) => void | Promise<void>;
  } = {},
): Promise<DrainOutboxResult> {
  const limit = opts.limit ?? 100;
  const now = opts.now ?? new Date();
  const pending = await selectPending(db, limit);
  const ids: string[] = [];
  const events: OutboxDrainedEvent[] = [];
  for (const row of pending) {
    const event = toDrainedEvent(row);
    if (opts.onEvent) {
      try {
        await opts.onEvent(event);
      } catch (error) {
        return { delivered: ids.length, ids, events, failedAt: event.id, error };
      }
    }
    let stamped: boolean;
    try {
      stamped = await stampPublished(db, row.id, now);
    } catch (error) {
      // Legacy drains surface stamp failures; consumer-mode drains
      // report them like consume failures so the row stays pending
      // and the replay dedupes instead of losing the event.
      if (!opts.onEvent) throw error;
      return { delivered: ids.length, ids, events, failedAt: event.id, error };
    }
    if (stamped) {
      ids.push(event.id);
      events.push(event);
    }
  }
  return { delivered: ids.length, ids, events, failedAt: null };
}

export interface OutboxRelayHandle {
  stop: () => void;
}

/**
 * Background relay: drains every 2s. The timer is unref'd so it never
 * keeps a process (or a test run) alive; overlapping ticks are
 * skipped. Errors are logged as one JSON line and never thrown.
 *
 * With `onDelivered`, consumption is at-least-once: the callback is
 * invoked per event through `drainOutbox`'s `onEvent` (wrapped as a
 * one-event batch to keep the existing signature), so a row is
 * stamped only after its callback succeeds. If the callback throws,
 * the tick stops at that event and the next tick retries it —
 * consumers dedupe on the outbox event id.
 */
export function startOutboxRelay(
  db: Db,
  opts: { onDelivered?: (events: OutboxDrainedEvent[]) => void | Promise<void> } = {},
): OutboxRelayHandle {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const onDelivered = opts.onDelivered;
      if (onDelivered) {
        const drained = await drainOutbox(db, {
          onEvent: async (event) => {
            await onDelivered([event]);
          },
        });
        if (drained.failedAt !== null) {
          console.error(
            JSON.stringify({
              msg: "outbox relay stopped at event; will retry next tick",
              eventId: drained.failedAt,
              error: String(drained.error).slice(0, 200),
            }),
          );
        }
      } else {
        await drainOutbox(db);
      }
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
