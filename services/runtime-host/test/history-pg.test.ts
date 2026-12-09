/**
 * PgHistoryStore integration tests (live DB, M3).
 * Skipped entirely unless DATABASE_URL is set. beforeAll applies
 * migrations/0001_arp_history.sql (idempotent) so the schema under test
 * is the shipped migration, not a hand-built fixture. All rows use a
 * unique tenant id per test and are deleted in afterAll.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  HistoryConflictError,
  PgHistoryStore,
  type RunKey,
  type TenantRef,
} from "../src/index.js";

const DATABASE_URL = process.env["DATABASE_URL"];
const live = DATABASE_URL !== undefined && DATABASE_URL !== "";

describe.skipIf(!live)("PgHistoryStore (live PostgreSQL)", () => {
  let pool: Pool;
  const stores: PgHistoryStore[] = [];
  const tenantsUsed = new Set<string>();

  const mkStore = (): PgHistoryStore => {
    const store = new PgHistoryStore({ connectionString: DATABASE_URL as string });
    stores.push(store);
    return store;
  };
  const mkTenant = (): TenantRef => {
    const tenantId = `itest-${randomUUID()}`;
    tenantsUsed.add(tenantId);
    return { tenantKind: "workspace", tenantId };
  };
  const key = (tenant: TenantRef, runId = "run-1"): RunKey => ({ ...tenant, runId });

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL as string });
    const sql = readFileSync(new URL("../migrations/0001_arp_history.sql", import.meta.url), "utf8");
    await pool.query(sql);
  }, 30_000);

  afterAll(async () => {
    for (const store of stores) await store.close();
    for (const tenantId of tenantsUsed) {
      await pool.query("DELETE FROM arp_timers WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM arp_segments WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM arp_history_events WHERE tenant_id = $1", [tenantId]);
    }
    await pool.end();
  });

  it("append/read with optimistic concurrency, pagination and byte accounting", async () => {
    const store = mkStore();
    const tenant = mkTenant();
    const runKey = key(tenant);
    const first = await store.append(
      runKey,
      [
        { kind: "tool.call.completed", step_path: "", payload: { tool_id: "weather.lookup" }, labels: [] },
        { kind: "run.completed", step_path: "", payload: { output_summary: "done" }, labels: ["pii"] },
      ],
      { expectedLastSeq: -1, chainId: "run-1", segmentSeq: 0, nowIso: "2026-12-09T12:00:00.000Z" },
    );
    expect(first.seqs).toEqual([0, 1]);
    expect(first.lastSeq).toBe(1);

    await expect(
      store.append(runKey, [{ kind: "late", step_path: "", payload: null }], { expectedLastSeq: -1 }),
    ).rejects.toBeInstanceOf(HistoryConflictError);

    const ok = await store.append(runKey, [{ kind: "extra", step_path: "s#0", payload: { n: 3 } }], {
      expectedLastSeq: 1,
    });
    expect(ok.seqs).toEqual([2]);

    const page = await store.read(runKey, 0, 1);
    expect(page.events.map((e) => e.event_id)).toEqual([1]);
    expect(page.events[0]?.kind).toBe("run.completed");
    expect(page.events[0]?.payload).toEqual({ output_summary: "done" });
    expect(page.events[0]?.labels).toEqual(["pii"]);
    expect(page.hasMore).toBe(true);
    expect(page.nextAfterSeq).toBe(1);
    expect(page.historyEventCount).toBe(3);

    const rest = await store.read(runKey, 1, 10);
    expect(rest.events.map((e) => e.event_id)).toEqual([2]);
    expect(rest.hasMore).toBe(false);

    expect(await store.lastSeq(runKey)).toBe(2);
    const all = await store.read(runKey, -1, 10);
    expect(await store.byteTotal(runKey)).toBe(all.events.reduce((acc, e) => acc + e.bytes, 0));
    expect(await store.byteTotal(runKey)).toBeGreaterThan(0);
  });

  it("partitions by tenant: same run id under another tenant is a different history", async () => {
    const store = mkStore();
    const a = mkTenant();
    const b = mkTenant();
    await store.append(key(a), [{ kind: "a", step_path: "", payload: null }], { expectedLastSeq: -1 });
    expect(await store.lastSeq(key(b))).toBe(-1);
    await store.append(key(b), [{ kind: "b", step_path: "", payload: null }], { expectedLastSeq: -1 });
    expect((await store.read(key(a), -1, 10)).events.map((e) => e.kind)).toEqual(["a"]);
    expect((await store.read(key(b), -1, 10)).events.map((e) => e.kind)).toEqual(["b"]);
  });

  it("concurrent optimistic appends from two stores: exactly one wins the seq", async () => {
    const storeA = mkStore();
    const storeB = mkStore();
    const tenant = mkTenant();
    const runKey = key(tenant);
    await storeA.append(runKey, [{ kind: "seed", step_path: "", payload: null }], { expectedLastSeq: -1 });
    const results = await Promise.allSettled([
      storeA.append(runKey, [{ kind: "from-a", step_path: "", payload: { w: "a" } }], { expectedLastSeq: 0 }),
      storeB.append(runKey, [{ kind: "from-b", step_path: "", payload: { w: "b" } }], { expectedLastSeq: 0 }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(HistoryConflictError);
    expect(await storeA.lastSeq(runKey)).toBe(1);
    const events = (await storeB.read(runKey, -1, 10)).events;
    expect(events.map((e) => e.event_id)).toEqual([0, 1]);
    expect(events.map((e) => e.kind)).toContain("seed");
  });

  it("concurrent unconditional appends from two stores: no gaps or duplicates", async () => {
    const storeA = mkStore();
    const storeB = mkStore();
    const tenant = mkTenant();
    const runKey = key(tenant);
    const appends: Promise<unknown>[] = [];
    for (let i = 0; i < 10; i += 1) {
      const store = i % 2 === 0 ? storeA : storeB;
      appends.push(store.append(runKey, [{ kind: `e${i}`, step_path: "", payload: { i } }]));
    }
    const results = await Promise.all(appends) as Array<{ seqs: number[] }>;
    const seqs = results.flatMap((r) => r.seqs).sort((x, y) => x - y);
    expect(seqs).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const events = (await storeA.read(runKey, -1, 100)).events;
    expect(events.map((e) => e.event_id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(new Set(events.map((e) => e.kind)).size).toBe(10);
  });

  it("createSegment/listSegments/readChain in segment order", async () => {
    const store = mkStore();
    const tenant = mkTenant();
    await store.createSegment(key(tenant, "run-1"), { chainId: "chain-1", segmentSeq: 0, predecessorRunId: null });
    await store.append(key(tenant, "run-1"), [{ kind: "seg0.event", step_path: "", payload: 1 }], {
      chainId: "chain-1",
      segmentSeq: 0,
    });
    await store.createSegment(key(tenant, "run-2"), { chainId: "chain-1", segmentSeq: 1, predecessorRunId: "run-1" });
    await store.append(key(tenant, "run-2"), [{ kind: "seg1.event", step_path: "", payload: 2 }], {
      chainId: "chain-1",
      segmentSeq: 1,
    });
    const segments = await store.listSegments(tenant, "chain-1");
    expect(segments.map((s) => s.runId)).toEqual(["run-1", "run-2"]);
    const chain = await store.readChain(tenant, "chain-1");
    expect(chain.map((e) => e.kind)).toEqual(["seg0.event", "seg1.event"]);
    expect(chain.map((e) => e.segment_seq)).toEqual([0, 1]);
    await expect(
      store.createSegment(key(tenant, "run-9"), { chainId: "chain-1", segmentSeq: 1, predecessorRunId: "run-1" }),
    ).rejects.toThrow(/already bound/);
  });

  it("closeSegmentAndCreateSuccessor is atomic: conflict leaves no successor", async () => {
    const store = mkStore();
    const tenant = mkTenant();
    const runKey = key(tenant, "run-1");
    await store.createSegment(runKey, { chainId: "chain-9", segmentSeq: 0, predecessorRunId: null });
    await store.append(runKey, [{ kind: "work", step_path: "", payload: { n: 1 } }], {
      expectedLastSeq: -1,
      chainId: "chain-9",
      segmentSeq: 0,
    });
    const successorKey = key(tenant, "run-2");
    // Stale expectation: the whole close must roll back.
    await expect(
      store.closeSegmentAndCreateSuccessor(runKey, {
        closeEvent: { kind: "run.continued_as_new", step_path: "", payload: { segment_seq: 0 } },
        successorRunKey: successorKey,
        successor: { chainId: "chain-9", segmentSeq: 1, predecessorRunId: "run-1" },
        successorHeader: { kind: "segment.header", step_path: "", payload: { state: { step: 2 } } },
        expectedLastSeq: -1,
        predecessorSegmentSeq: 0,
      }),
    ).rejects.toBeInstanceOf(HistoryConflictError);
    expect((await store.listSegments(tenant, "chain-9")).map((s) => s.runId)).toEqual(["run-1"]);
    expect(await store.lastSeq(runKey)).toBe(0);
    expect(await store.lastSeq(successorKey)).toBe(-1);

    const closed = await store.closeSegmentAndCreateSuccessor(runKey, {
      closeEvent: { kind: "run.continued_as_new", step_path: "", payload: { segment_seq: 0 } },
      successorRunKey: successorKey,
      successor: { chainId: "chain-9", segmentSeq: 1, predecessorRunId: "run-1" },
      successorHeader: { kind: "segment.header", step_path: "", payload: { state: { step: 2 } } },
      expectedLastSeq: 0,
      predecessorSegmentSeq: 0,
    });
    expect(closed.closeSeq).toBe(1);
    expect(closed.segment.runId).toBe("run-2");
    expect(closed.successorHeaderSeq).toBe(0);
    const header = (await store.read(successorKey, -1, 10)).events;
    expect(header).toHaveLength(1);
    expect(header[0]?.kind).toBe("segment.header");
    expect(header[0]?.payload).toEqual({ state: { step: 2 } });
    const chain = await store.readChain(tenant, "chain-9");
    expect(chain.map((e) => e.kind)).toEqual(["work", "run.continued_as_new", "segment.header"]);
  });
});
