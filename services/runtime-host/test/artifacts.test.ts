/**
 * ArtifactStore M4 tests: port parity (in-memory + live PostgreSQL against
 * the shipped 0002 migration), integrity verification, dedupe, range reads,
 * and coordinator wire behaviour incl. tool-result spillover (03 §6.10.2).
 * PG rows use unique tenant ids per test and are deleted in afterAll.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ScriptedAgent } from "../../../packages/arp-spec/src/simulator/agent.js";

import {
  HostError,
  InMemoryArtifactStore,
  InMemoryHistoryStore,
  PgArtifactStore,
  ExecutionCoordinator,
  ManualClock,
  type ArpMessage,
  type ArtifactStore,
  type CoordinatorConfig,
  type TenantRef,
  type ToolCallRequest,
  type ToolCallResult,
  type ToolGateway,
} from "../src/index.js";
import { AllowAllKernelForTest } from "./fakes.js";

const DATABASE_URL = process.env["DATABASE_URL"];
const live = DATABASE_URL !== undefined && DATABASE_URL !== "";
const sha256Of = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

// ---------------------------------------------------------------- PG plumbing

let pgPool: Pool | undefined;
let pgArtifactShared: PgArtifactStore | undefined;
const pgTenantsUsed = new Set<string>();

function pgTenant(): TenantRef {
  const tenantId = `itest-art-${randomUUID()}`;
  pgTenantsUsed.add(tenantId);
  return { tenantKind: "workspace", tenantId };
}

beforeAll(async () => {
  if (!live) return;
  pgPool = new Pool({ connectionString: DATABASE_URL as string });
  const apply = (file: string): string => readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8");
  await pgPool.query(apply("0002_arp_memory_artifacts.sql"));
  await pgPool.query(apply("0002_arp_memory_artifacts.sql")); // idempotent re-apply
  pgArtifactShared = new PgArtifactStore({ pool: pgPool });
}, 30_000);

afterAll(async () => {
  if (pgPool === undefined) return;
  for (const tenantId of pgTenantsUsed) {
    await pgPool.query("DELETE FROM arp_artifacts WHERE tenant_id = $1", [tenantId]);
  }
  await pgPool.end();
});

// ------------------------------------------------------------- port parity

interface ParityHarness {
  store: ArtifactStore;
  tenant: () => TenantRef;
}

function runArtifactParity(label: string, make: () => ParityHarness, liveOnly: boolean): void {
  const t = liveOnly && !live ? it.skip : it;
  describe(label, () => {
    t("streaming-chunk put hashes content; get roundtrips bytes + metadata", async () => {
      const { store, tenant } = make();
      const ten = tenant();
      async function* chunks(): AsyncGenerator<Uint8Array> {
        yield Buffer.from("hello ");
        yield Buffer.from("world");
      }
      const stored = await store.put({ tenant: ten, data: chunks(), contentType: "text/plain", labels: ["tainted"] });
      expect(stored.sha256).toBe(sha256Of(Buffer.from("hello world")));
      expect(stored.bytes).toBe(11);
      expect(stored.deduplicated).toBe(false);
      const got = await store.get(ten, stored.artifactId);
      expect(got).not.toBeNull();
      expect(Buffer.from(got?.data ?? []).toString("utf8")).toBe("hello world");
      expect(got?.meta.contentType).toBe("text/plain");
      expect(got?.meta.labels).toEqual(["tainted"]);
      expect(got?.bytes).toBe(11);
    });

    t("client-supplied sha256 is verified; mismatch stores nothing", async () => {
      const { store, tenant } = make();
      const ten = tenant();
      const body = Buffer.from("verify me");
      const ok = await store.put({ tenant: ten, data: body, expectedSha256: sha256Of(body) });
      expect(ok.sha256).toBe(sha256Of(body));
      await expect(store.put({ tenant: ten, data: Buffer.from("different"), expectedSha256: sha256Of(body) })).rejects.toMatchObject({
        body: { code: "invalid_argument" },
      });
      expect((await store.list(ten)).items).toHaveLength(1);
    });

    t("size cap aborts the put with payload_too_large and stores nothing", async () => {
      const { store, tenant } = make();
      const ten = tenant();
      await expect(store.put({ tenant: ten, data: Buffer.from("0123456789"), maxBytes: 4 })).rejects.toMatchObject({
        body: { code: "payload_too_large" },
      });
      expect((await store.list(ten)).items).toEqual([]);
    });

    t("content-addressed dedupe per tenant; explicit id conflict is precondition_failed", async () => {
      const { store, tenant } = make();
      const ten = tenant();
      const first = await store.put({ tenant: ten, data: Buffer.from("same-bytes"), artifactId: "first-id" });
      const dupe = await store.put({ tenant: ten, data: Buffer.from("same-bytes"), artifactId: "second-id" });
      expect(dupe.artifactId).toBe(first.artifactId);
      expect(dupe.deduplicated).toBe(true);
      expect((await store.list(ten)).items).toHaveLength(1);
      await expect(store.put({ tenant: ten, data: Buffer.from("other-bytes"), artifactId: "first-id" })).rejects.toMatchObject({
        body: { code: "precondition_failed" },
      });
      expect((await store.list(ten)).items).toHaveLength(1);
    });

    t("range reads: offset/length slice, clamping, offset past end is empty", async () => {
      const { store, tenant } = make();
      const ten = tenant();
      const stored = await store.put({ tenant: ten, data: Buffer.from("0123456789") });
      const slice = await store.get(ten, stored.artifactId, { offset: 2, length: 3 });
      expect(Buffer.from(slice?.data ?? []).toString("utf8")).toBe("234");
      expect(slice?.offset).toBe(2);
      expect(slice?.length).toBe(3);
      expect(slice?.bytes).toBe(10);
      const tail = await store.get(ten, stored.artifactId, { offset: 8, length: 99 });
      expect(Buffer.from(tail?.data ?? []).toString("utf8")).toBe("89");
      expect(tail?.length).toBe(2);
      const beyond = await store.get(ten, stored.artifactId, { offset: 99 });
      expect(beyond?.data.length).toBe(0);
      expect(beyond?.bytes).toBe(10);
      await expect(store.get(ten, stored.artifactId, { offset: -1 })).rejects.toMatchObject({ body: { code: "invalid_argument" } });
    });

    t("list is artifact_id-ordered with prefix + cursor; delete actually deletes", async () => {
      const { store, tenant } = make();
      const ten = tenant();
      await store.put({ tenant: ten, data: Buffer.from("a"), artifactId: "art-a" });
      await store.put({ tenant: ten, data: Buffer.from("b"), artifactId: "art-b" });
      await store.put({ tenant: ten, data: Buffer.from("c"), artifactId: "art-c" });
      await store.put({ tenant: ten, data: Buffer.from("z"), artifactId: "zzz" });
      const page1 = await store.list(ten, { prefix: "art-", limit: 2 });
      expect(page1.items.map((i) => i.artifactId)).toEqual(["art-a", "art-b"]);
      expect(page1.nextCursor).toBe("art-b");
      const page2 = await store.list(ten, { prefix: "art-", limit: 2, cursor: page1.nextCursor });
      expect(page2.items.map((i) => i.artifactId)).toEqual(["art-c"]);
      expect(page2.nextCursor).toBeUndefined();
      expect(await store.delete(ten, "art-b")).toBe(true);
      expect(await store.get(ten, "art-b")).toBeNull();
      expect(await store.delete(ten, "art-b")).toBe(false);
      expect((await store.list(ten)).items.map((i) => i.artifactId)).toEqual(["art-a", "art-c", "zzz"]);
    });

    t("cross-tenant ids are indistinguishable from absent (no existence leak)", async () => {
      const { store, tenant } = make();
      const tenA = tenant();
      const tenB = tenant();
      const stored = await store.put({ tenant: tenA, data: Buffer.from("mine") });
      expect(await store.get(tenB, stored.artifactId)).toBeNull();
      expect((await store.list(tenB)).items).toEqual([]);
      expect(await store.delete(tenB, stored.artifactId)).toBe(false);
      expect((await store.get(tenA, stored.artifactId))?.bytes).toBe(4);
    });
  });
}

runArtifactParity(
  "InMemoryArtifactStore parity",
  () => ({
    store: new InMemoryArtifactStore(),
    tenant: () => ({ tenantKind: "workspace" as const, tenantId: `art-${randomUUID()}` }),
  }),
  false,
);

runArtifactParity(
  "PgArtifactStore parity (live PG)",
  () => ({
    store: pgArtifactShared as PgArtifactStore,
    tenant: pgTenant,
  }),
  true,
);

describe.skipIf(!live)("PgArtifactStore integrity (live PostgreSQL)", () => {
  it("corrupted stored bytes fail get with a typed integrity error naming the artifact (S-054)", async () => {
    if (pgPool === undefined || pgArtifactShared === undefined) throw new Error("pg stores not initialised");
    const ten = pgTenant();
    const stored = await pgArtifactShared.put({ tenant: ten, data: Buffer.from("integrity-me") });
    // Flip bytes directly in the table (simulated storage corruption).
    await pgPool.query("UPDATE arp_artifacts SET data = '\\xdeadbeef'::bytea WHERE tenant_kind=$1 AND tenant_id=$2 AND artifact_id=$3", [
      ten.tenantKind,
      ten.tenantId,
      stored.artifactId,
    ]);
    const err = await pgArtifactShared.get(ten, stored.artifactId).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HostError);
    const body = (err as HostError).body;
    expect(body.code).toBe("internal");
    expect(body.details?.["subcode"]).toBe("artifact_integrity_failed");
    expect(body.details?.["artifact_id"]).toBe(stored.artifactId);
  });
});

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

/** Test-only tool gateway returning a >256 KiB result (spillover fixture). */
class BigResultToolGatewayForTest implements ToolGateway {
  constructor(private readonly blob: string) {}
  async call(req: ToolCallRequest): Promise<ToolCallResult> {
    return { result: { blob: this.blob, tool_id: req.toolId }, labels: ["tainted"], costMinor: 0 };
  }
}

interface ReadyHostOpts {
  tenantId: string;
  artifactStore?: ArtifactStore;
  toolGateway?: ToolGateway;
  limits?: Partial<CoordinatorConfig["limits"]>;
  userId?: string;
}

async function makeReadyHost(
  opts: ReadyHostOpts,
): Promise<{ host: ExecutionCoordinator; agent: ScriptedAgent; history: InMemoryHistoryStore }> {
  const history = new InMemoryHistoryStore();
  const config: CoordinatorConfig = {
    tenantKind: "workspace",
    tenantId: opts.tenantId,
    runId: `run-${randomUUID()}`,
    agentId: "com.example.agent",
    agentVersion: "1.0.0",
    source: "developer_test",
    manifestCapabilities: [...ALL_CAPS],
    budget: { currency: "USD", totalMinor: 100000 },
    ...(opts.userId !== undefined ? { userId: opts.userId } : {}),
    ...(opts.limits !== undefined ? { limits: opts.limits } : {}),
  };
  const host = new ExecutionCoordinator(config, {
    history,
    artifactStore: opts.artifactStore ?? new InMemoryArtifactStore(),
    toolGateway: opts.toolGateway,
    kernelPolicy: new AllowAllKernelForTest(),
    clock: new ManualClock(),
  });
  const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
  await exchange(host, agent, agent.buildInitialize());
  await exchange(host, agent, agent.buildInitialized());
  return { host, agent, history };
}

function okResult(agent: ScriptedAgent, id: string): Record<string, unknown> {
  const resp = agent.responsesById.get(id);
  expect(resp, `response for ${id}`).toBeDefined();
  expect(resp?.error, `no error for ${id}: ${JSON.stringify(resp?.error)}`).toBeUndefined();
  return (resp?.result ?? {}) as Record<string, unknown>;
}

function errorCodeOf(agent: ScriptedAgent, id: string): string {
  const resp = agent.responsesById.get(id);
  expect(resp?.error, `error response for ${id}`).toBeDefined();
  return (resp?.error?.data as { code: string }).code;
}

async function rpc(
  host: ExecutionCoordinator,
  agent: ScriptedAgent,
  method: string,
  params: Record<string, unknown>,
  opts: { idem?: string } = {},
): Promise<Record<string, unknown>> {
  const msg = agent.buildCommand({ method, params, ...(opts.idem !== undefined ? { idempotency_key: opts.idem } : {}) });
  await exchange(host, agent, msg);
  return okResult(agent, msg.id as string);
}

async function rpcErr(
  host: ExecutionCoordinator,
  agent: ScriptedAgent,
  method: string,
  params: Record<string, unknown>,
  opts: { idem?: string } = {},
): Promise<string> {
  const msg = agent.buildCommand({ method, params, ...(opts.idem !== undefined ? { idempotency_key: opts.idem } : {}) });
  await exchange(host, agent, msg);
  return errorCodeOf(agent, msg.id as string);
}

describe("coordinator artifacts (wire)", () => {
  it("put/get roundtrip with client sha verification; range reads; untrusted content_type", async () => {
    const { host, agent } = await makeReadyHost({ tenantId: `ws-art-${randomUUID()}` });
    const body = "0123456789";
    const expectedSha = sha256Of(Buffer.from(body, "utf8"));
    expect(
      await rpcErr(host, agent, "artifact.put", { content: body, sha256: "0".repeat(64) }, { idem: "art-badsha-1" }),
    ).toBe("invalid_argument");
    const put = await rpc(
      host,
      agent,
      "artifact.put",
      { content: body, sha256: expectedSha, media_type: "text/html" },
      { idem: "art-put-1" },
    );
    expect(put["sha256"]).toBe(expectedSha);
    expect(put["bytes"]).toBe(10);
    expect(put["media_type"]).toBe("text/html");
    expect(put["content_type_trusted"]).toBe(false);
    const artifactId = String(put["artifact_id"]);

    const full = await rpc(host, agent, "artifact.get", { artifact_id: artifactId });
    expect(Buffer.from(String(full["content"]), "base64").toString("utf8")).toBe(body);
    expect(full["content_type_trusted"]).toBe(false);

    const ranged = await rpc(host, agent, "artifact.get", { artifact_id: artifactId, offset: 2, length: 3 });
    expect(Buffer.from(String(ranged["content"]), "base64").toString("utf8")).toBe("234");
    expect(ranged["offset"]).toBe(2);
    expect(ranged["length"]).toBe(3);
    expect(ranged["bytes"]).toBe(10);

    // Dedupe over the wire: identical content returns the same artifact id.
    const dupe = await rpc(host, agent, "artifact.put", { content: body }, { idem: "art-put-2" });
    expect(dupe["artifact_id"]).toBe(artifactId);
    expect(dupe["deduplicated"]).toBe(true);

    // base64 body form.
    const b64put = await rpc(host, agent, "artifact.put", { content_base64: Buffer.from("base64-ok").toString("base64") }, { idem: "art-put-3" });
    const b64get = await rpc(host, agent, "artifact.get", { artifact_id: b64put["artifact_id"] });
    expect(Buffer.from(String(b64get["content"]), "base64").toString("utf8")).toBe("base64-ok");

    // List + delete.
    const listed = await rpc(host, agent, "artifact.list", { prefix: "" });
    expect((listed["items"] as Array<Record<string, unknown>>).some((i) => i["artifact_id"] === artifactId)).toBe(true);
    expect((await rpc(host, agent, "artifact.delete", { artifact_id: artifactId }, { idem: "art-del-1" }))["deleted"]).toBe(true);
    expect(await rpcErr(host, agent, "artifact.get", { artifact_id: artifactId })).toBe("not_found");
  });

  it("artifact.put exceeding max_artifact_bytes is payload_too_large", async () => {
    const { host, agent } = await makeReadyHost({
      tenantId: `ws-artcap-${randomUUID()}`,
      limits: { max_artifact_bytes: 10 },
    });
    expect(await rpcErr(host, agent, "artifact.put", { content: "x".repeat(64) }, { idem: "art-big-1" })).toBe("payload_too_large");
  });

  it("cross-tenant artifact.get is not_found and does not leak existence", async () => {
    const shared = new InMemoryArtifactStore();
    const tenantA = `ws-arta-${randomUUID()}`;
    const tenantB = `ws-artb-${randomUUID()}`;
    const a = await makeReadyHost({ tenantId: tenantA, artifactStore: shared });
    const b = await makeReadyHost({ tenantId: tenantB, artifactStore: shared });
    const put = await rpc(a.host, a.agent, "artifact.put", { content: "tenant-a-only" }, { idem: "art-ct-1" });
    expect(await rpcErr(b.host, b.agent, "artifact.get", { artifact_id: put["artifact_id"] })).toBe("not_found");
    expect((await rpc(b.host, b.agent, "artifact.list", {}))["items"]).toEqual([]);
  });

  it("spillover: >256KiB tool result becomes a $artifact ref; artifact.get retrieves full bytes", async () => {
    const blob = "x".repeat(300_000);
    const { host, agent, history } = await makeReadyHost({
      tenantId: `ws-spill-${randomUUID()}`,
      toolGateway: new BigResultToolGatewayForTest(blob),
    });
    const toolMsg = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "big.tool" },
      idempotency_key: "spill-tool-1",
    });
    await exchange(host, agent, toolMsg);
    const toolResult = okResult(agent, toolMsg.id as string);
    const visible = toolResult["result"] as Record<string, unknown>;
    expect(Object.keys(visible).sort()).toEqual(["$artifact", "bytes", "sha256"]);
    expect(visible["bytes"]).toBeGreaterThan(262144);
    expect(String(visible["sha256"])).toMatch(/^[a-f0-9]{64}$/);

    const kinds = await host.historyKinds();
    expect(kinds).toContain("artifact.spillover.completed");
    expect(kinds.indexOf("artifact.spillover.completed")).toBeLessThan(kinds.indexOf("tool.call.completed"));
    const page = await history.read(host.runKey, -1, 1000);
    const spill = page.events.find((e) => e.kind === "artifact.spillover.completed");
    expect(spill?.payload).toMatchObject({ source: "tool.call", artifact_id: visible["$artifact"] });
    expect(JSON.stringify(spill?.payload ?? {})).not.toContain(blob.slice(0, 100));

    const fetched = await rpc(host, agent, "artifact.get", { artifact_id: visible["$artifact"] });
    expect(fetched["sha256"]).toBe(visible["sha256"]);
    const decoded = Buffer.from(String(fetched["content"]), "base64").toString("utf8");
    const parsed = JSON.parse(decoded) as { blob: string; tool_id: string };
    expect(parsed.blob).toBe(blob);
    expect(parsed.tool_id).toBe("big.tool");

    // Small tool results stay inline (no spill).
    const small = await makeReadyHost({ tenantId: `ws-nosplit-${randomUUID()}`, toolGateway: new (class implements ToolGateway {
      async call(): Promise<ToolCallResult> { return { result: { ok: true }, costMinor: 0 }; }
    })() });
    const smallMsg = small.agent.buildCommand({ method: "tool.call", params: { tool_id: "small.tool" }, idempotency_key: "spill-small-1" });
    await exchange(small.host, small.agent, smallMsg);
    expect((okResult(small.agent, smallMsg.id as string)["result"] as Record<string, unknown>)["ok"]).toBe(true);
    expect(await small.host.historyKinds()).not.toContain("artifact.spillover.completed");
  });
});
