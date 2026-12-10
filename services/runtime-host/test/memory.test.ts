/**
 * MemoryStore M4 tests: port parity (in-memory + live PostgreSQL against the
 * shipped 0002 migration) and coordinator wire behaviour (host-derived
 * namespaces, CAS, TTL expiry, deterministic recorded query, export).
 * PG rows use unique tenant ids per test and are deleted in afterAll.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { canonicalBytes, sha256Hex } from "@agentstore/arp-spec/canonical";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ScriptedAgent } from "../../../packages/arp-spec/src/simulator/agent.js";

import {
  HostError,
  InMemoryArtifactStore,
  InMemoryHistoryStore,
  InMemoryMemoryStore,
  PgArtifactStore,
  PgHistoryStore,
  PgMemoryStore,
  ExecutionCoordinator,
  ManualClock,
  type ArpMessage,
  type ArtifactStore,
  type CoordinatorConfig,
  type MemoryNamespace,
  type MemoryScopeRef,
  type MemoryStore,
  type TenantRef,
} from "../src/index.js";
import { AllowAllKernelForTest } from "./fakes.js";

const DATABASE_URL = process.env["DATABASE_URL"];
const live = DATABASE_URL !== undefined && DATABASE_URL !== "";
const T0 = Date.parse("2026-12-09T12:00:00.000Z");

const scope = (tenant: TenantRef, namespace: MemoryNamespace, scopeKey: string): MemoryScopeRef => ({
  tenant,
  namespace,
  scopeKey,
});

// ---------------------------------------------------------------- PG plumbing

let pgPool: Pool | undefined;
let pgMemoryShared: PgMemoryStore | undefined;
const pgTenantsUsed = new Set<string>();

function pgTenant(): TenantRef {
  const tenantId = `itest-mem-${randomUUID()}`;
  pgTenantsUsed.add(tenantId);
  return { tenantKind: "workspace", tenantId };
}

beforeAll(async () => {
  if (!live) return;
  pgPool = new Pool({ connectionString: DATABASE_URL as string });
  const apply = (file: string): string => readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8");
  await pgPool.query(apply("0001_arp_history.sql"));
  await pgPool.query(apply("0002_arp_memory_artifacts.sql"));
  await pgPool.query(apply("0002_arp_memory_artifacts.sql")); // idempotent re-apply
  pgMemoryShared = new PgMemoryStore({ pool: pgPool });
}, 30_000);

afterAll(async () => {
  if (pgPool === undefined) return;
  for (const tenantId of pgTenantsUsed) {
    await pgPool.query("DELETE FROM arp_memory_entries WHERE tenant_id = $1", [tenantId]);
    await pgPool.query("DELETE FROM arp_artifacts WHERE tenant_id = $1", [tenantId]);
    await pgPool.query("DELETE FROM arp_timers WHERE tenant_id = $1", [tenantId]);
    await pgPool.query("DELETE FROM arp_segments WHERE tenant_id = $1", [tenantId]);
    await pgPool.query("DELETE FROM arp_history_events WHERE tenant_id = $1", [tenantId]);
  }
  await pgPool.end();
});

// ------------------------------------------------------------- port parity

interface ParityHarness {
  store: MemoryStore;
  tenant: () => TenantRef;
}

function runMemoryParity(label: string, make: () => ParityHarness, liveOnly: boolean): void {
  const t = liveOnly && !live ? it.skip : it;
  describe(label, () => {
    t("put/get roundtrip, version increments, labels stored, values cloned", async () => {
      const { store, tenant } = make();
      const sc = scope(tenant(), "user", "agent:a:user:alice");
      const first = await store.put({ scope: sc, key: "k1", value: { nested: [1, 2] }, labels: ["pii"], nowMs: T0 });
      expect(first.version).toBe("1");
      expect(first.labels).toEqual(["pii"]);
      const got = await store.get(sc, "k1", { nowMs: T0 + 1 });
      expect(got.status).toBe("found");
      if (got.status === "found") {
        expect(got.entry.value).toEqual({ nested: [1, 2] });
        (got.entry.value as { nested: number[] }).nested.push(99);
      }
      const again = await store.get(sc, "k1", { nowMs: T0 + 1 });
      expect(again.status).toBe("found");
      if (again.status === "found") expect(again.entry.value).toEqual({ nested: [1, 2] });
      const second = await store.put({ scope: sc, key: "k1", value: "v2", nowMs: T0 + 2 });
      expect(second.version).toBe("2");
      expect(second.value).toBe("v2");
      expect((await store.get(sc, "missing", { nowMs: T0 })).status).toBe("not_found");
    });

    t("CAS: winner advances version, stale writers lose with precondition_failed", async () => {
      const { store, tenant } = make();
      const sc = scope(tenant(), "run", "chain-cas");
      const put = await store.put({ scope: sc, key: "counter", value: 0, nowMs: T0 });
      const won = await store.cas({ scope: sc, key: "counter", expectedVersion: put.version, value: 1, nowMs: T0 });
      expect(won.version).toBe("2");
      await expect(store.cas({ scope: sc, key: "counter", expectedVersion: "1", value: 999, nowMs: T0 })).rejects.toMatchObject({
        body: { code: "precondition_failed" },
      });
      const after = await store.get(sc, "counter", { nowMs: T0 });
      expect(after.status).toBe("found");
      if (after.status === "found") expect(after.entry.value).toBe(1);
      await expect(store.put({ scope: sc, key: "counter", value: 5, createOnly: true, nowMs: T0 })).rejects.toMatchObject({
        body: { code: "precondition_failed" },
      });
      await expect(
        store.put({ scope: sc, key: "counter", value: 5, expectedVersion: "1", nowMs: T0 }),
      ).rejects.toMatchObject({ body: { code: "precondition_failed" } });
      await expect(store.cas({ scope: sc, key: "nope", expectedVersion: "1", value: 1, nowMs: T0 })).rejects.toMatchObject({
        body: { code: "precondition_failed" },
      });
      const okPut = await store.put({ scope: sc, key: "counter", value: 2, expectedVersion: "2", nowMs: T0 });
      expect(okPut.version).toBe("3");
    });

    t("TTL: live before expiry, expired at expiry, lazily deleted afterwards", async () => {
      const { store, tenant } = make();
      const sc = scope(tenant(), "session", "sess-ttl");
      await store.put({ scope: sc, key: "short", value: "x", ttlMs: 1000, nowMs: T0 });
      expect((await store.get(sc, "short", { nowMs: T0 + 999 })).status).toBe("found");
      expect((await store.get(sc, "short", { nowMs: T0 + 1000 })).status).toBe("expired");
      expect((await store.get(sc, "short", { nowMs: T0 + 1001 })).status).toBe("not_found");
      expect((await store.list(sc, { nowMs: T0 + 1001 })).items).toEqual([]);
      expect(await store.delete(sc, "short", { nowMs: T0 + 1001 })).toBe(false);
    });

    t("scope isolation: same key in different scopes never cross-reads", async () => {
      const { store, tenant } = make();
      const ten = tenant();
      const sessA = scope(ten, "session", "sess-A");
      const sessB = scope(ten, "session", "sess-B");
      const userAlice = scope(ten, "user", "agent:user:alice");
      const userBob = scope(ten, "user", "agent:user:bob");
      const agentScope = scope(ten, "agent", "ws:t:agent-x");
      const otherAgent = scope(ten, "agent", "ws:t:agent-y");
      const teamRoot = scope(ten, "team", "root-1");
      const otherTeam = scope(ten, "team", "root-2");
      await store.put({ scope: sessA, key: "k", value: "sessA", nowMs: T0 });
      await store.put({ scope: userAlice, key: "k", value: "alice", nowMs: T0 });
      await store.put({ scope: agentScope, key: "k", value: "agentX", nowMs: T0 });
      await store.put({ scope: teamRoot, key: "k", value: "team", nowMs: T0 });
      expect((await store.get(sessB, "k", { nowMs: T0 })).status).toBe("not_found");
      expect((await store.get(userBob, "k", { nowMs: T0 })).status).toBe("not_found");
      expect((await store.get(otherAgent, "k", { nowMs: T0 })).status).toBe("not_found");
      expect((await store.get(otherTeam, "k", { nowMs: T0 })).status).toBe("not_found");
      const reads = await Promise.all([sessA, userAlice, agentScope, teamRoot].map((sc) => store.get(sc, "k", { nowMs: T0 })));
      expect(reads.map((r) => (r.status === "found" ? r.entry.value : r.status))).toEqual(["sessA", "alice", "agentX", "team"]);
      // A second tenant with identical scope shape sees nothing.
      const foreign = scope({ tenantKind: "workspace", tenantId: "foreign-tenant" }, "user", "agent:user:alice");
      expect((await store.get(foreign, "k", { nowMs: T0 })).status).toBe("not_found");
    });

    t("query: predicate subsets, deterministic key order, cursor paging", async () => {
      const { store, tenant } = make();
      const sc = scope(tenant(), "user", "agent:user:carol");
      await store.put({ scope: sc, key: "profile:name", value: { city: "Oslo", n: 1 }, labels: ["tainted"], nowMs: T0 });
      await store.put({ scope: sc, key: "profile:city", value: { city: "Bergen" }, nowMs: T0 });
      await store.put({ scope: sc, key: "note:tainted", value: "hello tainted world", labels: ["tainted"], nowMs: T0 });
      await store.put({ scope: sc, key: "note:plain", value: "hello", nowMs: T0 });
      const keys = (items: Array<{ key: string }>): string[] => items.map((i) => i.key);
      const byLabel = await store.query(sc, { predicate: { op: "eq", field: "labels", value: "tainted" }, nowMs: T0 });
      expect(keys(byLabel.items)).toEqual(["note:tainted", "profile:name"]);
      const byLabelAgain = await store.query(sc, { predicate: { op: "eq", field: "labels", value: "tainted" }, nowMs: T0 });
      expect(keys(byLabelAgain.items)).toEqual(keys(byLabel.items)); // S-056 determinism
      expect(keys((await store.query(sc, { predicate: { op: "prefix", field: "key", value: "profile:" }, nowMs: T0 })).items)).toEqual([
        "profile:city",
        "profile:name",
      ]);
      expect(keys((await store.query(sc, { predicate: { op: "contains", field: "key", value: "tainted" }, nowMs: T0 })).items)).toEqual([
        "note:tainted",
      ]);
      expect(keys((await store.query(sc, { predicate: { op: "eq", field: "value.city", value: "Oslo" }, nowMs: T0 })).items)).toEqual([
        "profile:name",
      ]);
      expect(
        keys(
          (
            await store.query(sc, {
              predicate: {
                op: "and",
                args: [
                  { op: "prefix", field: "key", value: "profile:" },
                  { op: "eq", field: "labels", value: "tainted" },
                ],
              },
              nowMs: T0,
            })
          ).items,
        ),
      ).toEqual(["profile:name"]);
      expect(
        keys((await store.query(sc, { predicate: { op: "not", args: [{ op: "eq", field: "labels", value: "tainted" }] }, nowMs: T0 })).items),
      ).toEqual(["note:plain", "profile:city"]);
      const page1 = await store.query(sc, { limit: 2, nowMs: T0 });
      expect(keys(page1.items)).toEqual(["note:plain", "note:tainted"]);
      expect(page1.nextCursor).toBe("note:tainted");
      const page2 = await store.query(sc, { limit: 2, cursor: page1.nextCursor, nowMs: T0 });
      expect(keys(page2.items)).toEqual(["profile:city", "profile:name"]);
      expect(page2.nextCursor).toBeUndefined();
      await expect(
        store.query(sc, { predicate: { op: "regex", field: "key", value: ".*" } as never, nowMs: T0 }),
      ).rejects.toMatchObject({ body: { code: "invalid_argument" } });
    });

    t("list returns metadata only; delete actually deletes (S-060)", async () => {
      const { store, tenant } = make();
      const sc = scope(tenant(), "run", "chain-list");
      await store.put({ scope: sc, key: "a:1", value: "secret-ish-value", nowMs: T0 });
      await store.put({ scope: sc, key: "a:2", value: "v2", nowMs: T0 });
      await store.put({ scope: sc, key: "b:1", value: "v3", nowMs: T0 });
      const listed = await store.list(sc, { prefix: "a:", nowMs: T0 });
      expect(listed.items.map((i) => i.key)).toEqual(["a:1", "a:2"]);
      expect(listed.items[0]).not.toHaveProperty("value");
      await expect(store.delete(sc, "a:1", { expectedVersion: "99", nowMs: T0 })).rejects.toMatchObject({
        body: { code: "precondition_failed" },
      });
      expect(await store.delete(sc, "a:1", { nowMs: T0 })).toBe(true);
      expect((await store.get(sc, "a:1", { nowMs: T0 })).status).toBe("not_found");
      expect((await store.query(sc, { nowMs: T0 })).items.map((i) => i.key)).toEqual(["a:2", "b:1"]);
      expect(await store.delete(sc, "a:1", { nowMs: T0 })).toBe(false);
    });

    t("validation: bad labels, namespace, and non-JSON values are typed rejections", async () => {
      const { store, tenant } = make();
      const sc = scope(tenant(), "run", "chain-val");
      await expect(store.put({ scope: sc, key: "k", value: 1, labels: ["bogus"], nowMs: T0 })).rejects.toMatchObject({
        body: { code: "invalid_argument" },
      });
      await expect(
        store.put({ scope: { tenant: tenant(), namespace: "bogus" as MemoryNamespace, scopeKey: "x" }, key: "k", value: 1, nowMs: T0 }),
      ).rejects.toMatchObject({ body: { code: "invalid_argument" } });
      await expect(store.put({ scope: sc, key: "k", value: undefined, nowMs: T0 })).rejects.toMatchObject({
        body: { code: "invalid_argument" },
      });
      await expect(store.put({ scope: sc, key: "", value: 1, nowMs: T0 })).rejects.toMatchObject({ body: { code: "invalid_argument" } });
      expect(new HostError({ code: "x", message: "y", retryable: false })).toBeInstanceOf(Error);
    });
  });
}

runMemoryParity(
  "InMemoryMemoryStore parity",
  () => ({
    store: new InMemoryMemoryStore(),
    tenant: () => ({ tenantKind: "workspace" as const, tenantId: `mem-${randomUUID()}` }),
  }),
  false,
);

runMemoryParity(
  "PgMemoryStore parity (live PG)",
  () => ({
    store: pgMemoryShared as PgMemoryStore,
    tenant: pgTenant,
  }),
  true,
);

// --------------------------------------------------------- coordinator wire

const ALL_CAPS = [
  "durable_replay", "checkpoint", "streaming_model", "streaming_tool",
  "memory", "artifacts", "ui", "children", "a2a", "triggers", "taint_labels",
];

async function exchange(host: ExecutionCoordinator, agent: ScriptedAgent, msg: unknown): Promise<ArpMessage[]> {
  const seen: ArpMessage[] = [];
  let current: unknown[] = [msg];
  for (let round = 0; round < 12; round += 1) {
    const next: unknown[] = [];
    for (const m of current) {
      const hostOut = await host.handleMessage(m as ArpMessage);
      seen.push(...hostOut);
      for (const h of hostOut) {
        const agentOut = await agent.handle(h as never);
        next.push(...agentOut);
      }
    }
    if (next.length === 0) break;
    current = next;
  }
  return seen;
}

interface ReadyHostOpts {
  tenantId: string;
  runId?: string;
  agentId?: string;
  userId?: string;
  sessionId?: string;
  rootRunId?: string;
  chainId?: string;
  memoryStore?: MemoryStore;
  artifactStore?: ArtifactStore;
  historyStore?: InMemoryHistoryStore | PgHistoryStore;
  clock?: ManualClock;
  manifestCapabilities?: string[];
  limits?: Partial<CoordinatorConfig["limits"]>;
}

async function makeReadyHost(opts: ReadyHostOpts): Promise<{ host: ExecutionCoordinator; agent: ScriptedAgent; clock: ManualClock }> {
  const clock = opts.clock ?? new ManualClock();
  const config: CoordinatorConfig = {
    tenantKind: "workspace",
    tenantId: opts.tenantId,
    runId: opts.runId ?? `run-${randomUUID()}`,
    agentId: opts.agentId ?? "com.example.agent",
    agentVersion: "1.0.0",
    source: "developer_test",
    manifestCapabilities: opts.manifestCapabilities ?? [...ALL_CAPS],
    budget: { currency: "USD", totalMinor: 100000 },
    ...(opts.userId !== undefined ? { userId: opts.userId } : {}),
    ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
    ...(opts.rootRunId !== undefined ? { rootRunId: opts.rootRunId } : {}),
    ...(opts.chainId !== undefined ? { chainId: opts.chainId } : {}),
    ...(opts.limits !== undefined ? { limits: opts.limits } : {}),
  };
  const host = new ExecutionCoordinator(config, {
    history: opts.historyStore ?? new InMemoryHistoryStore(),
    memoryStore: opts.memoryStore ?? new InMemoryMemoryStore(),
    artifactStore: opts.artifactStore ?? new InMemoryArtifactStore(),
    kernelPolicy: new AllowAllKernelForTest(),
    clock,
  });
  const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
  await exchange(host, agent, agent.buildInitialize());
  await exchange(host, agent, agent.buildInitialized());
  return { host, agent, clock };
}

function okResult(agent: ScriptedAgent, id: string): Record<string, unknown> {
  const resp = agent.responsesById.get(id);
  expect(resp, `response for ${id}`).toBeDefined();
  expect(resp?.error, `no error for ${id}: ${JSON.stringify(resp?.error)}`).toBeUndefined();
  return (resp?.result ?? {}) as Record<string, unknown>;
}

function errorBodyOf(agent: ScriptedAgent, id: string): { code: string; details?: Record<string, unknown> } {
  const resp = agent.responsesById.get(id);
  expect(resp?.error, `error response for ${id}`).toBeDefined();
  return resp?.error?.data as { code: string; details?: Record<string, unknown> };
}

async function rpc(
  host: ExecutionCoordinator,
  agent: ScriptedAgent,
  method: string,
  params: Record<string, unknown>,
  opts: { idem?: string; labels?: string[] } = {},
): Promise<Record<string, unknown>> {
  const msg = agent.buildCommand({
    method,
    params,
    ...(opts.idem !== undefined ? { idempotency_key: opts.idem } : {}),
    ...(opts.labels !== undefined ? { labels: opts.labels } : {}),
  });
  await exchange(host, agent, msg);
  return okResult(agent, msg.id as string);
}

async function rpcErr(
  host: ExecutionCoordinator,
  agent: ScriptedAgent,
  method: string,
  params: Record<string, unknown>,
  opts: { idem?: string; labels?: string[] } = {},
): Promise<{ code: string; details?: Record<string, unknown> }> {
  const msg = agent.buildCommand({
    method,
    params,
    ...(opts.idem !== undefined ? { idempotency_key: opts.idem } : {}),
    ...(opts.labels !== undefined ? { labels: opts.labels } : {}),
  });
  await exchange(host, agent, msg);
  return errorBodyOf(agent, msg.id as string);
}

describe("coordinator memory namespaces (host-derived scopes)", () => {
  it("run/session/user/agent/team isolation and sharing; forged scope fields ignored", async () => {
    const shared = new InMemoryMemoryStore();
    const tenantId = `ws-ns-${randomUUID()}`;
    const a = await makeReadyHost({ tenantId, memoryStore: shared, userId: "alice", sessionId: "sess-1", rootRunId: "root-1", chainId: "chain-A", runId: "run-A" });
    const b = await makeReadyHost({ tenantId, memoryStore: shared, userId: "bob", sessionId: "sess-2", rootRunId: "root-1", chainId: "chain-B", runId: "run-B" });
    const c = await makeReadyHost({ tenantId, memoryStore: shared, userId: "alice", sessionId: "sess-1", rootRunId: "root-9", chainId: "chain-C", runId: "run-C" });
    const d = await makeReadyHost({ tenantId, memoryStore: shared, agentId: "com.other.agent", userId: "alice", sessionId: "sess-1", rootRunId: "root-1", chainId: "chain-D", runId: "run-D" });

    await rpc(a.host, a.agent, "memory.put", { key: "k-run", value: "runA", namespace: "run" }, { idem: "a-run-1" });
    await rpc(a.host, a.agent, "memory.put", { key: "k-sess", value: "sess1", namespace: "session" }, { idem: "a-sess-1" });
    await rpc(a.host, a.agent, "memory.put", { key: "k-user", value: "alice-data", namespace: "user" }, { idem: "a-user-1" });
    await rpc(a.host, a.agent, "memory.put", { key: "k-agent", value: "agent-data", namespace: "agent" }, { idem: "a-agent-1" });
    await rpc(a.host, a.agent, "memory.put", { key: "k-team", value: "team-data", namespace: "team" }, { idem: "a-team-1" });
    // Default namespace is `run`.
    await rpc(a.host, a.agent, "memory.put", { key: "k-default", value: "def" }, { idem: "a-def-1" });
    expect((await rpc(a.host, a.agent, "memory.get", { key: "k-default", namespace: "run" }))["value"]).toBe("def");

    // B: different run/session/user, same team root + same agent.
    expect((await rpcErr(b.host, b.agent, "memory.get", { key: "k-run", namespace: "run" })).code).toBe("not_found");
    expect((await rpcErr(b.host, b.agent, "memory.get", { key: "k-sess", namespace: "session" })).code).toBe("not_found");
    expect((await rpcErr(b.host, b.agent, "memory.get", { key: "k-user", namespace: "user" })).code).toBe("not_found");
    expect((await rpc(b.host, b.agent, "memory.get", { key: "k-team", namespace: "team" }))["value"]).toBe("team-data");
    expect((await rpc(b.host, b.agent, "memory.get", { key: "k-agent", namespace: "agent" }))["value"]).toBe("agent-data");

    // C: same user + session as A, different run/team/agent-run.
    expect((await rpc(c.host, c.agent, "memory.get", { key: "k-user", namespace: "user" }))["value"]).toBe("alice-data");
    expect((await rpc(c.host, c.agent, "memory.get", { key: "k-sess", namespace: "session" }))["value"]).toBe("sess1");
    expect((await rpcErr(c.host, c.agent, "memory.get", { key: "k-run", namespace: "run" })).code).toBe("not_found");
    expect((await rpcErr(c.host, c.agent, "memory.get", { key: "k-team", namespace: "team" })).code).toBe("not_found");

    // D: different agent — agent and user scopes are agent-bound.
    expect((await rpcErr(d.host, d.agent, "memory.get", { key: "k-agent", namespace: "agent" })).code).toBe("not_found");
    expect((await rpcErr(d.host, d.agent, "memory.get", { key: "k-user", namespace: "user" })).code).toBe("not_found");

    // Forgery attempt: B tries to write into alice's user scope with client-sent overrides.
    await rpc(
      b.host,
      b.agent,
      "memory.put",
      {
        key: "forged",
        value: "bob-data",
        namespace: "user",
        scope_key: "com.example.agent:alice",
        scope: "com.example.agent:alice",
        user_id: "alice",
        tenant_id: "evil-tenant",
        session_id: "sess-1",
      },
      { idem: "b-forge-1" },
    );
    expect((await rpcErr(a.host, a.agent, "memory.get", { key: "forged", namespace: "user" })).code).toBe("not_found");
    expect((await rpc(b.host, b.agent, "memory.get", { key: "forged", namespace: "user" }))["value"]).toBe("bob-data");

    // Unknown namespace is a typed rejection, never a fallback scope.
    expect((await rpcErr(a.host, a.agent, "memory.get", { key: "k-user", namespace: "global" })).code).toBe("invalid_argument");
  });

  it("CAS over the wire; create_only and stale versions are precondition_failed", async () => {
    const { host, agent } = await makeReadyHost({ tenantId: `ws-cas-${randomUUID()}`, userId: "alice" });
    const put = await rpc(host, agent, "memory.put", { key: "counter", value: 0, namespace: "user" }, { idem: "cas-put-1" });
    expect(put["version"]).toBe("1");
    const cas = await rpc(host, agent, "memory.cas", { key: "counter", value: 1, namespace: "user", expected_version: "1" }, { idem: "cas-1" });
    expect(cas["version"]).toBe("2");
    expect((await rpcErr(host, agent, "memory.cas", { key: "counter", value: 99, namespace: "user", expected_version: "1" }, { idem: "cas-2" })).code).toBe(
      "precondition_failed",
    );
    const got = await rpc(host, agent, "memory.get", { key: "counter", namespace: "user" });
    expect(got["value"]).toBe(1);
    expect((await rpcErr(host, agent, "memory.put", { key: "counter", value: 5, namespace: "user", create_only: true }, { idem: "cas-put-2" })).code).toBe(
      "precondition_failed",
    );
    // R-14: secret-labelled CAS writes are rejected like secret-labelled puts.
    expect(
      (await rpcErr(host, agent, "memory.cas", { key: "counter", value: 7, namespace: "user", expected_version: "2" }, { idem: "cas-secret-1", labels: ["secret"] })).code,
    ).toBe("taint_violation");
    const still = await rpc(host, agent, "memory.get", { key: "counter", namespace: "user" });
    expect(still["value"]).toBe(1);
  });

  it("memory value exceeding max_artifact_bytes is payload_too_large", async () => {
    const { host, agent } = await makeReadyHost({
      tenantId: `ws-memcap-${randomUUID()}`,
      userId: "alice",
      limits: { max_artifact_bytes: 1024 },
    });
    expect(
      (await rpcErr(host, agent, "memory.put", { key: "big", value: "y".repeat(5000), namespace: "user" }, { idem: "memcap-1" })).code,
    ).toBe("payload_too_large");
  });

  it("TTL expiry over the wire is not_found and audited in history (S-058)", async () => {
    const clock = new ManualClock();
    const { host, agent } = await makeReadyHost({ tenantId: `ws-ttl-${randomUUID()}`, userId: "alice", clock });
    await rpc(host, agent, "memory.put", { key: "short", value: "x", namespace: "user", ttl_ms: 1000 }, { idem: "ttl-put-1" });
    expect((await rpc(host, agent, "memory.get", { key: "short", namespace: "user" }))["value"]).toBe("x");
    clock.advance(1001);
    expect((await rpcErr(host, agent, "memory.get", { key: "short", namespace: "user" })).code).toBe("not_found");
    expect(await host.historyKinds()).toContain("memory.expired");
  });

  it("labels propagate on put->get and query filters by label; query snapshot is recorded", async () => {
    const history = new InMemoryHistoryStore();
    const { host, agent } = await makeReadyHost({ tenantId: `ws-lab-${randomUUID()}`, userId: "alice", historyStore: history });
    await rpc(host, agent, "memory.put", { key: "doc:1", value: "tainted-doc", namespace: "user", labels: ["tainted"] }, { idem: "lab-put-1" });
    await rpc(host, agent, "memory.put", { key: "doc:2", value: "clean-doc", namespace: "user" }, { idem: "lab-put-2" });
    const got = await rpc(host, agent, "memory.get", { key: "doc:1", namespace: "user" });
    expect(got["labels"]).toEqual(["tainted"]);
    const predicate = { op: "eq", field: "labels", value: "tainted" };
    const q1 = await rpc(host, agent, "memory.query", { namespace: "user", predicate });
    const q2 = await rpc(host, agent, "memory.query", { namespace: "user", predicate });
    const keys1 = ((q1["items"] as Array<Record<string, unknown>>).map((i) => i["key"]));
    const keys2 = ((q2["items"] as Array<Record<string, unknown>>).map((i) => i["key"]));
    expect(keys1).toEqual(["doc:1"]);
    expect(keys2).toEqual(keys1);
    const viaContains = await rpc(host, agent, "memory.query", { namespace: "user", contains: "doc:2" });
    expect(((viaContains["items"] as Array<Record<string, unknown>>).map((i) => i["key"]))).toEqual(["doc:2"]);
    const page = await history.read(host.runKey, -1, 1000);
    const queryEvents = page.events.filter((e) => e.kind === "memory.query.completed");
    expect(queryEvents.length).toBeGreaterThanOrEqual(2);
    const payload = queryEvents[queryEvents.length - 1]?.payload as { results: Array<{ key: string; labels: string[] }> };
    expect(payload.results.map((r) => r.key)).toEqual(["doc:2"]);
    expect(payload.results[0]?.labels).toEqual([]);
  });

  it("memory.export bundles only the requesting (agent,user) scope and is integrity-verifiable", async () => {
    const shared = new InMemoryMemoryStore();
    const tenantId = `ws-exp-${randomUUID()}`;
    const alice = await makeReadyHost({ tenantId, memoryStore: shared, userId: "alice" });
    const bob = await makeReadyHost({ tenantId, memoryStore: shared, userId: "bob" });
    await rpc(alice.host, alice.agent, "memory.put", { key: "k2", value: "two", namespace: "user" }, { idem: "exp-a2" });
    await rpc(alice.host, alice.agent, "memory.put", { key: "k1", value: "one", namespace: "user" }, { idem: "exp-a1" });
    await rpc(alice.host, alice.agent, "memory.put", { key: "run-only", value: "r", namespace: "run" }, { idem: "exp-ar" });
    await rpc(bob.host, bob.agent, "memory.put", { key: "kbob", value: "bob", namespace: "user" }, { idem: "exp-b1" });
    const exported = await rpc(alice.host, alice.agent, "memory.export", {}, { idem: "exp-1" });
    expect(exported["namespace"]).toBe("user");
    expect(exported["count"]).toBe(2);
    const entries = exported["entries"] as Array<Record<string, unknown>>;
    expect(entries.map((e) => e["key"])).toEqual(["k1", "k2"]);
    expect(sha256Hex(canonicalBytes(entries))).toBe(exported["sha256"]);
    expect(await alice.host.historyKinds()).toContain("memory.export.completed");
    expect(alice.host.auditLog.some((r) => r["action"] === "memory_export")).toBe(true);
    // Bob's export contains only his entry.
    const bobExport = await rpc(bob.host, bob.agent, "memory.export", {}, { idem: "exp-bob-1" });
    expect(((bobExport["entries"] as Array<Record<string, unknown>>).map((e) => e["key"]))).toEqual(["kbob"]);
  });

  it("user namespace without a host-bound user_id fails typed (no anonymous sharing)", async () => {
    const { host, agent } = await makeReadyHost({ tenantId: `ws-nouser-${randomUUID()}` });
    const err = await rpcErr(host, agent, "memory.put", { key: "k", value: 1, namespace: "user" }, { idem: "nouser-1" });
    expect(err.code).toBe("invalid_argument");
    expect(err.details?.["subcode"]).toBe("user_context_missing");
  });

  it("capability gating: manifest without memory -> permission_denied", async () => {
    const { host, agent } = await makeReadyHost({
      tenantId: `ws-cap-${randomUUID()}`,
      userId: "alice",
      manifestCapabilities: ALL_CAPS.filter((c) => c !== "memory"),
    });
    const err = await rpcErr(host, agent, "memory.get", { key: "k", namespace: "user" });
    expect(err.code).toBe("permission_denied");
  });

  it("oversize memory read spills to an artifact ref the agent can fetch", async () => {
    const sharedMem = new InMemoryMemoryStore();
    const sharedArt = new InMemoryArtifactStore();
    const tenantId = `ws-spill-${randomUUID()}`;
    const { host, agent } = await makeReadyHost({ tenantId, memoryStore: sharedMem, artifactStore: sharedArt, userId: "alice" });
    const big = "x".repeat(300_000);
    await rpc(host, agent, "memory.put", { key: "big", value: big, namespace: "user" }, { idem: "spill-put-1" });
    const got = await rpc(host, agent, "memory.get", { key: "big", namespace: "user" });
    const ref = got["value"] as Record<string, unknown>;
    expect(typeof ref["$artifact"]).toBe("string");
    expect(ref["bytes"]).toBeGreaterThan(262144);
    expect(Object.keys(ref).sort()).toEqual(["$artifact", "bytes", "sha256"]);
    const fetched = await rpc(host, agent, "artifact.get", { artifact_id: ref["$artifact"] });
    const decoded = Buffer.from(String(fetched["content"]), "base64").toString("utf8");
    expect(JSON.parse(decoded)).toBe(big);
    expect(await host.historyKinds()).toContain("artifact.spillover.completed");
  });
});

describe.skipIf(!live)("coordinator over live PostgreSQL stores (smoke)", () => {
  it("memory + artifact roundtrip through a real coordinator on PG stores", async () => {
    if (pgPool === undefined) throw new Error("pgPool not initialised");
    const tenant = pgTenant();
    const { host, agent } = await makeReadyHost({
      tenantId: tenant.tenantId,
      userId: "alice",
      historyStore: new PgHistoryStore({ pool: pgPool }),
      memoryStore: new PgMemoryStore({ pool: pgPool }),
      artifactStore: new PgArtifactStore({ pool: pgPool }),
    });
    await rpc(host, agent, "memory.put", { key: "pgk", value: { via: "pg" }, namespace: "user" }, { idem: "pg-put-1" });
    const got = await rpc(host, agent, "memory.get", { key: "pgk", namespace: "user" });
    expect(got["value"]).toEqual({ via: "pg" });
    const putArt = await rpc(host, agent, "artifact.put", { content: "pg-artifact-body" }, { idem: "pg-art-1" });
    const gotArt = await rpc(host, agent, "artifact.get", { artifact_id: putArt["artifact_id"] });
    expect(Buffer.from(String(gotArt["content"]), "base64").toString("utf8")).toBe("pg-artifact-body");
  });
});

describe("discovery labels (M4 integration): label: and labels. predicate fields", () => {
  it("put with memory_labels, query by both predicate forms (in-memory store)", async () => {
    const store = new InMemoryMemoryStore();
    const tenant: TenantRef = { tenantKind: "workspace", tenantId: `disc-${randomUUID()}` };
    const sc = scope(tenant, "run", "run-disc");
    await store.put({
      scope: sc,
      key: "inv-1",
      value: { total: 10 },
      labels: ["pii"],
      memoryLabels: { kind: "invoice", region: "eu" },
    });
    await store.put({
      scope: sc,
      key: "note-1",
      value: { text: "hi" },
      memoryLabels: { kind: "note" },
    });
    const byColon = await store.query(sc, {
      predicate: { op: "eq", field: "label:kind", value: "invoice" },
    });
    expect(byColon.items.map((e) => e.key)).toEqual(["inv-1"]);
    expect(byColon.items[0]?.memoryLabels).toEqual({ kind: "invoice", region: "eu" });
    const byDot = await store.query(sc, {
      predicate: { op: "eq", field: "labels.kind", value: "note" },
    });
    expect(byDot.items.map((e) => e.key)).toEqual(["note-1"]);
    const bySecurity = await store.query(sc, {
      predicate: { op: "eq", field: "labels", value: "pii" },
    });
    expect(bySecurity.items.map((e) => e.key)).toEqual(["inv-1"]);
  });
});
