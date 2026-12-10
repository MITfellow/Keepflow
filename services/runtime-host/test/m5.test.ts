/**
 * SDK M5 suites (docs/sdk/01-requirements S-061..S-074, S-089..S-096;
 * 06-security-model §5 taint / §6 canary; ADR-0015; ADR-0009 boundary):
 * PG budget ledger, taint gates, canary scrubbing, children/agent.call,
 * triggers, artifact raw-bytes digests, stream-credit quota.
 *
 * Harness: real ExecutionCoordinator + arp-spec ScriptedAgent (relative
 * import, test-only). The sdk-ts child runner below serves a REAL
 * sdk-ts agent via serve() from packages/sdk-ts over a fresh child
 * coordinator + PassThrough transports (labelled test runner; the
 * transport/streams are always closed in finally — no background servers).
 * Kernel/gateways are labelled test doubles from ./fakes.ts.
 */
import { createHash, randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";

import { describe, expect, it } from "vitest";

import { canonicalBytes } from "@agentstore/arp-spec/canonical";
import { ScriptedAgent } from "../../../packages/arp-spec/src/simulator/agent.js";
import {
  defineAgent,
  serve,
  type SchemaLike,
} from "../../../packages/sdk-ts/src/index.js";

import {
  DeterministicEchoModelGateway,
  ExecutionCoordinator,
  InMemoryBudgetLedger,
  InMemoryHistoryStore,
  InMemoryTriggerStore,
  ManualClock,
  PgBudgetLedger,
  PgTriggerStore,
  StdioTransport,
  attachCoordinator,
  cronMatches,
  parseCron,
  type AgentResolver,
  type ArpMessage,
  type ChildAgentRunner,
  type ChildRunRequest,
  type ChildRunResult,
  type CoordinatorConfig,
  type CoordinatorDeps,
  type ModelGateway,
  type ModelGenerateRequest,
  type ResolvedAgent,
  type RunKey,
  type TenantRef,
  type ToolCallRequest,
  type ToolCallResult,
  type ToolGateway,
} from "../src/index.js";
import { AllowAllKernelForTest, FakeToolGatewayForTest } from "./fakes.js";

const ALL_CAPS = [
  "durable_replay", "checkpoint", "streaming_model", "streaming_tool",
  "memory", "artifacts", "ui", "children", "a2a", "triggers", "taint_labels",
];
const HAS_PG = typeof process.env["DATABASE_URL"] === "string" && process.env["DATABASE_URL"] !== "";

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(cond: () => boolean | Promise<boolean>, label: string, timeoutMs = 15000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await cond())) {
    if (performance.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
    await realSleep(5);
  }
}

function binding(overrides: Partial<CoordinatorConfig> = {}): CoordinatorConfig {
  return {
    tenantKind: "workspace",
    tenantId: "ws-m5",
    runId: "run-m5-1",
    agentId: "com.example.agent",
    agentVersion: "1.0.0",
    source: "developer_test",
    manifestCapabilities: [...ALL_CAPS],
    grantedScopes: ["tools:weather.lookup", "tools:web.fetch", "tools:email.send", "model.generate"],
    budget: { currency: "USD", totalMinor: 1000 },
    startInput: { task: "m5" },
    ...overrides,
  };
}

function makeHost(overrides: Partial<CoordinatorConfig> = {}, deps: Partial<CoordinatorDeps> = {}) {
  const store = new InMemoryHistoryStore();
  const gateway = new FakeToolGatewayForTest();
  const host = new ExecutionCoordinator(binding(overrides), {
    history: store,
    toolGateway: gateway,
    kernelPolicy: new AllowAllKernelForTest(),
    modelGateway: new DeterministicEchoModelGateway(),
    clock: new ManualClock(),
    ...deps,
  });
  return { host, store, gateway };
}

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

async function handshake(host: ExecutionCoordinator, agent: ScriptedAgent): Promise<void> {
  await exchange(host, agent, agent.buildInitialize());
  await exchange(host, agent, agent.buildInitialized());
}

function resultOf(agent: ScriptedAgent, id: string): Record<string, unknown> {
  const resp = agent.responsesById.get(id);
  expect(resp, `response for ${id}`).toBeDefined();
  expect(resp?.error, `no error for ${id}: ${JSON.stringify(resp?.error)}`).toBeUndefined();
  return (resp?.result ?? {}) as Record<string, unknown>;
}

function errorOf(agent: ScriptedAgent, id: string): { code: string; message: string; details?: Record<string, unknown> } {
  const resp = agent.responsesById.get(id);
  expect(resp?.error, `error response for ${id}`).toBeDefined();
  return resp?.error?.data as { code: string; message: string; details?: Record<string, unknown> };
}

function sha256Of(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

const textIn = {
  safeParse(data: unknown) {
    return isRec(data) && typeof data["text"] === "string"
      ? { success: true as const, data: { text: data["text"] } }
      : { success: false as const, error: { issues: [{ path: [] as Array<PropertyKey>, message: "text required" }] } };
  },
} satisfies SchemaLike<{ text: string }>;
const echoOut = {
  safeParse(data: unknown) {
    return isRec(data) && typeof data["echo"] === "string"
      ? { success: true as const, data: { echo: data["echo"] } }
      : { success: false as const, error: { issues: [{ path: [] as Array<PropertyKey>, message: "echo required" }] } };
  },
} satisfies SchemaLike<{ echo: string }>;

/** Test runner: serves a real sdk-ts agent over a fresh child coordinator. */
class SdkChildRunnerForTest implements ChildAgentRunner {
  constructor(
    private readonly deps: { history: InMemoryHistoryStore; ledger: InMemoryBudgetLedger; clock: ManualClock },
  ) {}

  async run(req: ChildRunRequest): Promise<ChildRunResult> {
    const agentDef = defineAgent({
      name: "com.example.child",
      input: textIn,
      output: echoOut,
      run: (ctx) => ({ echo: `child:${ctx.input.text}` }),
    });
    const child = new ExecutionCoordinator(
      {
        tenantKind: req.tenant.tenantKind,
        tenantId: req.tenant.tenantId,
        runId: req.childRunId,
        agentId: req.agentId ?? "com.example.child",
        agentVersion: "1.0.0",
        source: "m5_test_child_runner",
        manifestCapabilities: req.capabilities.length > 0 ? [...req.capabilities] : [...ALL_CAPS],
        grantedScopes: [...req.grantedScopes],
        budget: { currency: req.currency, totalMinor: req.budgetCapMinor },
        startInput: req.input,
        childDepth: req.depth,
        parentRunId: req.parentRunId,
        rootRunId: req.rootRunId,
      },
      {
        history: this.deps.history,
        toolGateway: new FakeToolGatewayForTest(),
        kernelPolicy: new AllowAllKernelForTest(),
        modelGateway: new DeterministicEchoModelGateway(),
        budgetLedger: this.deps.ledger,
        clock: this.deps.clock,
      },
    );
    const agentToHost = new PassThrough();
    const hostToAgent = new PassThrough();
    const hostTransport = new StdioTransport(agentToHost, hostToAgent, { onError: () => undefined });
    const detach = attachCoordinator(hostTransport, child);
    const abort = new AbortController();
    const servePromise = serve(
      agentDef,
      {
        readable: hostToAgent,
        writable: {
          write: (b: Uint8Array) => {
            agentToHost.write(b);
          },
        },
      },
      { signal: abort.signal },
    );
    servePromise.catch(() => undefined);
    try {
      const deadline = performance.now() + 10000;
      while (!child.isTerminated) {
        if (performance.now() > deadline) throw new Error("sdk child runner timed out");
        await realSleep(10);
      }
      const page = await this.deps.history.read(child.runKey, -1, Number.MAX_SAFE_INTEGER);
      const done = page.events.find((e) => e.kind === "run.completed");
      const summary = isRec(done?.payload) ? done.payload["output_summary"] : undefined;
      let output: unknown = null;
      if (typeof summary === "string") {
        try {
          output = JSON.parse(summary) as unknown;
        } catch {
          output = summary;
        }
      }
      const snap = child.budgetSnapshot();
      return {
        status: child.runState === "completed" ? "completed" : "failed",
        output,
        budgetSnapshot: snap,
        costMinor: snap.spent_minor,
      };
    } finally {
      abort.abort();
      detach();
      hostTransport.close();
      agentToHost.end();
      hostToAgent.end();
      await Promise.race([servePromise.catch(() => undefined), realSleep(300)]);
    }
  }
}

class CountingModelGateway implements ModelGateway {
  calls = 0;
  constructor(private readonly inner: ModelGateway) {}
  async generate(req: ModelGenerateRequest) {
    this.calls += 1;
    return this.inner.generate(req);
  }
}

class FixedToolGateway implements ToolGateway {
  readonly calls: ToolCallRequest[] = [];
  constructor(private readonly resultFor: (req: ToolCallRequest) => ToolCallResult) {}
  async call(req: ToolCallRequest): Promise<ToolCallResult> {
    this.calls.push(req);
    return this.resultFor(req);
  }
}

// ---------------------------------------------------------------- budget ledger

describe("M5 budget ledger (in-memory parity, S-061/S-062/S-063/S-067)", () => {
  it("reserve/settle/release reconcile exactly; double-settle fails; floats rejected", async () => {
    const ledger = new InMemoryBudgetLedger();
    const key: RunKey = { tenantKind: "workspace", tenantId: "ws-m5", runId: "run-led-1" };
    const opened = await ledger.open(key, { currency: "USD", totalMinor: 1000 });
    expect(opened.total_minor).toBe(1000);
    const t = { tenantKind: "workspace" as const, tenantId: "ws-m5" };
    void t;
    await expect(ledger.reserve(key, { reservationId: "r-float", amountMinor: 10.5 })).rejects.toMatchObject({ body: { code: "invalid_argument" } });
    await ledger.reserve(key, { reservationId: "r-1", amountMinor: 100 });
    const settled = await ledger.settle(key, "r-1", 37);
    expect(settled.spent_minor).toBe(37);
    expect(settled.reserved_minor).toBe(0);
    expect(settled.reservations).toHaveLength(0);
    await expect(ledger.settle(key, "r-1", 1)).rejects.toMatchObject({ body: { code: "not_found" } });
    await ledger.reserve(key, { reservationId: "r-2", amountMinor: 50 });
    const partial = await ledger.release(key, "r-2", 20);
    expect(partial.reserved_minor).toBe(30);
    const full = await ledger.release(key, "r-2");
    expect(full.reserved_minor).toBe(0);
    await expect(ledger.reserve(key, { reservationId: "r-3", amountMinor: 1000 })).rejects.toMatchObject({ body: { code: "budget_exceeded" } });
    const direct = await ledger.spendDirect(key, 63);
    expect(direct.spent_minor).toBe(100);
  });

  it("split escrows parent->child atomically and discharge settles child spend", async () => {
    const ledger = new InMemoryBudgetLedger();
    const parent: RunKey = { tenantKind: "workspace", tenantId: "ws-m5", runId: "parent-1" };
    const child: RunKey = { tenantKind: "workspace", tenantId: "ws-m5", runId: "child-1" };
    await ledger.open(parent, { currency: "USD", totalMinor: 1000 });
    const split = await ledger.split(parent, child, 400, { reservationId: "escrow-1" });
    expect(split.parent.reserved_minor).toBe(400);
    expect(split.child.total_minor).toBe(400);
    const childSnap = await ledger.settle(child, "nope", 0).then(() => null).catch(() => null);
    expect(childSnap).toBeNull();
    const discharged = await ledger.settle(parent, "escrow-1", 150);
    expect(discharged.reserved_minor).toBe(0);
    expect(discharged.spent_minor).toBe(150);
  });
});

describe.skipIf(!HAS_PG)("M5 budget ledger over PostgreSQL (migration 0004)", () => {
  it("50 concurrent reserves of 300 vs cap 1000: exactly 3 succeed (atomic UPDATE)", async () => {
    const ledger = new PgBudgetLedger(process.env["DATABASE_URL"] as string);
    const tenant = `m5-race-${randomUUID()}`;
    const key: RunKey = { tenantKind: "workspace", tenantId: tenant, runId: `run-${randomUUID()}` };
    try {
      await ledger.open(key, { currency: "USD", totalMinor: 1000 });
      const attempts = await Promise.allSettled(
        Array.from({ length: 50 }, (_, i) => ledger.reserve(key, { reservationId: `race-${i}-${randomUUID()}`, amountMinor: 300 })),
      );
      const ok = attempts.filter((a) => a.status === "fulfilled");
      const denied = attempts.filter((a) => a.status === "rejected");
      expect(ok).toHaveLength(3);
      expect(denied).toHaveLength(47);
      for (const d of denied) {
        expect((d as PromiseRejectedResult).reason).toMatchObject({ body: { code: "budget_exceeded" } });
      }
      const snap = await ledger.snapshot(key);
      expect(snap?.reserved_minor).toBe(900);
      expect(snap?.spent_minor).toBe(0);
      expect((snap?.reserved_minor ?? 0) + (snap?.spent_minor ?? 0)).toBeLessThanOrEqual(1000);
    } finally {
      await ledger.close();
    }
  });

  it("settle/release/split roundtrip + tenant isolation on the same run_id", async () => {
    const ledger = new PgBudgetLedger(process.env["DATABASE_URL"] as string);
    const runId = `run-${randomUUID()}`;
    const a: RunKey = { tenantKind: "workspace", tenantId: `m5-a-${randomUUID()}`, runId };
    const b: RunKey = { tenantKind: "organization", tenantId: `m5-b-${randomUUID()}`, runId };
    try {
      await ledger.open(a, { currency: "USD", totalMinor: 500 });
      await ledger.open(b, { currency: "USD", totalMinor: 500 });
      await ledger.reserve(a, { reservationId: `ra-${randomUUID()}`, amountMinor: 200 });
      const snapB = await ledger.snapshot(b);
      expect(snapB?.reserved_minor).toBe(0);
      const child: RunKey = { ...a, runId: `child-${randomUUID()}` };
      const split = await ledger.split(a, child, 100, { reservationId: `esc-${randomUUID()}` });
      expect(split.child.total_minor).toBe(100);
      const settled = await ledger.spendDirect(child, 40);
      expect(settled.spent_minor).toBe(40);
      const discharged = await ledger.settle(a, split.reservationId, 40);
      expect(discharged.spent_minor).toBe(40);
    } finally {
      await ledger.close();
    }
  });
});

describe.skipIf(!HAS_PG)("M5 coordinator budget wire over the PG ledger", () => {
  it("50 wire reserves of 300 vs cap 1000: exactly 3 succeed, rest budget_exceeded", async () => {
    const ledger = new PgBudgetLedger(process.env["DATABASE_URL"] as string);
    const runId = `run-wire-${randomUUID()}`;
    try {
      const { host } = makeHost({ runId, budget: { currency: "USD", totalMinor: 1000 } }, { budgetLedger: ledger });
      const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
      await handshake(host, agent);
      let okCount = 0;
      let deniedCount = 0;
      for (let i = 0; i < 50; i += 1) {
        const msg = agent.buildCommand({
          method: "budget.reserve",
          params: { amount_minor: 300, currency: "USD" },
          idempotency_key: `race-wire-${i}`,
        });
        await exchange(host, agent, msg);
        const resp = agent.responsesById.get(msg.id as string);
        if (resp?.error !== undefined) {
          expect(resp.error.data.code).toBe("budget_exceeded");
          deniedCount += 1;
        } else {
          okCount += 1;
        }
      }
      expect(okCount).toBe(3);
      expect(deniedCount).toBe(47);
      const snap = host.budgetSnapshot();
      expect(snap.reserved_minor + snap.spent_minor).toBeLessThanOrEqual(1000);
      expect(snap.reserved_minor).toBe(900);
    } finally {
      await ledger.close();
    }
  });
});

// ---------------------------------------------------------------- taint + canary

describe("M5 taint gates (06 §5, ADR-0015)", () => {
  const TAINTED_TEXT = "tainted-web-content-12345";
  function taintGateway(): FixedToolGateway {
    return new FixedToolGateway((req) => {
      if (req.toolId === "web.fetch") {
        return { result: { text: TAINTED_TEXT }, labels: ["tainted"], costMinor: 0 };
      }
      return { result: { ok: true, args: req.args }, costMinor: 0 };
    });
  }

  it("approval policy parks a mutating call with tainted lineage args, then proceeds on approval", async () => {
    const gateway = taintGateway();
    const { host, store } = makeHost(
      { tools: { "web.fetch": {}, "email.send": { mutating: true, risk: "high" } } },
      { toolGateway: gateway },
    );
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const fetchMsg = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "web.fetch", args: { url: "https://example.invalid/page" } },
      idempotency_key: "fetch-1",
    });
    await exchange(host, agent, fetchMsg);
    resultOf(agent, fetchMsg.id as string);

    const sendMsg = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "email.send", args: { body: TAINTED_TEXT } },
      idempotency_key: "send-1",
    });
    const pending = host.handleMessage(sendMsg);
    await waitFor(() => host.waitingReason()?.kind === "approval", "taint approval parked");
    expect(host.runState).toBe("waiting_input");
    expect(gateway.calls.filter((c) => c.toolId === "email.send")).toHaveLength(0);
    await host.resolveApproval(null, "approved");
    const out = await pending;
    expect(out[0]?.error).toBeUndefined();
    expect(gateway.calls.filter((c) => c.toolId === "email.send")).toHaveLength(1);
    const page = await store.read(host.runKey, -1, 100);
    const gateEvents = page.events.filter((e) => e.kind === "taint_gate.completed");
    expect(gateEvents.map((e) => (e.payload as Record<string, unknown>)["decision"])).toEqual(
      expect.arrayContaining(["approval_requested", "approval_granted"]),
    );
  });

  it("denied taint approval fails approval_denied and the gateway is never called", async () => {
    const gateway = taintGateway();
    const { host } = makeHost(
      { tools: { "web.fetch": {}, "email.send": { mutating: true } } },
      { toolGateway: gateway },
    );
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const fetchMsg = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "web.fetch", args: { url: "https://example.invalid/page" } },
      idempotency_key: "fetch-d-1",
    });
    await exchange(host, agent, fetchMsg);
    resultOf(agent, fetchMsg.id as string);
    const sendMsg = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "email.send", args: { body: TAINTED_TEXT } },
      idempotency_key: "send-d-1",
    });
    const pending = host.handleMessage(sendMsg);
    await waitFor(() => host.waitingReason()?.kind === "approval", "taint approval parked (deny)");
    await host.resolveApproval(null, "denied");
    const out = await pending;
    expect(out[0]?.error?.data.code).toBe("permission_denied");
    expect(out[0]?.error?.data.details?.["subcode"]).toBe("approval_denied");
    expect(gateway.calls.filter((c) => c.toolId === "email.send")).toHaveLength(0);
  });

  it("deny policy fails tainted_high_risk before any gateway call", async () => {
    const gateway = taintGateway();
    const { host } = makeHost(
      { tools: { "web.fetch": {}, "email.send": { mutating: true } }, taintPolicy: { highRiskTainted: "deny" } },
      { toolGateway: gateway },
    );
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const fetchMsg = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "web.fetch", args: { url: "https://example.invalid/page" } },
      idempotency_key: "fetch-deny-1",
    });
    await exchange(host, agent, fetchMsg);
    resultOf(agent, fetchMsg.id as string);
    const sendMsg = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "email.send", args: { body: TAINTED_TEXT } },
      idempotency_key: "send-deny-1",
    });
    await exchange(host, agent, sendMsg);
    const err = errorOf(agent, sendMsg.id as string);
    expect(err.code).toBe("taint_violation");
    expect(err.details?.["subcode"]).toBe("tainted_high_risk");
    expect(gateway.calls.filter((c) => c.toolId === "email.send")).toHaveLength(0);
  });

  it("model gate: secret lineage violates; pii needs a declared practice", async () => {
    const gateway = new FixedToolGateway((req) => {
      if (req.toolId === "web.fetch") return { result: { secretval: "topsecret-value-999" }, labels: ["secret"], costMinor: 0 };
      return { result: { email: "person@example.org" }, labels: ["pii"], costMinor: 0 };
    });
    const model = new CountingModelGateway(new DeterministicEchoModelGateway());
    const { host } = makeHost({ tools: { "web.fetch": {}, "weather.lookup": {} } }, { toolGateway: gateway, modelGateway: model });
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const sMsg = agent.buildCommand({ method: "tool.call", params: { tool_id: "web.fetch", args: {} }, idempotency_key: "sec-1" });
    await exchange(host, agent, sMsg);
    resultOf(agent, sMsg.id as string);
    const m1 = agent.buildCommand({
      method: "model.generate",
      params: { messages: [{ role: "user", content: "topsecret-value-999" }] },
      idempotency_key: "model-sec-1",
    });
    await exchange(host, agent, m1);
    const e1 = errorOf(agent, m1.id as string);
    expect(e1.code).toBe("taint_violation");
    expect(e1.details?.["subcode"]).toBe("secret_to_model");
    expect(model.calls).toBe(0);

    const pMsg = agent.buildCommand({ method: "tool.call", params: { tool_id: "weather.lookup", args: {} }, idempotency_key: "pii-1" });
    await exchange(host, agent, pMsg);
    resultOf(agent, pMsg.id as string);
    const m2 = agent.buildCommand({
      method: "model.generate",
      params: { messages: [{ role: "user", content: "person@example.org" }] },
      idempotency_key: "model-pii-1",
    });
    await exchange(host, agent, m2);
    const e2 = errorOf(agent, m2.id as string);
    expect(e2.code).toBe("taint_violation");
    expect(e2.details?.["subcode"]).toBe("undeclared_data_practice");
    expect(model.calls).toBe(0);
  });

  it("model gate: pii allowed when manifestDataPractices is declared", async () => {
    const gateway = new FixedToolGateway(() => ({ result: { email: "person@example.org" }, labels: ["pii"], costMinor: 0 }));
    const { host } = makeHost(
      { tools: { "weather.lookup": {} }, manifestDataPractices: ["pii: summarise the principal's own mail"] },
      { toolGateway: gateway },
    );
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const pMsg = agent.buildCommand({ method: "tool.call", params: { tool_id: "weather.lookup", args: {} }, idempotency_key: "pii-ok-1" });
    await exchange(host, agent, pMsg);
    resultOf(agent, pMsg.id as string);
    const m = agent.buildCommand({
      method: "model.generate",
      params: { messages: [{ role: "user", content: "person@example.org" }] },
      idempotency_key: "model-pii-ok-1",
    });
    await exchange(host, agent, m);
    const res = resultOf(agent, m.id as string);
    expect(String(res["content"])).toContain("person@example.org");
  });
});

describe("M5 canary scrubbing on every outbound path (06 §6)", () => {
  it("structural patterns in tool results are scrubbed agent-side", async () => {
    const gateway = new FixedToolGateway(() => ({
      result: { note: "leak sk-1234567890abcdef and Bearer abcdefgh12345678token here" },
      costMinor: 0,
    }));
    const { host } = makeHost({}, { toolGateway: gateway });
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const msg = agent.buildCommand({ method: "tool.call", params: { tool_id: "weather.lookup", args: {} }, idempotency_key: "canary-1" });
    await exchange(host, agent, msg);
    const json = JSON.stringify(agent.responsesById.get(msg.id as string));
    expect(json).not.toContain("sk-1234567890abcdef");
    expect(json).not.toContain("abcdefgh12345678token");
    expect(json).toContain("[REDACTED:secret]");
  });

  it("memory values containing canaries are scrubbed on read; store keeps the raw value", async () => {
    const { host } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const put = agent.buildCommand({
      method: "memory.put",
      params: { key: "k1", value: { note: "Bearer abcdefgh12345678token" } },
      idempotency_key: "mem-put-1",
    });
    await exchange(host, agent, put);
    resultOf(agent, put.id as string);
    const get = agent.buildCommand({ method: "memory.get", params: { key: "k1" }, idempotency_key: "mem-get-1" });
    await exchange(host, agent, get);
    const res = resultOf(agent, get.id as string);
    const json = JSON.stringify(res);
    expect(json).not.toContain("abcdefgh12345678token");
    expect(json).toContain("[REDACTED:secret]");
  });

  it("host-built notifications (ui.render payloads) are scrubbed at construction", async () => {
    const { host } = makeHost();
    const built = host.buildNotification("ui.render", { text: "token sk-1234567890abcdef shown" });
    expect(JSON.stringify(built)).not.toContain("sk-1234567890abcdef");
    expect(JSON.stringify(built)).toContain("[REDACTED:secret]");
  });
});

// ---------------------------------------------------------------- children + agent.call

describe("M5 children: real sdk-ts child session + attenuation + depth", () => {
  it("spawn_child executes a real sdk-ts child, await resolves once, escrow discharges", async () => {
    const history = new InMemoryHistoryStore();
    const ledger = new InMemoryBudgetLedger();
    const clock = new ManualClock();
    const runner = new SdkChildRunnerForTest({ history, ledger, clock });
    const host = new ExecutionCoordinator(binding(), {
      history,
      toolGateway: new FakeToolGatewayForTest(),
      kernelPolicy: new AllowAllKernelForTest(),
      modelGateway: new DeterministicEchoModelGateway(),
      budgetLedger: ledger,
      childRunner: runner,
      clock,
    });
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const spawnMsg = agent.buildCommand({
      method: "run.spawn_child",
      params: { input: { text: "hello-child" }, budget_cap_minor: 500 },
      idempotency_key: "spawn-sdk-1",
    });
    await exchange(host, agent, spawnMsg);
    const spawnRes = resultOf(agent, spawnMsg.id as string);
    const childId = spawnRes["child_run_id"] as string;
    expect(typeof childId).toBe("string");
    const awaitMsg = agent.buildCommand({
      method: "run.await",
      params: { child_run_id: childId, wait_id: "await-sdk-1" },
      idempotency_key: "await-sdk-1",
    });
    await exchange(host, agent, awaitMsg);
    const awaitRes = resultOf(agent, awaitMsg.id as string);
    expect(awaitRes["status"]).toBe("pending");
    await waitFor(() => host.childRecord(childId)?.status === "completed", "sdk child completes");
    const rec = host.childRecord(childId);
    expect(rec?.output).toEqual({ echo: "child:hello-child" });
    const drained = host.takeOutboundMessages();
    expect(drained.some((m) => m.method === "child.completed")).toBe(true);
    for (const m of drained) await agent.handle(m as never);
    const snap = host.budgetSnapshot();
    expect(snap.reserved_minor).toBe(0);
    const again = agent.buildCommand({
      method: "run.await",
      params: { child_run_id: childId },
      idempotency_key: "await-sdk-2",
    });
    await exchange(host, agent, again);
    const againRes = resultOf(agent, again.id as string);
    expect(againRes["status"]).toBe("completed");
    expect(againRes["outcome"]).toEqual({ echo: "child:hello-child" });
  });

  it("requested scopes beyond the parent are denied (scope_widening); depth cap is typed", async () => {
    const { host } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const wide = agent.buildCommand({
      method: "run.spawn_child",
      params: { input: {}, budget_cap_minor: 10, scopes: ["tools:email.send.evil"] },
      idempotency_key: "spawn-wide-1",
    });
    await exchange(host, agent, wide);
    const err = errorOf(agent, wide.id as string);
    expect(err.code).toBe("permission_denied");
    expect(err.details?.["subcode"]).toBe("scope_widening");

    const deep = makeHost({ childDepth: 8, maxChildDepth: 8 });
    const agent2 = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(deep.host, agent2);
    const tooDeep = agent2.buildCommand({
      method: "run.spawn_child",
      params: { input: {}, budget_cap_minor: 10 },
      idempotency_key: "spawn-deep-1",
    });
    await exchange(deep.host, agent2, tooDeep);
    const derr = errorOf(agent2, tooDeep.id as string);
    expect(derr.code).toBe("quota_exceeded");
    expect(derr.details?.["subcode"]).toBe("max_child_depth");
  });
});

describe("M5 agent.call: resolver, composable gate, revenue hook", () => {
  function fakeRunner(output: unknown, costMinor: number): ChildAgentRunner {
    return {
      async run(_req: ChildRunRequest): Promise<ChildRunResult> {
        return { status: "completed", output, costMinor };
      },
    };
  }

  it("composable target settles, charges the caller, and emits exactly one revenue hook", async () => {
    const entry: ResolvedAgent = {
      agentId: "com.example.target",
      exactVersion: "2.0.0",
      digest: "d".repeat(64),
      composable: true,
      runner: fakeRunner({ answer: 42 }, 37),
    };
    const resolver: AgentResolver = {
      async resolve(agentId) {
        return agentId === entry.agentId ? entry : null;
      },
    };
    const { host } = makeHost({}, { agentResolver: resolver });
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const msg = agent.buildCommand({
      method: "agent.call",
      params: { agent_id: "com.example.target", exact_version: "2.0.0", input: { q: "x" } },
      idempotency_key: "call-1",
    });
    await exchange(host, agent, msg);
    const res = resultOf(agent, msg.id as string);
    expect(res["output"]).toEqual({ answer: 42 });
    expect(host.budgetSnapshot().spent_minor).toBe(37);
    const records = host.revenueRecords() as Array<Record<string, unknown>>;
    expect(records).toHaveLength(1);
    expect(records[0]?.["amountMinor"]).toBe(37);
    expect(records[0]?.["basis"]).toBe("agent.call");
    expect(records[0]?.["targetAgentId"]).toBe("com.example.target");
  });

  it("non-composable -> permission_denied; unknown -> not_found; digest mismatch -> permission_denied", async () => {
    const mk = (entry: ResolvedAgent | null) => {
      const resolver: AgentResolver = {
        async resolve() {
          return entry;
        },
      };
      return makeHost({}, { agentResolver: resolver });
    };
    {
      const { host } = mk({ agentId: "com.example.closed", composable: false, runner: fakeRunner(null, 0) });
      const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
      await handshake(host, agent);
      const msg = agent.buildCommand({ method: "agent.call", params: { agent_id: "com.example.closed", input: {} }, idempotency_key: "call-closed-1" });
      await exchange(host, agent, msg);
      const err = errorOf(agent, msg.id as string);
      expect(err.code).toBe("permission_denied");
      expect(err.details?.["subcode"]).toBe("agent_not_composable");
    }
    {
      const { host } = mk(null);
      const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
      await handshake(host, agent);
      const msg = agent.buildCommand({ method: "agent.call", params: { agent_id: "com.example.missing", input: {} }, idempotency_key: "call-missing-1" });
      await exchange(host, agent, msg);
      expect(errorOf(agent, msg.id as string).code).toBe("not_found");
    }
    {
      const { host } = mk({
        agentId: "com.example.target",
        exactVersion: "2.0.0",
        digest: "d".repeat(64),
        composable: true,
        runner: fakeRunner(null, 0),
      });
      const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
      await handshake(host, agent);
      const msg = agent.buildCommand({
        method: "agent.call",
        params: { agent_id: "com.example.target", exact_version: "2.0.0", digest: "e".repeat(64), input: {} },
        idempotency_key: "call-digest-1",
      });
      await exchange(host, agent, msg);
      const err = errorOf(agent, msg.id as string);
      expect(err.code).toBe("permission_denied");
      expect(err.details?.["subcode"]).toBe("digest_mismatch");
    }
  });
});

// ---------------------------------------------------------------- triggers

describe("M5 triggers: schedule/webhook/event + overlap lanes + dead letters", () => {
  interface GateRunner extends ChildAgentRunner {
    inputs: unknown[];
    block: Promise<void> | null;
    release: () => void;
    failNext: boolean;
  }
  function gateRunner(): GateRunner {
    let releaseFn: () => void = () => undefined;
    const self: GateRunner = {
      inputs: [],
      block: null,
      release: () => releaseFn(),
      failNext: false,
      async run(req: ChildRunRequest): Promise<ChildRunResult> {
        self.inputs.push(req.input);
        if (self.block !== null) await self.block;
        if (self.failNext) {
          self.failNext = false;
          throw new Error("runner exploded");
        }
        return { status: "completed", output: { got: req.input } };
      },
    };
    return self;
  }
  function armBlock(r: GateRunner): Promise<void> {
    let rel: () => void = () => undefined;
    const p = new Promise<void>((resolve) => {
      rel = resolve;
    });
    r.block = p;
    r.release = () => {
      r.block = null;
      rel();
    };
    return p;
  }

  async function triggerHost(runner: ChildAgentRunner, store?: InMemoryTriggerStore) {
    const clock = new ManualClock("2026-12-10T12:00:30.000Z");
    const host = new ExecutionCoordinator(binding({ runId: "run-trig-1" }), {
      history: new InMemoryHistoryStore(),
      toolGateway: new FakeToolGatewayForTest(),
      kernelPolicy: new AllowAllKernelForTest(),
      modelGateway: new DeterministicEchoModelGateway(),
      childRunner: runner,
      triggerStore: store ?? new InMemoryTriggerStore(),
      clock,
    });
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    return { host, agent, clock };
  }

  async function register(host: ExecutionCoordinator, agent: ScriptedAgent, params: Record<string, unknown>, idem: string) {
    const msg = agent.buildCommand({ method: "trigger.register", params, idempotency_key: idem });
    await exchange(host, agent, msg);
    return resultOf(agent, msg.id as string);
  }

  it("schedule fires once per minute via tick due-scan (cron subset + timezone)", async () => {
    const runner = gateRunner();
    const { host, agent, clock } = await triggerHost(runner);
    await register(host, agent, { kind: "schedule", cron: "* * * * *", timezone: "UTC", input: { tick: true } }, "trig-sched-1");
    await host.tick();
    await waitFor(() => runner.inputs.length === 1, "schedule fired");
    await host.tick();
    await realSleep(20);
    expect(runner.inputs).toHaveLength(1);
    clock.advance(60_000);
    await host.tick(clock.nowMs());
    await waitFor(() => runner.inputs.length === 2, "schedule fired next minute");
    await host.whenTriggersIdle();
  });

  it("webhook delivery by token; unknown token is delivered:false without leaks", async () => {
    const runner = gateRunner();
    const { host, agent } = await triggerHost(runner);
    const reg = await register(host, agent, { kind: "webhook", path: "/hooks/in", input: { from: "template" } }, "trig-web-1");
    const token = reg["webhook_token"] as string;
    expect(typeof token).toBe("string");
    const bad = await host.deliverWebhookTrigger("no-such-token", { n: 0 });
    expect(bad.delivered).toBe(false);
    const good = await host.deliverWebhookTrigger(token, { n: 1 });
    expect(good.delivered).toBe(true);
    expect(good.status).toBe("started");
    await waitFor(() => runner.inputs.length === 1, "webhook fired");
    expect(runner.inputs[0]).toEqual({ n: 1 });
    await host.whenTriggersIdle();
  });

  it("skip policy drops concurrent fires; queue holds to maxDepth then dead-letters", async () => {
    const runner = gateRunner();
    const { host, agent } = await triggerHost(runner);
    const regSkip = await register(host, agent, { kind: "webhook", path: "/skip", webhook_token: "tok-skip", overlap_policy: { mode: "skip" } }, "trig-skip-1");
    // M-3: client-supplied tokens are ignored; server generates its own.
    const tokSkip = regSkip["webhook_token"] as string;
    expect(tokSkip).not.toBe("tok-skip");
    expect(typeof tokSkip).toBe("string");
    armBlock(runner);
    const first = await host.deliverWebhookTrigger(tokSkip, { n: 1 });
    expect(first.status).toBe("started");
    const second = await host.deliverWebhookTrigger(tokSkip, { n: 2 });
    expect(second.status).toBe("skipped");
    runner.release();
    await host.whenTriggersIdle();
    expect(runner.inputs).toHaveLength(1);

    const regQueue = await register(host, agent, { kind: "webhook", path: "/queue", overlap_policy: { mode: "queue", maxDepth: 1 } }, "trig-queue-1");
    const tokQueue = regQueue["webhook_token"] as string;
    armBlock(runner);
    await host.deliverWebhookTrigger(tokQueue, { n: 1 });
    const queued = await host.deliverWebhookTrigger(tokQueue, { n: 2 });
    expect(queued.status).toBe("queued");
    const overflow = await host.deliverWebhookTrigger(tokQueue, { n: 3 });
    expect(overflow.status).toBe("dead");
    await waitFor(async () => (await host.listDeadLetters()).length >= 1, "queue overflow dead letter");
    runner.release();
    await host.whenTriggersIdle();
    expect(runner.inputs.length).toBe(3);
  });

  it("debounce coalesces within the window and fires once with the latest payload", async () => {
    const runner = gateRunner();
    const { host, agent, clock } = await triggerHost(runner);
    const regDeb = await register(host, agent, { kind: "webhook", path: "/deb", overlap_policy: { mode: "debounce", windowMs: 5000 } }, "trig-deb-1");
    const tokDeb = regDeb["webhook_token"] as string;
    await host.deliverWebhookTrigger(tokDeb, { n: 1 });
    clock.advance(3000);
    await host.deliverWebhookTrigger(tokDeb, { n: 2 });
    await host.tick(clock.nowMs());
    expect(runner.inputs).toHaveLength(0);
    clock.advance(5000);
    await host.tick(clock.nowMs());
    await waitFor(() => runner.inputs.length === 1, "debounced fire");
    expect(runner.inputs[0]).toEqual({ n: 2 });
    await host.whenTriggersIdle();
  });

  it("cancel_previous supersedes the in-flight run; failures dead-letter", async () => {
    const runner = gateRunner();
    const { host, agent } = await triggerHost(runner);
    const regCancel = await register(host, agent, { kind: "webhook", path: "/cancel", overlap_policy: { mode: "cancel_previous" } }, "trig-cancel-1");
    const tokCancel = regCancel["webhook_token"] as string;
    armBlock(runner);
    await host.deliverWebhookTrigger(tokCancel, { n: 1 });
    await waitFor(() => runner.inputs.length === 1, "first run started");
    runner.block = null;
    await host.deliverWebhookTrigger(tokCancel, { n: 2 });
    await waitFor(() => runner.inputs.length === 2, "second run started");
    await host.whenTriggersIdle();
    expect(await host.listDeadLetters()).toHaveLength(0);

    runner.failNext = true;
    await host.deliverWebhookTrigger(tokCancel, { n: 3 });
    await waitFor(async () => (await host.listDeadLetters()).length === 1, "failure dead letter");
    const letters = await host.listDeadLetters();
    expect(letters[0]?.error.code).toBe("unavailable");
    await host.whenTriggersIdle();
  });

  it("event triggers fire by name; unregister stops delivery", async () => {
    const runner = gateRunner();
    const { host, agent } = await triggerHost(runner);
    const reg = await register(host, agent, { kind: "event", event_name: "order.shipped" }, "trig-ev-1");
    const fired = await host.deliverEventTrigger("order.shipped", { id: 7 });
    expect(fired.delivered).toBe(true);
    await waitFor(() => runner.inputs.length === 1, "event fired");
    const unreg = agent.buildCommand({ method: "trigger.unregister", params: { trigger_id: reg["trigger_id"] }, idempotency_key: "trig-ev-unreg" });
    await exchange(host, agent, unreg);
    expect(resultOf(agent, unreg.id as string)["deleted"]).toBe(true);
    const after = await host.deliverEventTrigger("order.shipped", { id: 8 });
    expect(after.delivered).toBe(false);
    await host.whenTriggersIdle();
  });

  it("cron subset: validation, dom/dow OR semantics, timezone handling", () => {
    expect(() => parseCron("* * * *")).toThrow();
    expect(() => parseCron("0 0 * JAN *")).toThrow();
    expect(() => parseCron("61 * * * *")).toThrow();
    expect(() => parseCron("0 24 * * *")).toThrow();
    const orExpr = parseCron("0 0 13 * 5");
    // 2026-12-13 is a Sunday (dom hits); 2026-12-04 is a Friday (dow hits).
    expect(cronMatches(orExpr, "UTC", Date.parse("2026-12-13T00:00:00.000Z"))).toBe(true);
    expect(cronMatches(orExpr, "UTC", Date.parse("2026-12-04T00:00:00.000Z"))).toBe(true);
    expect(cronMatches(orExpr, "UTC", Date.parse("2026-12-08T00:00:00.000Z"))).toBe(false);
    const nineAm = parseCron("0 9 * * *");
    expect(cronMatches(nineAm, "America/New_York", Date.parse("2026-12-10T14:00:00.000Z"))).toBe(true);
    expect(cronMatches(nineAm, "America/New_York", Date.parse("2026-12-10T09:00:00.000Z"))).toBe(false);
    const every15 = parseCron("*/15 * * * *");
    expect(cronMatches(every15, "UTC", Date.parse("2026-12-10T12:15:00.000Z"))).toBe(true);
    expect(cronMatches(every15, "UTC", Date.parse("2026-12-10T12:16:00.000Z"))).toBe(false);
  });
});

describe.skipIf(!HAS_PG)("M5 PgTriggerStore roundtrip", () => {
  it("put/get/findByToken/list/touch/dead-letters over PostgreSQL", async () => {
    const store = new PgTriggerStore(process.env["DATABASE_URL"] as string);
    const tenant: TenantRef = { tenantKind: "workspace", tenantId: `m5-trig-${randomUUID()}` };
    try {
      const plainToken = `tok-${randomUUID()}`;
      const rec = await store.put({
        triggerId: `t-${randomUUID()}`,
        tenantKind: tenant.tenantKind,
        tenantId: tenant.tenantId,
        ownerRunId: "run-x",
        kind: "webhook",
        path: "/h",
        webhookToken: plainToken,
        overlapPolicy: { mode: "allow" },
        input: { a: 1 },
        enabled: true,
        lastFiredAt: null,
        createdAt: new Date().toISOString(),
      });
      const found = await store.findByToken(tenant, plainToken);
      expect(found?.triggerId).toBe(rec.triggerId);
      await store.touchFired(tenant, rec.triggerId, new Date().toISOString());
      const got = await store.get(tenant, rec.triggerId);
      expect(got?.lastFiredAt).not.toBeNull();
      expect(await store.listByTenant(tenant)).toHaveLength(1);
      await store.insertDeadLetter({
        deadLetterId: `dl-${randomUUID()}`,
        tenantKind: tenant.tenantKind,
        tenantId: tenant.tenantId,
        triggerId: rec.triggerId,
        payload: { n: 1 },
        error: { code: "unavailable", message: "boom" },
        createdAt: new Date().toISOString(),
      });
      expect(await store.listDeadLetters(tenant)).toHaveLength(1);
      expect(await store.delete(tenant, rec.triggerId)).toBe(true);
      expect(await store.get(tenant, rec.triggerId)).toBeNull();
    } finally {
      await store.close();
    }
  });
});

// ---------------------------------------------------------------- artifacts digest

describe("M5 artifact raw-bytes digest rule", () => {
  it("content_base64 and $bytes_base64 envelope digest decoded raw bytes; mismatches rejected", async () => {
    const { host } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const raw = Buffer.from("hello-raw-bytes", "utf8");
    const b64 = raw.toString("base64");
    const expected = sha256Of(raw);

    const m1 = agent.buildCommand({
      method: "artifact.put",
      params: { content_base64: b64, sha256: expected },
      idempotency_key: "art-raw-1",
    });
    await exchange(host, agent, m1);
    expect(resultOf(agent, m1.id as string)["sha256"]).toBe(expected);

    const m2 = agent.buildCommand({
      method: "artifact.put",
      params: { content: { $bytes_base64: b64 }, sha256: expected },
      idempotency_key: "art-raw-2",
    });
    await exchange(host, agent, m2);
    const r2 = resultOf(agent, m2.id as string);
    expect(r2["sha256"]).toBe(expected);
    expect(r2["deduplicated"]).toBe(true);

    const envelopeSha = sha256Of(canonicalBytes({ $bytes_base64: b64 }));
    expect(envelopeSha).not.toBe(expected);
    const m3 = agent.buildCommand({
      method: "artifact.put",
      params: { content: { $bytes_base64: b64 }, sha256: envelopeSha },
      idempotency_key: "art-raw-3",
    });
    await exchange(host, agent, m3);
    const e3 = errorOf(agent, m3.id as string);
    expect(e3.code).toBe("invalid_argument");
    expect(e3.details?.["subcode"]).toBe("sha256_mismatch");
  }, 30000);

  it("plain string content digests UTF-8 raw bytes; JSON content digests canonical bytes", async () => {
    const { host } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const sMsg = agent.buildCommand({
      method: "artifact.put",
      params: { content: "hello-raw-bytes", sha256: sha256Of(Buffer.from("hello-raw-bytes", "utf8")) },
      idempotency_key: "art-str-1",
    });
    await exchange(host, agent, sMsg);
    expect(resultOf(agent, sMsg.id as string)["sha256"]).toBe(sha256Of(Buffer.from("hello-raw-bytes", "utf8")));
    const jsonSha = sha256Of(canonicalBytes({ a: 1 }));
    const jMsg = agent.buildCommand({
      method: "artifact.put",
      params: { content: { a: 1 }, sha256: jsonSha },
      idempotency_key: "art-json-1",
    });
    await exchange(host, agent, jMsg);
    expect(resultOf(agent, jMsg.id as string)["sha256"]).toBe(jsonSha);
  });
});

// ---------------------------------------------------------------- stream credit

describe("M5 stream.credit quota (A4 mechanics)", () => {
  it("over-credit terminates the stream with quota_exceeded; coordinator survives for the next run", async () => {
    const { host } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const flood = agent.buildCommand({
      method: "stream.credit",
      params: { stream_id: "s-flood", credits: 999999999 },
      idempotency_key: "credit-1",
    });
    await exchange(host, agent, flood);
    const err = errorOf(agent, flood.id as string);
    expect(err.code).toBe("quota_exceeded");
    expect(err.details?.["subcode"]).toBe("stream_credit_exceeded");
    expect(host.ready).toBe(true);
    host.closeTransport();
    const agent2 = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent2);
    expect(agent2.resumed).toBe(true);
    const toolMsg = agent2.buildCommand({
      method: "tool.call",
      params: { tool_id: "weather.lookup", args: { city: "Oslo" } },
      idempotency_key: "after-flood-1",
    });
    await exchange(host, agent2, toolMsg);
    expect(resultOf(agent2, toolMsg.id as string)["result"]).toBeDefined();
  });
});
