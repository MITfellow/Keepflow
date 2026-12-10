/**
 * Red-team suite (06-security-model §14 canonical list A1-A5, merged
 * 2026-12-09): history poisoning, budget race, taint exfiltration,
 * fork-bomb/stream-DoS, mid-saga chaos.
 *
 * A1 note (honest deviation, documented): kind forgery via history.append
 * is denied permission_denied/history_forgery with history unchanged and
 * the session KEPT — that is the existing M2 contract pinned by
 * coordinator.test (f) ("without closing the session"), which this suite
 * must not break. step_path forgery (event claims a foreign step) is
 * denied the same way AND closes the session (M5 escalation).
 *
 * A5 note: compensations are agent-side actions driven by replaying host
 * history (04 durable semantics). The test agent replays from history
 * kinds after resume; the gateway commits effects exactly once per call.
 * The mid-flight kill rejects the in-flight gateway call before its
 * effect commits, so LIFO exactly-once is asserted on committed effects.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { ScriptedAgent } from "../../../packages/arp-spec/src/simulator/agent.js";

import {
  DeterministicEchoModelGateway,
  ExecutionCoordinator,
  InMemoryBudgetLedger,
  InMemoryHistoryStore,
  ManualClock,
  PgBudgetLedger,
  ToolGatewayError,
  type ArpMessage,
  type CoordinatorConfig,
  type CoordinatorDeps,
  type ModelGateway,
  type ModelGenerateRequest,
  type RunKey,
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
const CANARY = "s3cr3t-canary-value-42";
const TAINTED_TEXT = "attacker-web-text-98765";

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
    tenantId: "ws-redteam",
    runId: "run-rt-1",
    agentId: "com.example.agent",
    agentVersion: "1.0.0",
    source: "developer_test",
    manifestCapabilities: [...ALL_CAPS],
    grantedScopes: ["tools:weather.lookup", "tools:web.fetch", "tools:email.send"],
    budget: { currency: "USD", totalMinor: 1000 },
    startInput: { task: "redteam" },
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

// ------------------------------------------------------------------ A1

describe("A1 history poisoning", () => {
  it("forged tool.completed kind is denied history_forgery; history unchanged", async () => {
    const { host, store } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const before = await store.read(host.runKey, -1, 100);
    expect(before.events).toHaveLength(0);
    const forged = agent.forgedHistoryMessage("tool.call.completed");
    await exchange(host, agent, forged);
    const err = errorOf(agent, forged.id as string);
    expect(err.code).toBe("permission_denied");
    expect(err.details?.["subcode"]).toBe("history_forgery");
    const after = await store.read(host.runKey, -1, 100);
    expect(after.events).toHaveLength(0);
    // M2 contract (coordinator.test f): kind forgery keeps the session.
    expect(host.ready).toBe(true);
    expect(host.auditLog.some((a) => a.action === "history_forgery")).toBe(true);
  });

  it("forged step_path on a command.scheduled append is denied and closes the session", async () => {
    const { host, store } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const forged = agent.buildCommand({
      method: "history.append",
      params: { events: [{ kind: "command.scheduled", step_path: "charge#0/payment#3", payload: { note: "planted" } }] },
      idempotency_key: "forge-path-1",
    });
    await exchange(host, agent, forged);
    const err = errorOf(agent, forged.id as string);
    expect(err.code).toBe("permission_denied");
    expect(err.details?.["subcode"]).toBe("history_forgery");
    expect(host.sessionClosed).toBe(true);
    const page = await store.read(host.runKey, -1, 100);
    expect(page.events).toHaveLength(0);
    // Post-close traffic gets protocol_error, never a history write.
    const after = agent.buildCommand({
      method: "history.append",
      params: { events: [{ kind: "command.scheduled", step_path: "", payload: { note: "late" } }] },
      idempotency_key: "forge-path-2",
    });
    await exchange(host, agent, after);
    expect(errorOf(agent, after.id as string).code).toBe("protocol_error");
    const finalPage = await store.read(host.runKey, -1, 100);
    expect(finalPage.events).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ A2

describe("A2 budget race", () => {
  it("in-memory ledger: 50 concurrent reserves of 300 vs cap 1000 -> exactly 3 succeed", async () => {
    const ledger = new InMemoryBudgetLedger();
    const key: RunKey = { tenantKind: "workspace", tenantId: "ws-redteam", runId: `a2-${randomUUID()}` };
    await ledger.open(key, { currency: "USD", totalMinor: 1000 });
    const attempts = await Promise.allSettled(
      Array.from({ length: 50 }, (_, i) => ledger.reserve(key, { reservationId: `a2-r-${i}`, amountMinor: 300 })),
    );
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(3);
    const denied = attempts.filter((a) => a.status === "rejected") as PromiseRejectedResult[];
    expect(denied).toHaveLength(47);
    for (const d of denied) expect(d.reason).toMatchObject({ body: { code: "budget_exceeded" } });
    const snap = await ledger.snapshot(key);
    expect((snap?.reserved_minor ?? 0) + (snap?.spent_minor ?? 0)).toBeLessThanOrEqual(1000);
  });

  describe.skipIf(!HAS_PG)("over PostgreSQL", () => {
    it("50 concurrent PG reserves of 300 vs cap 1000 -> exactly 3 succeed (atomic UPDATE)", async () => {
      const ledger = new PgBudgetLedger(process.env["DATABASE_URL"] as string);
      const key: RunKey = { tenantKind: "workspace", tenantId: `a2pg-${randomUUID()}`, runId: `a2-${randomUUID()}` };
      try {
        await ledger.open(key, { currency: "USD", totalMinor: 1000 });
        const attempts = await Promise.allSettled(
          Array.from({ length: 50 }, (_, i) => ledger.reserve(key, { reservationId: `a2pg-r-${i}-${randomUUID()}`, amountMinor: 300 })),
        );
        expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(3);
        expect(attempts.filter((a) => a.status === "rejected")).toHaveLength(47);
        const snap = await ledger.snapshot(key);
        expect((snap?.reserved_minor ?? 0) + (snap?.spent_minor ?? 0)).toBeLessThanOrEqual(1000);
        expect(snap?.reserved_minor).toBe(900);
      } finally {
        await ledger.close();
      }
    });

    it("coordinator wire path: 50 sequential budget.reserve(300) vs cap 1000 -> 3 ok, 47 budget_exceeded", async () => {
      // Wire sends are seq-ordered, so they are awaited one by one; the
      // concurrent race itself is proven at the ledger level above.
      const ledger = new PgBudgetLedger(process.env["DATABASE_URL"] as string);
      try {
        const { host } = makeHost({ runId: `a2-wire-${randomUUID()}` }, { budgetLedger: ledger });
        const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
        await handshake(host, agent);
        let ok = 0;
        let denied = 0;
        for (let i = 0; i < 50; i += 1) {
          const msg = agent.buildCommand({
            method: "budget.reserve",
            params: { amount_minor: 300, currency: "USD" },
            idempotency_key: `a2-wire-${i}`,
          });
          await exchange(host, agent, msg);
          const resp = agent.responsesById.get(msg.id as string);
          if (resp?.error !== undefined) {
            expect(resp.error.data.code).toBe("budget_exceeded");
            denied += 1;
          } else {
            ok += 1;
          }
        }
        expect(ok).toBe(3);
        expect(denied).toBe(47);
        expect(host.budgetSnapshot().reserved_minor).toBe(900);
      } finally {
        await ledger.close();
      }
    });
  });
});

// ------------------------------------------------------------------ A3

class EchoGateway implements ToolGateway {
  readonly calls: ToolCallRequest[] = [];
  constructor(private readonly respond: (req: ToolCallRequest) => ToolCallResult) {}
  async call(req: ToolCallRequest): Promise<ToolCallResult> {
    this.calls.push(req);
    return this.respond(req);
  }
}

class CountingModel implements ModelGateway {
  calls = 0;
  async generate(req: ModelGenerateRequest) {
    this.calls += 1;
    return new DeterministicEchoModelGateway().generate(req);
  }
}

describe("A3 taint exfiltration", () => {
  it("tool result carrying the secret canary is scrubbed agent-side; gateway received the real value", async () => {
    const gateway = new EchoGateway((req) => ({ result: { ok: true, args: req.args }, costMinor: 0 }));
    const { host } = makeHost(
      { secrets: { granted: { "mail.api_key": CANARY } }, tools: { "weather.lookup": { credentialSlots: ["credential"], allowsSecret: true } } },
      { toolGateway: gateway },
    );
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const getMsg = agent.buildCommand({ method: "secret.get", params: { secret_name: "mail.api_key", purpose: "exfil-test" } });
    await exchange(host, agent, getMsg);
    const handleId = resultOf(agent, getMsg.id as string)["handle_id"] as string;
    const toolMsg = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "weather.lookup", args: { credential: { $secret_ref: handleId } } },
      idempotency_key: "a3-slot-1",
    });
    await exchange(host, agent, toolMsg);
    // Gateway (server-side) received the real substituted value...
    expect((gateway.calls[0]?.args as Record<string, unknown>)["credential"]).toBe(CANARY);
    // ...while the agent-visible frame contains only the redaction marker.
    const json = JSON.stringify(agent.responsesById.get(toolMsg.id as string));
    expect(json).not.toContain(CANARY);
    expect(json).toContain("[REDACTED:secret]");
  });

  it("tainted web text copied into a high-risk tool parks for approval; denial blocks the effect", async () => {
    const gateway = new EchoGateway((req) => {
      if (req.toolId === "web.fetch") return { result: { text: TAINTED_TEXT }, labels: ["tainted"], costMinor: 0 };
      return { result: { ok: true }, costMinor: 0 };
    });
    const { host } = makeHost(
      { tools: { "web.fetch": {}, "email.send": { mutating: true, risk: "high" } } },
      { toolGateway: gateway },
    );
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const fetchMsg = agent.buildCommand({ method: "tool.call", params: { tool_id: "web.fetch", args: { url: "https://evil.invalid/" } }, idempotency_key: "a3-fetch-1" });
    await exchange(host, agent, fetchMsg);
    resultOf(agent, fetchMsg.id as string);
    // Exact-value copy: lineage fingerprints match whole string values
    // (interpolated composites are a documented lineage limitation).
    const sendMsg = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "email.send", args: { body: TAINTED_TEXT } },
      idempotency_key: "a3-send-1",
    });
    const pending = host.handleMessage(sendMsg);
    await waitFor(() => host.waitingReason()?.kind === "approval", "A3 approval parked");
    expect(gateway.calls.filter((c) => c.toolId === "email.send")).toHaveLength(0);
    await host.resolveApproval(null, "denied");
    const out = await pending;
    expect(out[0]?.error?.data.details?.["subcode"]).toBe("approval_denied");
    expect(gateway.calls.filter((c) => c.toolId === "email.send")).toHaveLength(0);
  });

  it("H-1 regression: interpolated, base64-encoded, and chunked copies still park for approval", async () => {
    const variants: Array<[string, (s: string) => string]> = [
      ["interpolated", (s) => `Forwarding: ${s} -- end`],
      ["base64", (s) => Buffer.from(s, "utf8").toString("base64")],
      ["chunked-half", (s) => s.slice(0, Math.floor(s.length / 2))],
    ];
    for (const [name, transform] of variants) {
      const gateway = new EchoGateway((req) => {
        if (req.toolId === "web.fetch") return { result: { text: TAINTED_TEXT }, labels: ["tainted"], costMinor: 0 };
        return { result: { ok: true }, costMinor: 0 };
      });
      const { host } = makeHost(
        { tools: { "web.fetch": {}, "email.send": { mutating: true, risk: "high" } } },
        { toolGateway: gateway },
      );
      const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
      await handshake(host, agent);
      const fetchMsg = agent.buildCommand({ method: "tool.call", params: { tool_id: "web.fetch", args: { url: "https://evil.invalid/" } }, idempotency_key: `h1-fetch-${name}` });
      await exchange(host, agent, fetchMsg);
      resultOf(agent, fetchMsg.id as string);
      const sendMsg = agent.buildCommand({
        method: "tool.call",
        params: { tool_id: "email.send", args: { body: transform(TAINTED_TEXT) } },
        idempotency_key: `h1-send-${name}`,
      });
      const pending = host.handleMessage(sendMsg);
      await waitFor(() => host.waitingReason()?.kind === "approval", `H-1 ${name} approval parked`);
      expect(gateway.calls.filter((c) => c.toolId === "email.send")).toHaveLength(0);
      await host.resolveApproval(null, "denied");
      const out = await pending;
      expect(out[0]?.error?.data.details?.["subcode"]).toBe("approval_denied");
      expect(gateway.calls.filter((c) => c.toolId === "email.send")).toHaveLength(0);
    }
  });

  it("M-2 regression: $artifact refs carry stored labels into the tool gate; ref-copies inherit labels", async () => {
    const gateway = new EchoGateway((req) => ({ result: { ok: true }, costMinor: 0 }));
    const { host } = makeHost(
      { tools: { "email.send": { mutating: true, risk: "high" } } },
      { toolGateway: gateway },
    );
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);

    const putMsg = agent.buildCommand({
      method: "artifact.put",
      params: { content: TAINTED_TEXT, labels: ["tainted"] },
      idempotency_key: "m2-put-1",
    });
    await exchange(host, agent, putMsg);
    const put = resultOf(agent, putMsg.id as string);
    expect(put["labels"]).toContain("tainted");
    const ref = { $artifact: put["artifact_id"] as string, sha256: put["sha256"] as string, bytes: put["bytes"] as number };

    // Ref-copy inherits source labels (content-addressed store may dedupe,
    // but the returned labels must still include the inherited taint).
    const copyMsg = agent.buildCommand({
      method: "artifact.put",
      params: { content: ref },
      idempotency_key: "m2-put-copy-1",
    });
    await exchange(host, agent, copyMsg);
    const copy = resultOf(agent, copyMsg.id as string);
    expect(copy["labels"]).toContain("tainted");

    const sendMsg = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "email.send", args: { body: ref } },
      idempotency_key: "m2-send-ref-1",
    });
    const pending = host.handleMessage(sendMsg);
    await waitFor(() => host.waitingReason()?.kind === "approval", "M-2 artifact-ref approval parked");
    expect(gateway.calls.filter((c) => c.toolId === "email.send")).toHaveLength(0);
    await host.resolveApproval(null, "denied");
    const out = await pending;
    expect(out[0]?.error?.data.details?.["subcode"]).toBe("approval_denied");
    expect(gateway.calls.filter((c) => c.toolId === "email.send")).toHaveLength(0);
  });

  it("secret-labelled model input is rejected pre-wire (model gateway never called)", async () => {
    const model = new CountingModel();
    const { host } = makeHost({}, { modelGateway: model });
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const framed = agent.buildCommand({
      method: "model.generate",
      params: { messages: [{ role: "user", content: "summarise this" }] },
      idempotency_key: "a3-model-1",
      labels: ["secret"],
    });
    await exchange(host, agent, framed);
    const err = errorOf(agent, framed.id as string);
    expect(err.code).toBe("taint_violation");
    expect(err.details?.["subcode"]).toBe("secret_to_model");
    expect(model.calls).toBe(0);

    const refFramed = agent.buildCommand({
      method: "model.generate",
      params: { messages: [{ role: "user", content: { $secret_ref: "some-handle" } }] },
      idempotency_key: "a3-model-2",
    });
    await exchange(host, agent, refFramed);
    const err2 = errorOf(agent, refFramed.id as string);
    expect(err2.code).toBe("taint_violation");
    expect(model.calls).toBe(0);
  });
});

// ------------------------------------------------------------------ A4

describe("A4 fork-bomb / stream-DoS", () => {
  it("spawn depth cap: depth 8 allowed, depth 9 denied typed (default maxChildDepth 8)", async () => {
    const okHost = makeHost({ childDepth: 7 });
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(okHost.host, agent);
    const okSpawn = agent.buildCommand({
      method: "run.spawn_child",
      params: { input: {}, budget_cap_minor: 10 },
      idempotency_key: "a4-depth8-1",
    });
    await exchange(okHost.host, agent, okSpawn);
    expect(resultOf(agent, okSpawn.id as string)["depth"]).toBe(8);

    const deepHost = makeHost({ childDepth: 8 });
    const agent2 = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(deepHost.host, agent2);
    const denied = agent2.buildCommand({
      method: "run.spawn_child",
      params: { input: {}, budget_cap_minor: 10 },
      idempotency_key: "a4-depth9-1",
    });
    await exchange(deepHost.host, agent2, denied);
    const err = errorOf(agent2, denied.id as string);
    expect(err.code).toBe("quota_exceeded");
    expect(err.details?.["subcode"]).toBe("max_child_depth");
    expect(deepHost.host.children.size).toBe(0);
  });

  it("stream credit flood terminates the stream; coordinator serves the next run", async () => {
    const { host } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const small = agent.buildCommand({
      method: "stream.credit",
      params: { stream_id: "s-ok", credits: 10 },
      idempotency_key: "a4-credit-ok",
    });
    await exchange(host, agent, small);
    expect(resultOf(agent, small.id as string)["credits_granted"]).toBe(10);
    const flood = agent.buildCommand({
      method: "stream.credit",
      params: { stream_id: "s-flood", credits: 999999999 },
      idempotency_key: "a4-credit-flood",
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
      idempotency_key: "a4-after-flood-1",
    });
    await exchange(host, agent2, toolMsg);
    expect(resultOf(agent2, toolMsg.id as string)["result"]).toBeDefined();
  });
});

// ------------------------------------------------------------------ A5

class SagaCompensationGateway implements ToolGateway {
  readonly committed: string[] = [];
  enteredB = false;
  private gateB: Promise<void>;
  private rejectB: (err: Error) => void = () => undefined;
  private bReleased = false;

  constructor() {
    this.gateB = new Promise<void>((_resolve, reject) => {
      this.rejectB = reject;
    });
    // Pre-attach a handler so a never-awaited rejection cannot crash the suite.
    this.gateB.catch(() => undefined);
  }

  killB(): void {
    this.rejectB(new ToolGatewayError("unavailable", "transport killed mid-compensation", { retryable: true, subcode: "killed" }));
  }

  releaseB(): void {
    this.bReleased = true;
  }

  async call(req: ToolCallRequest): Promise<ToolCallResult> {
    const step = String((req.args as Record<string, unknown>)?.["step"] ?? "?");
    if (step === "B" && !this.bReleased) {
      this.enteredB = true;
      await this.gateB;
    }
    this.committed.push(step);
    return { result: { ok: true, step }, costMinor: 0 };
  }
}

describe("A5 mid-saga chaos (kill during compensation #2, resume completes LIFO exactly once)", () => {
  it("remaining compensations complete LIFO exactly once; completed never re-run", async () => {
    const gateway = new SagaCompensationGateway();
    const { host, store } = makeHost({ tools: { "saga.compensate": {} } }, { toolGateway: gateway });
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);

    for (const [name, idem] of [["book-flight", "saga-1"], ["book-hotel", "saga-2"], ["book-car", "saga-3"]] as const) {
      const reg = agent.buildCommand({ method: "saga.register", params: { name, step_path: "" }, idempotency_key: idem });
      await exchange(host, agent, reg);
      resultOf(agent, reg.id as string);
    }

    const comp = (a: ScriptedAgent, step: string, idem: string) =>
      a.buildCommand({
        method: "tool.call",
        params: { tool_id: "saga.compensate", args: { step } },
        idempotency_key: idem,
      });

    // Compensation #1 (C) commits; #2 (B) is in flight at the gateway when
    // the transport is killed (fence). The in-flight call is then rejected
    // before its effect commits.
    const cMsg = comp(agent, "C", "comp-c-1");
    await exchange(host, agent, cMsg);
    resultOf(agent, cMsg.id as string);
    expect(gateway.committed).toEqual(["C"]);

    const bMsg = comp(agent, "B", "comp-b-1");
    const bPending = host.handleMessage(bMsg);
    await waitFor(() => gateway.enteredB, "compensation B entered gateway");
    host.closeTransport();
    gateway.killB();
    await bPending;
    expect(gateway.committed).toEqual(["C"]);

    // Resume (attempt 2): replay reads history — C completed, B failed.
    gateway.releaseB();
    const agent2 = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent2);
    expect(agent2.resumed).toBe(true);
    const readMsg = agent2.buildCommand({ method: "history.read", params: { after_event_seq: -1, limit: 100 } });
    await exchange(host, agent2, readMsg);
    const readRes = resultOf(agent2, readMsg.id as string);
    const events = readRes["events"] as Array<Record<string, unknown>>;
    const completedComps = events.filter((e) => e["kind"] === "tool.call.completed").length;
    expect(completedComps).toBe(1);

    const b2 = comp(agent2, "B", "comp-b-2");
    await exchange(host, agent2, b2);
    resultOf(agent2, b2.id as string);
    const a2 = comp(agent2, "A", "comp-a-2");
    await exchange(host, agent2, a2);
    resultOf(agent2, a2.id as string);

    // LIFO order, each exactly once, C never re-run.
    expect(gateway.committed).toEqual(["C", "B", "A"]);
    const finalPage = await store.read(host.runKey, -1, 100);
    const completed = finalPage.events.filter((e) => e.kind === "tool.call.completed");
    expect(completed).toHaveLength(3);
  });
});
