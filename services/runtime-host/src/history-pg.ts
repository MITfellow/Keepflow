/**
 * PostgreSQL HistoryStore (SDK M3) against migration
 * 0001_arp_history.sql (`arp_history_events` + `arp_segments`).
 *
 * Semantics mirror InMemoryHistoryStore exactly (same port, same byte
 * accounting via arp-spec canonicalBytes; byte_len is persisted per row
 * and byteTotal is a SUM over it). Differences are durability only:
 *  - append takes a per-run advisory lock (pg_advisory_xact_lock over
 *    hashtext of the tenant+run key) inside ONE transaction, reads
 *    MAX(event_seq), checks expectedLastSeq, then inserts — concurrent
 *    appends from two processes are serialized, so each seq has exactly
 *    one winner and seqs stay contiguous (no gaps, no duplicates; the
 *    optimistic loser gets HistoryConflictError).
 *  - closeSegmentAndCreateSuccessor performs the continueAsNew close
 *    event insert + successor segment registration (+ successor E[0]
 *    header) in that same single transaction (04 §8.2 atomicity).
 *  - every tenant-scoped transaction sets the lax-RLS GUCs
 *    (app.tenant_kind/app.tenant_id, transaction-local) mirroring
 *    apps/api 0017; see the migration header for the honest limits.
 *
 * The pool is caller-owned when a Pool instance is passed (close() is
 * then a no-op for it); string/env construction owns its pool.
 */
import { Pool, type PoolClient } from "pg";

import { canonicalBytes } from "@agentstore/arp-spec/canonical";

import {
  HistoryConflictError,
  type HistoryAppendOptions,
  type HistoryAppendResult,
  type HistoryEventDraft,
  type HistoryReadResult,
  type HistoryStore,
  type RunKey,
  type SegmentCloseInput,
  type SegmentCloseResult,
  type SegmentRecord,
  type StoredHistoryEvent,
  type TenantRef,
} from "./ports.js";

export interface PgStoreOptions {
  connectionString?: string;
  pool?: Pool;
  max?: number;
}

/** Resolve (or create) a pg Pool from options/env; throws honestly without one. */
export function resolvePgPool(opts: PgStoreOptions | string): { pool: Pool; owned: boolean } {
  if (typeof opts === "string") {
    return { pool: new Pool({ connectionString: opts }), owned: true };
  }
  if (opts.pool !== undefined) return { pool: opts.pool, owned: false };
  const connectionString = opts.connectionString ?? process.env["DATABASE_URL"];
  if (connectionString === undefined || connectionString === "") {
    throw new Error("PgHistoryStore: no pg Pool supplied and DATABASE_URL is not set");
  }
  return { pool: new Pool({ connectionString, max: opts.max ?? 10 }), owned: true };
}

interface HistoryRow {
  tenant_kind: string;
  tenant_id: string;
  run_id: string;
  chain_id: string;
  segment_seq: number;
  event_seq: string;
  kind: string;
  step_path: string;
  fingerprint: string | null;
  payload_json: unknown;
  labels: string[];
  recorded_at: Date | string;
  byte_len: string;
}

interface SegmentRow {
  tenant_kind: string;
  tenant_id: string;
  chain_id: string;
  segment_seq: number;
  run_id: string;
  predecessor_run_id: string | null;
  created_at: Date | string;
}

function runLockKey(runKey: RunKey): string {
  return `${runKey.tenantKind}:${runKey.tenantId}:${runKey.runId}`;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function rowToEvent(row: HistoryRow): StoredHistoryEvent {
  const base: Omit<StoredHistoryEvent, "bytes"> = {
    event_id: Number(row.event_seq),
    kind: row.kind,
    step_path: row.step_path,
    // SQL NULL payload_json = draft payload was absent. A JSON-null payload
    // reads back as JS null too and is therefore indistinguishable — the
    // coordinator always appends object payloads (documented limitation).
    ...(row.payload_json !== null && row.payload_json !== undefined
      ? { payload: row.payload_json }
      : {}),
    ...(row.fingerprint !== null && row.fingerprint !== undefined
      ? { command_fingerprint: row.fingerprint }
      : {}),
    labels: [...(row.labels ?? [])],
    recorded_at: iso(row.recorded_at),
    chain_id: row.chain_id,
    segment_seq: Number(row.segment_seq),
  };
  return { ...base, bytes: Number(row.byte_len) };
}

function rowToSegment(row: SegmentRow): SegmentRecord {
  return {
    tenantKind: row.tenant_kind as SegmentRecord["tenantKind"],
    tenantId: row.tenant_id,
    runId: row.run_id,
    chainId: row.chain_id,
    segmentSeq: Number(row.segment_seq),
    predecessorRunId: row.predecessor_run_id,
    createdAt: iso(row.created_at),
  };
}

const EVENT_COLUMNS =
  "tenant_kind, tenant_id, run_id, chain_id, segment_seq, event_seq, kind, step_path, fingerprint, payload_json, labels, recorded_at, byte_len";

export class PgHistoryStore implements HistoryStore {
  readonly pool: Pool;
  private readonly ownedPool: boolean;

  constructor(opts: PgStoreOptions | string = {}) {
    const resolved = resolvePgPool(opts);
    this.pool = resolved.pool;
    this.ownedPool = resolved.owned;
  }

  /** End the pool only when this store created it. */
  async close(): Promise<void> {
    if (this.ownedPool) await this.pool.end();
  }

  /** Run fn in one transaction with lax-RLS GUCs set for the tenant. */
  private async withTenantTx<T>(tenant: TenantRef, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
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

  private buildBase(
    eventId: number,
    draft: HistoryEventDraft,
    chainId: string,
    segmentSeq: number,
    nowIso: string,
  ): Omit<StoredHistoryEvent, "bytes"> {
    return {
      event_id: eventId,
      kind: draft.kind,
      step_path: draft.step_path,
      ...(draft.payload !== undefined ? { payload: draft.payload } : {}),
      ...(draft.command_fingerprint !== undefined ? { command_fingerprint: draft.command_fingerprint } : {}),
      labels: [...(draft.labels ?? [])],
      recorded_at: draft.recorded_at ?? nowIso,
      chain_id: chainId,
      segment_seq: segmentSeq,
    };
  }

  private async insertEventRow(
    client: PoolClient,
    runKey: RunKey,
    base: Omit<StoredHistoryEvent, "bytes">,
  ): Promise<number> {
    // canonicalBytes throws TypeError on non-JSON payloads — the append
    // transaction rolls back and nothing unaccountable is persisted.
    const byteLen = canonicalBytes(base).length;
    await client.query(
      `INSERT INTO arp_history_events (${EVENT_COLUMNS})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13)`,
      [
        runKey.tenantKind,
        runKey.tenantId,
        runKey.runId,
        base.chain_id,
        base.segment_seq,
        base.event_id,
        base.kind,
        base.step_path,
        base.command_fingerprint ?? null,
        "payload" in base && base.payload !== undefined ? JSON.stringify(base.payload) : null,
        base.labels,
        base.recorded_at,
        byteLen,
      ],
    );
    return byteLen;
  }

  async append(
    runKey: RunKey,
    events: HistoryEventDraft[],
    opts: HistoryAppendOptions = {},
  ): Promise<HistoryAppendResult> {
    const chainId = opts.chainId ?? runKey.runId;
    const segmentSeq = opts.segmentSeq ?? 0;
    const nowIso = opts.nowIso ?? new Date().toISOString();
    return this.withTenantTx(runKey, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [runLockKey(runKey)]);
      const maxRes = await client.query<{ max_seq: string | null }>(
        "SELECT MAX(event_seq)::text AS max_seq FROM arp_history_events WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3",
        [runKey.tenantKind, runKey.tenantId, runKey.runId],
      );
      const actualLastSeq = maxRes.rows[0]?.max_seq === null || maxRes.rows[0]?.max_seq === undefined
        ? -1
        : Number(maxRes.rows[0].max_seq);
      if (opts.expectedLastSeq !== undefined && opts.expectedLastSeq !== actualLastSeq) {
        throw new HistoryConflictError(opts.expectedLastSeq, actualLastSeq);
      }
      const seqs: number[] = [];
      let nextSeq = actualLastSeq;
      for (const draft of events) {
        nextSeq += 1;
        const base = this.buildBase(nextSeq, draft, chainId, segmentSeq, nowIso);
        await this.insertEventRow(client, runKey, base);
        seqs.push(nextSeq);
      }
      return { seqs, lastSeq: nextSeq };
    });
  }

  async read(runKey: RunKey, afterSeq: number, limit: number): Promise<HistoryReadResult> {
    const boundedLimit = Math.max(0, Math.floor(limit));
    return this.withTenantTx(runKey, async (client) => {
      const countRes = await client.query<{ n: string }>(
        "SELECT COUNT(*)::text AS n FROM arp_history_events WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3",
        [runKey.tenantKind, runKey.tenantId, runKey.runId],
      );
      const historyEventCount = Number(countRes.rows[0]?.n ?? 0);
      // Fetch one extra row to compute hasMore without a second scan.
      const fetchLimit = Math.min(boundedLimit + 1, 1_000_001);
      const res = await client.query<HistoryRow>(
        `SELECT ${EVENT_COLUMNS} FROM arp_history_events
         WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3 AND event_seq > $4
         ORDER BY event_seq LIMIT $5`,
        [runKey.tenantKind, runKey.tenantId, runKey.runId, afterSeq, fetchLimit],
      );
      const page = res.rows.slice(0, boundedLimit).map(rowToEvent);
      const result: HistoryReadResult = {
        events: page,
        hasMore: res.rows.length > boundedLimit,
        historyEventCount,
      };
      const last = page[page.length - 1];
      if (last !== undefined) result.nextAfterSeq = last.event_id;
      return result;
    });
  }

  async lastSeq(runKey: RunKey): Promise<number> {
    return this.withTenantTx(runKey, async (client) => {
      const res = await client.query<{ max_seq: string | null }>(
        "SELECT MAX(event_seq)::text AS max_seq FROM arp_history_events WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3",
        [runKey.tenantKind, runKey.tenantId, runKey.runId],
      );
      const v = res.rows[0]?.max_seq;
      return v === null || v === undefined ? -1 : Number(v);
    });
  }

  async byteTotal(runKey: RunKey): Promise<number> {
    return this.withTenantTx(runKey, async (client) => {
      const res = await client.query<{ total: string | null }>(
        "SELECT COALESCE(SUM(byte_len),0)::text AS total FROM arp_history_events WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3",
        [runKey.tenantKind, runKey.tenantId, runKey.runId],
      );
      return Number(res.rows[0]?.total ?? 0);
    });
  }

  private async registerSegmentRow(
    client: PoolClient,
    runKey: RunKey,
    input: { chainId: string; segmentSeq: number; predecessorRunId: string | null; createdAt?: string },
  ): Promise<SegmentRecord> {
    await client.query(
      `INSERT INTO arp_segments (tenant_kind, tenant_id, chain_id, segment_seq, run_id, predecessor_run_id, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_kind, tenant_id, chain_id, segment_seq) DO NOTHING`,
      [
        runKey.tenantKind,
        runKey.tenantId,
        input.chainId,
        input.segmentSeq,
        runKey.runId,
        input.predecessorRunId,
        input.createdAt ?? new Date().toISOString(),
      ],
    );
    const res = await client.query<SegmentRow>(
      "SELECT tenant_kind, tenant_id, chain_id, segment_seq, run_id, predecessor_run_id, created_at FROM arp_segments WHERE tenant_kind=$1 AND tenant_id=$2 AND chain_id=$3 AND segment_seq=$4",
      [runKey.tenantKind, runKey.tenantId, input.chainId, input.segmentSeq],
    );
    const row = res.rows[0];
    if (row === undefined) throw new Error(`segment ${input.segmentSeq} of chain ${input.chainId} disappeared during registration`);
    if (row.run_id !== runKey.runId) {
      throw new Error(`segment ${input.segmentSeq} of chain ${input.chainId} is already bound to run ${row.run_id}`);
    }
    return rowToSegment(row);
  }

  async createSegment(
    runKey: RunKey,
    input: { chainId: string; segmentSeq: number; predecessorRunId: string | null; createdAt?: string },
  ): Promise<SegmentRecord> {
    return this.withTenantTx(runKey, async (client) => this.registerSegmentRow(client, runKey, input));
  }

  async listSegments(tenant: TenantRef, chainId: string): Promise<SegmentRecord[]> {
    return this.withTenantTx(tenant, async (client) => {
      const res = await client.query<SegmentRow>(
        "SELECT tenant_kind, tenant_id, chain_id, segment_seq, run_id, predecessor_run_id, created_at FROM arp_segments WHERE tenant_kind=$1 AND tenant_id=$2 AND chain_id=$3 ORDER BY segment_seq",
        [tenant.tenantKind, tenant.tenantId, chainId],
      );
      return res.rows.map(rowToSegment);
    });
  }

  async readChain(tenant: TenantRef, chainId: string): Promise<StoredHistoryEvent[]> {
    return this.withTenantTx(tenant, async (client) => {
      const res = await client.query<HistoryRow>(
        `SELECT h.tenant_kind, h.tenant_id, h.run_id, h.chain_id, h.segment_seq, h.event_seq, h.kind, h.step_path, h.fingerprint, h.payload_json, h.labels, h.recorded_at, h.byte_len
         FROM arp_segments s
         JOIN arp_history_events h
           ON h.tenant_kind = s.tenant_kind AND h.tenant_id = s.tenant_id AND h.run_id = s.run_id
         WHERE s.tenant_kind=$1 AND s.tenant_id=$2 AND s.chain_id=$3
         ORDER BY s.segment_seq, h.event_seq`,
        [tenant.tenantKind, tenant.tenantId, chainId],
      );
      return res.rows.map(rowToEvent);
    });
  }

  async closeSegmentAndCreateSuccessor(
    runKey: RunKey,
    input: SegmentCloseInput,
  ): Promise<SegmentCloseResult> {
    const nowIso = input.closeEvent.recorded_at ?? new Date().toISOString();
    return this.withTenantTx(runKey, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [runLockKey(runKey)]);
      const maxRes = await client.query<{ max_seq: string | null }>(
        "SELECT MAX(event_seq)::text AS max_seq FROM arp_history_events WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3",
        [runKey.tenantKind, runKey.tenantId, runKey.runId],
      );
      const actualLastSeq = maxRes.rows[0]?.max_seq === null || maxRes.rows[0]?.max_seq === undefined
        ? -1
        : Number(maxRes.rows[0].max_seq);
      if (input.expectedLastSeq !== undefined && input.expectedLastSeq !== actualLastSeq) {
        throw new HistoryConflictError(input.expectedLastSeq, actualLastSeq);
      }
      if (input.successorHeader !== undefined) {
        const succMax = await client.query<{ max_seq: string | null }>(
          "SELECT MAX(event_seq)::text AS max_seq FROM arp_history_events WHERE tenant_kind=$1 AND tenant_id=$2 AND run_id=$3",
          [input.successorRunKey.tenantKind, input.successorRunKey.tenantId, input.successorRunKey.runId],
        );
        if (succMax.rows[0]?.max_seq !== null && succMax.rows[0]?.max_seq !== undefined) {
          throw new Error(`successor run ${input.successorRunKey.runId} already has history; cannot seed segment header`);
        }
      }
      let predecessorSegmentSeq = input.predecessorSegmentSeq;
      if (predecessorSegmentSeq === undefined) {
        const segRes = await client.query<{ segment_seq: number }>(
          "SELECT segment_seq FROM arp_segments WHERE tenant_kind=$1 AND tenant_id=$2 AND chain_id=$3 AND run_id=$4 ORDER BY segment_seq DESC LIMIT 1",
          [runKey.tenantKind, runKey.tenantId, input.successor.chainId, runKey.runId],
        );
        predecessorSegmentSeq = segRes.rows[0]?.segment_seq ?? 0;
      }
      // Pre-validate canonical encodability of both rows before any insert
      // (insertEventRow recomputes; a throw here still rolls back, but
      // validating first keeps the failure point obvious).
      const closeBase = this.buildBase(actualLastSeq + 1, input.closeEvent, input.successor.chainId, predecessorSegmentSeq, nowIso);
      canonicalBytes(closeBase);
      let headerBase: ReturnType<PgHistoryStore["buildBase"]> | undefined;
      if (input.successorHeader !== undefined) {
        headerBase = this.buildBase(0, input.successorHeader, input.successor.chainId, input.successor.segmentSeq, nowIso);
        canonicalBytes(headerBase);
      }
      await this.insertEventRow(client, runKey, closeBase);
      const segment = await this.registerSegmentRow(client, input.successorRunKey, input.successor);
      let successorHeaderSeq: number | undefined;
      if (headerBase !== undefined) {
        await this.insertEventRow(client, input.successorRunKey, headerBase);
        successorHeaderSeq = 0;
      }
      const result: SegmentCloseResult = { closeSeq: actualLastSeq + 1, segment };
      if (successorHeaderSeq !== undefined) result.successorHeaderSeq = successorHeaderSeq;
      return result;
    });
  }
}
