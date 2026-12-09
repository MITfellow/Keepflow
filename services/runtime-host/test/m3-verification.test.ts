/**
 * SDK M3 verification suites (docs/sdk/04-semantics.md §13/§15, 07-test-strategy
 * §5/§14): E1 exhaustive crash-fuzz, E2 permutation, E4 virtual-time torture,
 * E5 cross-language parity, E6 soak (segment-close loop; see E6 note below).
 *
 * E3 nondeterminism corpus lives in packages/arp-spec/test/nondeterminism.test.ts.
 *
 * Harness: real ExecutionCoordinator + real TS SDK agent over in-memory
 * PassThrough transports through StdioTransport/attachCoordinator (the
 * sdk-ts cross-lang-host precedent), InMemoryHistoryStore + ManualClock.
 * Tool/model gateways are test doubles in this file (labelled); the kernel
 * is AllowAllKernelForTest from ./fakes.ts. No production src/ is imported
 * beyond the coordinator/SDK public surfaces under test.
 *
 * Oracle alignments (07 §14): E1 crash points are history-event boundaries
 * (poll the store event count, then end streams + detach/fence); E2 asserts
 * invariance only for the commutative `all` join, and per-history consistency
 * for `race`.
 */
import { spawn, spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { fingerprintCommand } from "@agentstore/arp-spec";
import { ScriptedAgent } from "../../../packages/arp-spec/src/simulator/agent.js";
import {
  defineAgent,
  defineToolRef,
  serve,
  ScopeTimeoutError,
  type AgentContext,
  type AgentDefinition,
  type SchemaLike,
} from "../../../packages/sdk-ts/src/index.js";
import {
  DeterministicEchoModelGateway,
  ExecutionCoordinator,
  FrameDecoder,
  InMemoryHistoryStore,
  InMemoryTimerStore,
  ManualClock,
  StdioTransport,
  attachCoordinator,
  type ArpMessage,
  type CoordinatorConfig,
  type ModelGenerateRequest,
  type RunKey,
  type ToolCallRequest,
} from "../src/index.js";
import { AllowAllKernelForTest, FakeToolGatewayForTest } from "./fakes.js";

// ------------------------------------------------------------------ helpers

const ALL_CAPS = [
  "durable_replay", "checkpoint", "streaming_model", "streaming_tool",
  "memory", "artifacts", "ui", "children", "a2a", "triggers", "taint_labels",
];

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function immediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(cond: () => boolean | Promise<boolean>, label: string, timeoutMs = 15000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await cond())) {
    if (performance.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
    await realSleep(5);
  }
}

/** Minimal SchemaLike (this package has no zod dep; schemas are test-local). */
function schema<I>(check: (data: unknown) => I | null): SchemaLike<I> {
  return {
    safeParse(data: unknown) {
      const out = check(data);
      if (out === null) {
        return { success: false as const, error: { issues: [{ path: [] as Array<PropertyKey>, message: "schema mismatch" }] } };
      }
      return { success: true as const, data: out };
    },
  };
}

const textIn = schema<{ text: string }>((d) =>
  isRec(d) && typeof d["text"] === "string" ? { text: d["text"] } : null,
);
const echoOut = schema<{ echo: string }>((d) =>
  isRec(d) && typeof d["echo"] === "string" ? { echo: d["echo"] } : null,
);
const summaryOut = schema<{ summary: string }>((d) =>
  isRec(d) && typeof d["summary"] === "string" ? { summary: d["summary"] } : null,
);
const nIn = schema<{ n: number }>((d) =>
  isRec(d) && typeof d["n"] === "number" ? { n: d["n"] } : null,
);
const doubledOut = schema<{ result: number }>((d) =>
  isRec(d) && typeof d["result"] === "number" ? { result: d["result"] } : null,
);

const ToolFirst = defineToolRef({ name: "echo.first", input: textIn, output: echoOut, idempotency: "idempotent" });
const ToolSecond = defineToolRef({ name: "echo.second", input: nIn, output: doubledOut, idempotency: "idempotent" });
const ToolA = defineToolRef({ name: "echo.a", input: textIn, output: echoOut, idempotency: "idempotent" });
const ToolB = defineToolRef({ name: "echo.b", input: textIn, output: echoOut, idempotency: "idempotent" });
const ToolC = defineToolRef({ name: "echo.c", input: textIn, output: echoOut, idempotency: "idempotent" });
const ToolSummarize = defineToolRef({ name: "text.summarize", input: textIn, output: summaryOut, idempotency: "idempotent" });

interface DetailedCall {
  toolId: string;
  stepPath: string;
  args: unknown;
  idempotencyKey: string | null;
}

/**
 * TEST DOUBLE gateway (extends the fakes.ts recording gateway): optional
 * real-ms delay per call, or ManualClock-driven per-tool delays for E2
 * permutation. Records stepPath + idempotency key per invocation.
 */
class M3Gateway extends FakeToolGatewayForTest {
  readonly detailed: DetailedCall[] = [];
  private closed = false;

  constructor(
    private readonly delayOpts: { realDelayMs?: number; clock?: ManualClock; clockDelays?: Record<string, number> } = {},
  ) {
    super();
  }

  release(): void {
    this.closed = true;
  }

  override async call(req: ToolCallRequest): Promise<{ result: unknown; costMinor: number; provider: string }> {
    this.detailed.push({
      toolId: req.toolId,
      stepPath: req.stepPath,
      args: req.args,
      idempotencyKey: req.idempotencyKey,
    });
    const clockDelay = this.delayOpts.clockDelays?.[req.toolId];
    if (this.delayOpts.clock !== undefined && clockDelay !== undefined) {
      const clock = this.delayOpts.clock;
      const deadline = clock.nowMs() + clockDelay;
      while (!this.closed && clock.nowMs() < deadline) await immediate();
    } else if (this.delayOpts.realDelayMs !== undefined && this.delayOpts.realDelayMs > 0) {
      await realSleep(this.delayOpts.realDelayMs);
    }
    const args = isRec(req.args) ? req.args : {};
    let result: unknown;
    switch (req.toolId) {
      case "echo.first":
        result = { echo: `first:${String(args["text"] ?? "")}` };
        break;
      case "echo.second":
        result = { result: Number(args["n"] ?? 0) * 2 };
        break;
      case "echo.a":
      case "echo.b":
      case "echo.c":
        result = { echo: String(args["text"] ?? "") };
        break;
      case "text.summarize":
        result = { summary: `summary:${String(args["text"] ?? "")}` };
        break;
      default:
        result = { ok: true, tool_id: req.toolId, args: req.args };
        break;
    }
    return { result, costMinor: 0, provider: "m3-verification-test-gateway" };
  }
}

/** TEST DOUBLE model gateway: counts invocations, optional real-ms delay. */
class CountingEchoModel extends DeterministicEchoModelGateway {
  calls = 0;

  constructor(private readonly delayMs = 0) {
    super();
  }

  override async generate(req: ModelGenerateRequest): Promise<Awaited<ReturnType<DeterministicEchoModelGateway["generate"]>>> {
    this.calls += 1;
    if (this.delayMs > 0) await realSleep(this.delayMs);
    return super.generate(req);
  }
}

function binding(runId: string, overrides: Partial<CoordinatorConfig> = {}): CoordinatorConfig {
  return {
    tenantKind: "workspace",
    tenantId: "ws-m3v",
    runId,
    agentId: "com.example.benchmark",
    agentVersion: "1.0.0",
    source: "developer_test",
    manifestCapabilities: [...ALL_CAPS],
    grantedScopes: ["tools:echo.first", "tools:echo.second", "tools:echo.a", "tools:echo.b", "tools:echo.c", "tools:text.summarize"],
    budget: { currency: "USD", totalMinor: 100000 },
    startInput: { text: "hello-e1", n: 21 },
    ...overrides,
  };
}

function keyOf(runId: string): RunKey {
  return { tenantKind: "workspace", tenantId: "ws-m3v", runId };
}

async function historyEvents(store: InMemoryHistoryStore, runId: string) {
  return (await store.read(keyOf(runId), -1, 100000)).events;
}

// ------------------------------------------------------------ attempt harness

interface Attempt {
  wires: Array<Record<string, unknown>>;
  hostOut: string[];
  errors: string[];
  serveError: () => string | null;
  hostTransport: StdioTransport;
  close(): Promise<void>;
}

function startAttempt<I, O>(agent: AgentDefinition<I, O>, host: ExecutionCoordinator): Attempt {
  const agentToHost = new PassThrough();
  const hostToAgent = new PassThrough();
  const hostOut: string[] = [];
  const errors: string[] = [];
  const hostTransport = new StdioTransport(agentToHost, hostToAgent, {
    onError: (err) => {
      errors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    },
  });
  const detach = attachCoordinator(hostTransport, host);
  const origSend = hostTransport.send.bind(hostTransport);
  hostTransport.send = (m: ArpMessage): boolean => {
    const sent = origSend(m);
    const label =
      isRec(m) && typeof m["method"] === "string"
        ? String(m["method"])
        : isRec(m) && m["error"] !== undefined
          ? "response-error"
          : "response";
    const meta: Record<string, unknown> =
      isRec(m) && isRec(m["meta"]) ? (m["meta"] as Record<string, unknown>) : {};
    hostOut.push(`${label}(seq=${String(meta["seq"] ?? "?")},id=${String(m["id"] ?? "-")},sent=${String(sent)})`);
    return sent;
  };
  const decoder = new FrameDecoder();
  const wires: Array<Record<string, unknown>> = [];
  const abort = new AbortController();
  const servePromise = serve(
    agent,
    {
      readable: hostToAgent,
      writable: {
        write: (b: Uint8Array) => {
          agentToHost.write(b);
          try {
            for (const m of decoder.push(b)) wires.push(m as Record<string, unknown>);
          } catch {
            // Tap decoder: split writes are buffered by FrameDecoder.
          }
        },
      },
    },
    { signal: abort.signal },
  );
  const serveErr: { value: string | null } = { value: null };
  servePromise.catch((err: unknown) => {
    serveErr.value = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  });
  return {
    wires,
    hostOut,
    errors,
    serveError: () => serveErr.value,
    hostTransport,
    async close(): Promise<void> {
      abort.abort();
      detach();
      hostTransport.close();
      agentToHost.end();
      hostToAgent.end();
      await Promise.race([servePromise.catch(() => undefined), realSleep(300)]);
    },
  };
}

type WireSource = {
  wires: () => Array<Record<string, unknown>>;
  send: (m: ArpMessage) => void;
};

interface DriveResult {
  status: "completed" | "failed" | "crashed" | "timeout";
  output?: unknown;
  fail?: Record<string, unknown>;
  crashCount?: number;
}

async function drive(
  src: WireSource,
  host: ExecutionCoordinator,
  store: InMemoryHistoryStore,
  clock: ManualClock,
  opts: {
    crashAt?: number;
    /** Virtual ms to advance when a coordinator timer is pending. */
    timerAdvanceMs?: number;
    /** Virtual ms to advance the ManualClock on every loop (E2 gateway delays). */
    clockAdvancePerLoopMs?: number;
    timeoutMs?: number;
  } = {},
): Promise<DriveResult> {
  const deadline = performance.now() + (opts.timeoutMs ?? 20000);
  const timerAdvance = opts.timerAdvanceMs ?? 1000;
  for (;;) {
    const term = src.wires().find((m) => m["method"] === "run.complete" || m["method"] === "run.fail");
    if (term !== undefined) {
      const params = isRec(term["params"]) ? term["params"] : {};
      if (term["method"] === "run.complete") return { status: "completed", output: params["output"] };
      return { status: "failed", fail: params };
    }
    if (performance.now() > deadline) return { status: "timeout" };
    if (opts.crashAt !== undefined) {
      const count = (await store.lastSeq(host.runKey)) + 1;
      if (count >= opts.crashAt) return { status: "crashed", crashCount: count };
    }
    if (opts.clockAdvancePerLoopMs !== undefined && opts.clockAdvancePerLoopMs > 0) {
      clock.advance(opts.clockAdvancePerLoopMs);
    }
    if (host.pendingTimerIds().length > 0) {
      clock.advance(timerAdvance);
      for (const m of await host.tick()) src.send(m);
    }
    await immediate();
  }
}

function attemptSource(attempt: Attempt): WireSource {
  return { wires: () => attempt.wires, send: (m) => void attempt.hostTransport.send(m) };
}

// ------------------------------------------------------------------ E1 agent

interface BenchmarkCounters {
  entries: Record<string, number>;
  completions: Record<string, number>;
}

function freshCounters(): BenchmarkCounters {
  return { entries: {}, completions: {}, };
}

function bump(rec: Record<string, number>, key: string): void {
  rec[key] = (rec[key] ?? 0) + 1;
}

/**
 * Benchmark agent: step(tool) -> step(model.generate) -> sleep(50) -> step(tool2).
 * Completion counters increment only when the step activity completes; a
 * crash mid-activity legitimately re-attempts the activity (04 §4.1), while
 * the gateway idempotency dedupe must keep external effects exactly-once.
 */
function makeBenchmarkAgent(counters: BenchmarkCounters): AgentDefinition<
  { text: string; n: number },
  { echo: string; model: string; doubled: number; n: number }
> {
  return defineAgent({
    name: "benchmark",
    id: "com.example.benchmark",
    version: "1.0.0",
    tiers: ["fast"],
    tools: [ToolFirst, ToolSecond],
    input: schema<{ text: string; n: number }>((d) =>
      isRec(d) && typeof d["text"] === "string" && typeof d["n"] === "number" ? { text: d["text"], n: d["n"] } : null,
    ),
    output: schema<{ echo: string; model: string; doubled: number; n: number }>((d) =>
      isRec(d) && typeof d["echo"] === "string" && typeof d["model"] === "string" && typeof d["doubled"] === "number" && typeof d["n"] === "number"
        ? { echo: d["echo"], model: d["model"], doubled: d["doubled"], n: d["n"] }
        : null,
    ),
    async run(ctx: AgentContext<{ text: string; n: number }>) {
      const a = await ctx.step("first", async (s) => {
        bump(counters.entries, "first");
        const r = await s.tools.call(ToolFirst, { text: ctx.input.text });
        bump(counters.completions, "first");
        return r;
      });
      const m = await ctx.step("think", async (s) => {
        bump(counters.entries, "think");
        const r = await s.model.generate({ tier: "fast", prompt: `say:${a.echo}` });
        bump(counters.completions, "think");
        return r;
      });
      await ctx.sleep(50);
      const b = await ctx.step("second", async (s) => {
        bump(counters.entries, "second");
        const r = await s.tools.call(ToolSecond, { n: ctx.input.n });
        bump(counters.completions, "second");
        return r;
      });
      return { echo: a.echo, model: m.text, doubled: b.result, n: ctx.input.n };
    },
  });
}

interface BenchmarkRun {
  status: string;
  output: unknown;
  fail?: Record<string, unknown>;
  debug: string;
  crashed: boolean;
  gatewayCalls: DetailedCall[];
  completions: Record<string, number>;
  entries: Record<string, number>;
  modelCalls: number;
  kinds: string[];
  eventCount: number;
}

async function runBenchmarkOnce(crashAt: number | null): Promise<BenchmarkRun> {
  const counters = freshCounters();
  const agent = makeBenchmarkAgent(counters);
  const store = new InMemoryHistoryStore();
  const clock = new ManualClock();
  const gateway = new M3Gateway({ realDelayMs: 3 });
  const model = new CountingEchoModel(2);
  const host = new ExecutionCoordinator(binding("run-e1"), {
    history: store,
    timers: new InMemoryTimerStore(),
    toolGateway: gateway,
    kernelPolicy: new AllowAllKernelForTest(),
    modelGateway: model,
    clock,
  });

  let crashed = false;
  let lastAttempts: Attempt[] = [];
  const attempt1 = startAttempt(agent, host);
  let result: DriveResult = await drive(attemptSource(attempt1), host, store, clock, {
    ...(crashAt !== null ? { crashAt } : {}),
    timerAdvanceMs: 1000,
    timeoutMs: 5000,
  }).catch((): DriveResult => ({ status: "failed", fail: { message: "drive threw" } }));
  // Close (detach/fence in the crash branch below needs the coordinator
  // hook first for attempt+1; close() only tears down this transport).
  if (result.status !== "crashed") await attempt1.close();
  lastAttempts = [attempt1];

  if (result.status === "crashed") {
    crashed = true;
    await attempt1.close();
    // Quiesce in-flight attempt-1 coordinator handlers (gateway/model
    // delays are a few real ms) BEFORE fencing: fenceAttempt resets the
    // host seq spaces, and a late pre-fence handler minting a response
    // afterwards would burn seq 1 of the resumed session (observed:
    // seq_gap on the attempt-2 initialize response — see suite report).
    await realSleep(30);
    host.closeTransport(); // fenceAttempt: attempt+1, seq spaces reset
    const attempt2 = startAttempt(agent, host);
    try {
      result = await drive(attemptSource(attempt2), host, store, clock, {
        timerAdvanceMs: 1000,
        timeoutMs: 4000,
      });
    } finally {
      lastAttempts = [attempt2];
      await attempt2.close();
    }
  }

  const events = await historyEvents(store, "run-e1");
  return {
    status: result.status,
    output: result.output,
    ...(result.fail !== undefined ? { fail: result.fail } : {}),
    debug: `runState=${host.runState} attempt=${host.currentAttempt} ready=${host.ready} closed=${host.sessionClosed} wires=[${lastAttempts
      .flatMap((a) => a.wires)
      .map((w) => String(w["method"] ?? (w["error"] !== undefined ? "response-error" : "response")))
      .join(",")}] hostOut=[${lastAttempts.flatMap((a) => a.hostOut).join(",")}] errors=[${lastAttempts
      .flatMap((a) => a.errors)
      .join(" | ")}] serveErr=[${lastAttempts.map((a) => a.serveError() ?? "null").join(",")}] audit=[${host.auditLog
      .slice(-12)
      .map((a) => a.action)
      .join(",")}]`,
    crashed,
    gatewayCalls: gateway.detailed.map((c) => ({ ...c, args: c.args })),
    completions: { ...counters.completions },
    entries: { ...counters.entries },
    modelCalls: model.calls,
    kinds: events.map((e) => e.kind),
    eventCount: events.length,
  };
}

describe("E1 exhaustive crash-fuzz (benchmark agent)", () => {
  it("crash at every history-event boundary k=1..N preserves output, effects, memoization", async () => {
    const clean = await runBenchmarkOnce(null);
    expect(clean.status, `clean run status (fail=${JSON.stringify(clean.fail ?? null)})`).toBe("completed");
    expect(clean.crashed).toBe(false);
    expect(clean.eventCount, "clean history event count N").toBeGreaterThanOrEqual(8);
    expect(clean.gatewayCalls).toHaveLength(2);
    expect(clean.completions).toEqual({ first: 1, think: 1, second: 1 });

    // Collect every k instead of stopping at the first failure, so the
    // failure pattern (which crash points diverge, and how) is reported.
    const failures: string[] = [];
    const completedKs: number[] = [];
    for (let k = 1; k <= clean.eventCount; k += 1) {
      const r = await runBenchmarkOnce(k);
      const problems: string[] = [];
      if (r.status !== "completed") {
        problems.push(
          `status=${r.status} fail=${JSON.stringify(r.fail ?? null)} kinds=[${r.kinds.join(",")}] ${r.debug}`,
        );
      } else {
        if (JSON.stringify(r.output) !== JSON.stringify(clean.output)) problems.push(`output=${JSON.stringify(r.output)}`);
        if (JSON.stringify(r.gatewayCalls) !== JSON.stringify(clean.gatewayCalls)) {
          problems.push(`gatewayCalls=${JSON.stringify(r.gatewayCalls)}`);
        }
        if (JSON.stringify(r.completions) !== JSON.stringify(clean.completions)) {
          problems.push(`completions=${JSON.stringify(r.completions)}`);
        }
        if (r.modelCalls !== clean.modelCalls) problems.push(`modelCalls=${r.modelCalls}`);
        if (JSON.stringify(r.kinds) !== JSON.stringify(clean.kinds)) problems.push(`kinds=[${r.kinds.join(",")}]`);
        for (const name of ["first", "think", "second"]) {
          if ((r.entries[name] ?? 0) > (clean.completions[name] ?? 0) + 1) {
            problems.push(`entries[${name}]=${r.entries[name]}`);
          }
        }
      }
      if (problems.length === 0) completedKs.push(k);
      else failures.push(`k=${k} (crashed=${String(r.crashed)}, crashCountEnded=${r.eventCount}): ${problems.join("; ")}`);
    }
    expect(
      failures,
      `E1 failures (${failures.length}/${clean.eventCount} ks failed; completed ks=[${completedKs.join(",")}]; clean kinds=[${clean.kinds.join(",")}])`,
    ).toEqual([]);
  }, 300000);
});

// ------------------------------------------------------------------ E2

function makeParallelAgent(): AgentDefinition<{ text: string }, { joined: string; sorted: string }> {
  return defineAgent({
    name: "parallel-branches",
    id: "com.example.benchmark",
    version: "1.0.0",
    tools: [ToolA, ToolB, ToolC],
    input: textIn,
    output: schema<{ joined: string; sorted: string }>((d) =>
      isRec(d) && typeof d["joined"] === "string" && typeof d["sorted"] === "string"
        ? { joined: d["joined"], sorted: d["sorted"] }
        : null,
    ),
    async run(ctx) {
      // Branches call tools directly (no ctx.step): three simultaneous
      // step.begin appends race in the coordinator (see E2 finding in the
      // suite report); direct calls keep the prescribed ManualClock-delay
      // permutation of completions without simultaneous appends.
      const outs = await ctx.parallel([
        async () => (await ctx.tools.call(ToolA, { text: "a" })).echo,
        async () => (await ctx.tools.call(ToolB, { text: "b" })).echo,
        async () => (await ctx.tools.call(ToolC, { text: "c" })).echo,
      ]);
      return { joined: outs.join("+"), sorted: [...outs].sort().join("+") };
    },
  });
}

function makeRaceAgent(): AgentDefinition<{ text: string }, { winner: string }> {
  return defineAgent({
    name: "race-branches",
    id: "com.example.benchmark",
    version: "1.0.0",
    tools: [ToolA, ToolB, ToolC],
    input: textIn,
    output: schema<{ winner: string }>((d) =>
      isRec(d) && typeof d["winner"] === "string" ? { winner: d["winner"] } : null,
    ),
    async run(ctx) {
      const winner = await ctx.race([
        async () => (await ctx.tools.call(ToolA, { text: "a" })).echo,
        async () => (await ctx.tools.call(ToolB, { text: "b" })).echo,
        async () => (await ctx.tools.call(ToolC, { text: "c" })).echo,
      ]);
      return { winner };
    },
  });
}

async function runWithClockDelays(
  agent: AgentDefinition<{ text: string }, never>,
  delays: Record<string, number>,
  runId: string,
): Promise<{ result: DriveResult; events: Awaited<ReturnType<typeof historyEvents>>; gateway: M3Gateway; debug: string }> {
  const store = new InMemoryHistoryStore();
  const clock = new ManualClock();
  const gateway = new M3Gateway({ clock, clockDelays: delays });
  const host = new ExecutionCoordinator(binding(runId), {
    history: store,
    timers: new InMemoryTimerStore(),
    toolGateway: gateway,
    kernelPolicy: new AllowAllKernelForTest(),
    modelGateway: new CountingEchoModel(),
    clock,
  });
  const attempt = startAttempt(agent as AgentDefinition<{ text: string }, unknown>, host);
  try {
    const result = await drive(attemptSource(attempt), host, store, clock, {
      clockAdvancePerLoopMs: 6,
      timeoutMs: 30000,
    });
    const events = await historyEvents(store, runId);
    const debug = `wires=[${attempt.wires
      .map((w) => String(w["method"] ?? (w["error"] !== undefined ? "response-error" : "response")))
      .join(",")}] hostOut=[${attempt.hostOut.join(",")}] errors=[${attempt.errors.join(" | ")}] serveErr=${attempt.serveError() ?? "null"} kinds=[${events
      .map((e) => e.kind)
      .join(",")}] calls=${gateway.detailed.length}`;
    return { result, events, gateway, debug };
  } finally {
    gateway.release();
    await attempt.close();
  }
}

describe("E2 permutation / concurrency", () => {
  it("commutative join (parallel/all) is invariant under completion-order permutations", async () => {
    const agent = makeParallelAgent();
    const permutations: Array<Record<string, number>> = [
      { "echo.a": 10, "echo.b": 20, "echo.c": 30 },
      { "echo.a": 30, "echo.b": 20, "echo.c": 10 }, // reverse
      { "echo.a": 20, "echo.b": 30, "echo.c": 10 },
    ];
    const outputs: unknown[] = [];
    const toolOrders: string[] = [];
    for (const [i, delays] of permutations.entries()) {
      const { result, events, debug } = await runWithClockDelays(agent as never, delays, `run-e2-par-${i}`);
      expect(result.status, `perm ${i} status (fail=${JSON.stringify(result.fail ?? null)}, ${debug})`).toBe("completed");
      outputs.push(result.output);
      toolOrders.push(
        events
          .filter((e) => e.kind === "tool.call.completed")
          .map((e) => String(isRec(e.payload) ? (e.payload["tool_id"] ?? "") : ""))
          .join(","),
      );
    }
    // The permutations really did permute recorded completion order...
    expect(toolOrders[0]).toBe("echo.a,echo.b,echo.c");
    expect(toolOrders[1]).toBe("echo.c,echo.b,echo.a");
    expect(toolOrders[2]).toBe("echo.c,echo.a,echo.b");
    // ...yet the commutative join output is invariant.
    expect(outputs[0]).toEqual({ joined: "a+b+c", sorted: "a+b+c" });
    expect(outputs[1]).toEqual(outputs[0]);
    expect(outputs[2]).toEqual(outputs[0]);
  }, 120000);

  it("race outcome equals the history-first completion (per-history consistency)", async () => {
    const agent = makeRaceAgent();
    const legs: Array<{ delays: Record<string, number>; expectedWinner: string }> = [
      { delays: { "echo.a": 10, "echo.b": 20, "echo.c": 30 }, expectedWinner: "a" },
      { delays: { "echo.a": 30, "echo.b": 20, "echo.c": 10 }, expectedWinner: "c" },
    ];
    const toolToText: Record<string, string> = { "echo.a": "a", "echo.b": "b", "echo.c": "c" };
    for (const [i, leg] of legs.entries()) {
      const { result, events, debug } = await runWithClockDelays(agent as never, leg.delays, `run-e2-race-${i}`);
      expect(result.status, `race leg ${i} status (fail=${JSON.stringify(result.fail ?? null)}, ${debug})`).toBe("completed");
      const firstTool = events.find((e) => e.kind === "tool.call.completed");
      expect(firstTool, `race leg ${i} history has a tool completion`).toBeDefined();
      const payload = isRec(firstTool?.payload) ? firstTool.payload : {};
      const historyFirst = toolToText[String(payload["tool_id"] ?? "")];
      expect(historyFirst, `race leg ${i} first history tool maps to a branch`).toBeDefined();
      expect(result.output, `race leg ${i} output equals history-first completion`).toEqual({
        winner: historyFirst,
      });
      expect((result.output as { winner: string }).winner).toBe(leg.expectedWinner);
    }
  }, 120000);
});

// ------------------------------------------------------------------ E4

const DAY_MS = 24 * 60 * 60 * 1000;

describe("E4 virtual-time torture", () => {
  it("30-day and 365-day sleeps resolve via virtual advance in <2s wall each", async () => {
    for (const days of [30, 365]) {
      const Agent = defineAgent({
        name: "long-sleeper",
        id: "com.example.benchmark",
        version: "1.0.0",
        input: textIn,
        output: schema<{ before: number; after: number; delta: number }>((d) =>
          isRec(d) && typeof d["before"] === "number" && typeof d["after"] === "number" && typeof d["delta"] === "number"
            ? { before: d["before"], after: d["after"], delta: d["delta"] }
            : null,
        ),
        async run(ctx) {
          const before = ctx.now();
          await ctx.sleep(days * DAY_MS);
          const after = ctx.now();
          return { before, after, delta: after - before };
        },
      });
      const store = new InMemoryHistoryStore();
      const clock = new ManualClock();
      const host = new ExecutionCoordinator(binding(`run-e4-sleep-${days}`), {
        history: store,
        timers: new InMemoryTimerStore(),
        toolGateway: new M3Gateway(),
        kernelPolicy: new AllowAllKernelForTest(),
        modelGateway: new CountingEchoModel(),
        clock,
      });
      const attempt = startAttempt(Agent, host);
      const wallStart = performance.now();
      try {
        const result = await drive(attemptSource(attempt), host, store, clock, {
          timerAdvanceMs: days * DAY_MS,
          timeoutMs: 15000,
        });
        const wallMs = performance.now() - wallStart;
        expect(result.status, `${days}d sleep status (fail=${JSON.stringify(result.fail ?? null)})`).toBe("completed");
        expect(wallMs, `${days}d sleep wall ms`).toBeLessThan(2000);
        const out = result.output as { before: number; after: number; delta: number };
        expect(out.delta, `${days}d virtual delta`).toBe(days * DAY_MS);
        const kinds = (await historyEvents(store, `run-e4-sleep-${days}`)).map((e) => e.kind);
        expect(kinds.filter((k) => k === "timer.fired.completed")).toHaveLength(1);
        expect(kinds.filter((k) => k === "timer.start.completed")).toHaveLength(1);
      } finally {
        await attempt.close();
      }
    }
  }, 60000);

  it("nested scope timeout beats a long sleep; a short sleep beats its scope timeout", async () => {
    // Leg A: inner scope (60ms real) times out around sleep(60000 virtual).
    const TimeoutAgent = defineAgent({
      name: "scope-timeout-sleep",
      id: "com.example.benchmark",
      version: "1.0.0",
      input: textIn,
      output: schema<{ outcome: string }>((d) =>
        isRec(d) && typeof d["outcome"] === "string" ? { outcome: d["outcome"] } : null,
      ),
      async run(ctx) {
        try {
          await ctx.scope({ name: "outer", timeoutMs: 5000 }, async () => {
            await ctx.scope({ name: "inner", timeoutMs: 60 }, async () => {
              await ctx.sleep(60000);
            });
          });
          return { outcome: "no-timeout" };
        } catch (err) {
          return { outcome: err instanceof ScopeTimeoutError ? "scope_timeout" : (err as Error).name };
        }
      },
    });
    {
      const store = new InMemoryHistoryStore();
      const clock = new ManualClock();
      const host = new ExecutionCoordinator(binding("run-e4-scope-timeout"), {
        history: store,
        timers: new InMemoryTimerStore(),
        toolGateway: new M3Gateway(),
        kernelPolicy: new AllowAllKernelForTest(),
        modelGateway: new CountingEchoModel(),
        clock,
      });
      const attempt = startAttempt(TimeoutAgent, host);
      try {
        const result = await drive(attemptSource(attempt), host, store, clock, {
          // Do NOT advance virtual time: the inner scope timeout is a real
          // 60ms timer racing the (virtual) 60s sleep; advancing the
          // ManualClock here would fire the sleep first.
          timerAdvanceMs: 0,
          timeoutMs: 15000,
        });
        expect(result.status, `scope-timeout leg status (fail=${JSON.stringify(result.fail ?? null)})`).toBe("completed");
        expect(result.output).toEqual({ outcome: "scope_timeout" });
        const kinds = (await historyEvents(store, "run-e4-scope-timeout")).map((e) => e.kind);
        expect(kinds).not.toContain("timer.fired.completed");
        expect(kinds).toContain("timer.cancel.completed");
      } finally {
        await attempt.close();
      }
    }

    // Leg B: sleep(1000 virtual) completes well inside a 5s-real scope timeout.
    const SleepsAgent = defineAgent({
      name: "scope-sleep-ok",
      id: "com.example.benchmark",
      version: "1.0.0",
      input: textIn,
      output: schema<{ outcome: string }>((d) =>
        isRec(d) && typeof d["outcome"] === "string" ? { outcome: d["outcome"] } : null,
      ),
      async run(ctx) {
        try {
          await ctx.scope({ name: "work", timeoutMs: 5000 }, async () => {
            await ctx.sleep(1000);
          });
          return { outcome: "slept" };
        } catch (err) {
          return { outcome: err instanceof ScopeTimeoutError ? "scope_timeout" : (err as Error).name };
        }
      },
    });
    {
      const store = new InMemoryHistoryStore();
      const clock = new ManualClock();
      const host = new ExecutionCoordinator(binding("run-e4-scope-ok"), {
        history: store,
        timers: new InMemoryTimerStore(),
        toolGateway: new M3Gateway(),
        kernelPolicy: new AllowAllKernelForTest(),
        modelGateway: new CountingEchoModel(),
        clock,
      });
      const attempt = startAttempt(SleepsAgent, host);
      try {
        const result = await drive(attemptSource(attempt), host, store, clock, {
          timerAdvanceMs: 1000,
          timeoutMs: 15000,
        });
        expect(result.status, `scope-ok leg status (fail=${JSON.stringify(result.fail ?? null)})`).toBe("completed");
        expect(result.output).toEqual({ outcome: "slept" });
        const kinds = (await historyEvents(store, "run-e4-scope-ok")).map((e) => e.kind);
        expect(kinds).toContain("timer.fired.completed");
      } finally {
        await attempt.close();
      }
    }
  }, 60000);

  it("shielded saga compensation completes during cancel mid-flight; run ends cancelled", async () => {
    const comp: string[] = [];
    const Agent = defineAgent({
      name: "saga-cancel",
      id: "com.example.benchmark",
      version: "1.0.0",
      input: textIn,
      output: schema<{ done: boolean }>((d) =>
        isRec(d) && typeof d["done"] === "boolean" ? { done: d["done"] } : null,
      ),
      async run(ctx) {
        await ctx.saga(
          "charge",
          async () => ({ amount: 10 }),
          {
            compensate: async () => {
              comp.push("refund");
            },
          },
        );
        await ctx.sleep(60000);
        return { done: true };
      },
    });
    const store = new InMemoryHistoryStore();
    const clock = new ManualClock();
    const host = new ExecutionCoordinator(binding("run-e4-saga-cancel"), {
      history: store,
      timers: new InMemoryTimerStore(),
      toolGateway: new M3Gateway(),
      kernelPolicy: new AllowAllKernelForTest(),
      modelGateway: new CountingEchoModel(),
      clock,
    });
    const attempt = startAttempt(Agent, host);
    try {
      await waitFor(
        async () => {
          const kinds = (await historyEvents(store, "run-e4-saga-cancel")).map((e) => e.kind);
          return kinds.includes("saga.register.completed") && host.pendingTimerIds().length > 0;
        },
        "saga registered and sleep pending",
        15000,
      );
      attempt.hostTransport.send(
        host.cancelRun({ grace_deadline: new Date(clock.nowMs() + 120000).toISOString() }),
      );
      const result = await drive(attemptSource(attempt), host, store, clock, {
        timerAdvanceMs: 1000,
        timeoutMs: 15000,
      });
      expect(result.status, `cancel leg status (fail=${JSON.stringify(result.fail ?? null)})`).toBe("failed");
      expect(result.fail?.["code"]).toBe("cancelled");
      expect(comp, "shielded compensation ran during cancel").toEqual(["refund"]);
      const kinds = (await historyEvents(store, "run-e4-saga-cancel")).map((e) => e.kind);
      expect(kinds).toContain("saga.register.completed");
      expect(kinds).not.toContain("run.completed");
      // Compensation step was driven on the wire (shielded step ~charge).
      const stepBegins = attempt.wires.filter((m) => m["method"] === "step.begin");
      const paramsList = stepBegins.map((m) => (isRec(m["params"]) ? String(m["params"]["name"] ?? "") : ""));
      expect(paramsList).toContain("~charge");
    } finally {
      await attempt.close();
    }
  }, 60000);
});

// ------------------------------------------------------------------ E5

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const rec = v as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(",")}}`;
}

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PY_HELLO = path.join(REPO_ROOT, "packages", "sdk-py", "examples", "hello_agent.py");

describe("E5 cross-language parity (Python hello agent vs TS equivalent)", () => {
  it("captures identical tool.call fingerprint inputs (tool_id, step_path, canonical args)", async () => {
    const pyExe = spawnSync("python", ["--version"]).status === 0 ? "python" : "python3";
    expect(spawnSync(pyExe, ["--version"]).status, "python available for E5 subprocess").toBe(0);
    const runId = "run-e5-parity-1";

    // --- TS equivalent of hello_agent.py ---
    const tsGateway = new M3Gateway();
    const tsStore = new InMemoryHistoryStore();
    const tsClock = new ManualClock();
    const tsHost = new ExecutionCoordinator(
      binding(runId, { agentId: "com.example.summarizer", startInput: { text: "hello parity" } }),
      {
        history: tsStore,
        timers: new InMemoryTimerStore(),
        toolGateway: tsGateway,
        kernelPolicy: new AllowAllKernelForTest(),
        modelGateway: new CountingEchoModel(),
        clock: tsClock,
      },
    );
    const TsAgent = defineAgent({
      name: "summarizer",
      id: "com.example.summarizer",
      version: "1.0.0",
      tools: [ToolSummarize],
      input: textIn,
      output: summaryOut,
      async run(ctx) {
        const out = await ctx.step("summarize", () => ctx.tools.call(ToolSummarize, { text: ctx.input.text }));
        return { summary: out.summary };
      },
    });
    const tsAttempt = startAttempt(TsAgent, tsHost);
    let tsResult: DriveResult;
    try {
      tsResult = await drive(attemptSource(tsAttempt), tsHost, tsStore, tsClock, { timeoutMs: 30000 });
    } finally {
      await tsAttempt.close();
    }
    expect(tsResult.status, `TS parity run status (fail=${JSON.stringify(tsResult.fail ?? null)})`).toBe("completed");

    // --- Python hello agent (subprocess over stdio) ---
    const pyGateway = new M3Gateway();
    const pyStore = new InMemoryHistoryStore();
    const pyClock = new ManualClock();
    const pyHost = new ExecutionCoordinator(
      binding(runId, { agentId: "com.example.summarizer", startInput: { text: "hello parity" } }),
      {
        history: pyStore,
        timers: new InMemoryTimerStore(),
        toolGateway: pyGateway,
        kernelPolicy: new AllowAllKernelForTest(),
        modelGateway: new CountingEchoModel(),
        clock: pyClock,
      },
    );
    const child = spawn(pyExe, [PY_HELLO], { cwd: REPO_ROOT, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    if (!child.stdin || !child.stdout) throw new Error("python child stdio missing");
    const pyWires: Array<Record<string, unknown>> = [];
    const pyDecoder = new FrameDecoder();
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        for (const m of pyDecoder.push(chunk)) pyWires.push(m as Record<string, unknown>);
      } catch {
        // Tap only; the coordinator transport owns framing errors.
      }
    });
    const pyTransport = new StdioTransport(child.stdout, child.stdin);
    const detachPy = attachCoordinator(pyTransport, pyHost);
    let pyResult: DriveResult;
    try {
      pyResult = await drive(
        { wires: () => pyWires, send: (m) => void pyTransport.send(m) },
        pyHost,
        pyStore,
        pyClock,
        { timeoutMs: 60000 },
      );
    } catch (err) {
      throw new Error(`python parity run failed (stderr tail: ${stderr.slice(-800)}): ${String(err)}`);
    } finally {
      detachPy();
      pyTransport.close();
      child.stdin.end();
      child.kill();
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        realSleep(3000),
      ]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    expect(pyResult.status, `Py parity run status (stderr tail: ${stderr.slice(-400)}, fail=${JSON.stringify(pyResult.fail ?? null)})`).toBe("completed");

    // --- Compare captured tool.call wires + gateway-side records ---
    const findToolWire = (wires: Array<Record<string, unknown>>) =>
      wires.find((m) => m["method"] === "tool.call");
    const tsWire = findToolWire(tsAttempt.wires);
    const pyWire = findToolWire(pyWires);
    expect(tsWire, "TS tool.call wire captured").toBeDefined();
    expect(pyWire, "Py tool.call wire captured").toBeDefined();
    const tsParams = isRec(tsWire?.["params"]) ? tsWire["params"] : {};
    const pyParams = isRec(pyWire?.["params"]) ? pyWire["params"] : {};
    const tsMeta = isRec(tsWire?.["meta"]) ? tsWire["meta"] : {};
    const pyMeta = isRec(pyWire?.["meta"]) ? pyWire["meta"] : {};

    expect(String(pyParams["tool_id"])).toBe(String(tsParams["tool_id"]));
    expect(String(pyParams["tool_id"])).toBe("text.summarize");
    expect(String(pyMeta["step_path"])).toBe(String(tsMeta["step_path"]));
    expect(stableStringify(pyParams["args"])).toBe(stableStringify(tsParams["args"]));

    // Fingerprint equality modulo run_id: with the SAME run_id the
    // (type, step_path, canonical_target) inputs must fingerprint identically.
    // (The wire idempotency_key derivations themselves differ by design
    // between SDKs — TS deriveKey(chain|seg|path|op|ordinal) vs Py
    // fingerprint_command — so keys are asserted only as sha256-hex shaped,
    // while the derivation INPUTS above are asserted equal.)
    const fp = (params: Record<string, unknown>, meta: Record<string, unknown>) =>
      fingerprintCommand({
        type: "tool.call",
        step_path: String(meta["step_path"] ?? ""),
        target: { tool_id: params["tool_id"], args: params["args"] },
      });
    expect(fp(pyParams, pyMeta)).toBe(fp(tsParams, tsMeta));
    expect(String(tsMeta["idempotency_key"] ?? "")).toMatch(/^[0-9a-f]{64}$/);
    expect(String(pyMeta["idempotency_key"] ?? "")).toMatch(/^[0-9a-f]{64}$/);

    expect(pyGateway.detailed).toHaveLength(1);
    expect(tsGateway.detailed).toHaveLength(1);
    expect(pyGateway.detailed[0]?.toolId).toBe(tsGateway.detailed[0]?.toolId);
    expect(pyGateway.detailed[0]?.stepPath).toBe(tsGateway.detailed[0]?.stepPath);
    expect(stableStringify(pyGateway.detailed[0]?.args)).toBe(stableStringify(tsGateway.detailed[0]?.args));

    expect(pyResult.output).toEqual(tsResult.output);
    expect(pyResult.output).toEqual({ summary: "summary:hello parity" });
  }, 180000);
});

// ------------------------------------------------------------------ E6

/** Message-level exchange pump (coordinator.test.ts precedent). */
async function exchange(host: ExecutionCoordinator, agent: ScriptedAgent, msg: unknown): Promise<void> {
  let current: unknown[] = [msg];
  for (let round = 0; round < 12; round += 1) {
    const next: unknown[] = [];
    for (const m of current) {
      const hostOut = await host.handleMessage(m as ArpMessage);
      for (const h of hostOut) next.push(...(await agent.handle(h as never)));
    }
    if (next.length === 0) break;
    current = next;
  }
}

async function handshake(host: ExecutionCoordinator, agent: ScriptedAgent): Promise<void> {
  await exchange(host, agent, agent.buildInitialize());
  await exchange(host, agent, agent.buildInitialized());
}



describe("E6 soak: 5000 continueAsNew segment closes (coordinator public API)", () => {
  // Approach (documented per task): a full TS-agent loop restarting serve()
  // per segment is not supported by the current M3 stack — the successor
  // segment header carries the carried state as payload.state, while the TS
  // SDK's resume input recovery looks for run.input/header payload.input
  // (packages/sdk-ts/src/agent.ts headerInput). Verified empirically: a
  // fresh serve() on segment 2 fails run.fail invalid_argument/
  // missing_run_input. E6 therefore drives 5000
  // real coordinator segment closes through the public handleMessage API
  // with ScriptedAgent successor sessions (waits.test.ts carry precedent),
  // which is the segment-lifecycle surface continueAsNew actually supports
  // against the coordinator today. The real-agent successor-input gap is
  // reported as a finding alongside this suite.
  it("chains 5000 segments with linear (not quadratic) store growth", async () => {
    const store = new InMemoryHistoryStore();
    const timers = new InMemoryTimerStore();
    const gateway = new FakeToolGatewayForTest();
    const clock = new ManualClock();
    const host = new ExecutionCoordinator(binding("run-e6-chain", { startInput: { n: 0 } }), {
      history: store,
      timers,
      toolGateway: gateway,
      kernelPolicy: new AllowAllKernelForTest(),
      clock,
    });
    const chainRunIds: string[] = [host.currentRunId];
    const sumBytes = async (): Promise<number> => {
      let total = 0;
      for (const id of chainRunIds) total += await store.byteTotal(keyOf(id));
      return total;
    };

    // Linear-growth guard: the coordinator's dedupe store must not retain
    // O(n^2) entries across a segment chain (aliasRun copies entries per
    // close without deleting the old run's keys — observed OOM at ~4GB
    // heap before segment 5000 when unchecked). Assert at checkpoints so
    // the suite fails fast with evidence instead of OOM-killing the worker.
    const dedupeSize = (): number =>
      (host as unknown as { dedupe: { map: Map<string, unknown> } }).dedupe.map.size;
    let bytesAt1000 = -1;
    for (let i = 1; i <= 5000; i += 1) {
      const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
      await handshake(host, agent);
      const msg = agent.buildCommand({
        method: "run.continue_as_new",
        params: { state: { n: i }, carry: { memory: true, budget: true } },
        idempotency_key: `continue-${i}`,
      });
      await exchange(host, agent, msg);
      const succ = host.successorRunIdValue;
      expect(succ, `segment ${i} successor minted`).toBeTruthy();
      chainRunIds.push(succ as string);
      if (i === 1000) bytesAt1000 = await sumBytes();
      if (i === 250 || i === 500 || i === 1000 || i === 2000 || i === 5000) {
        const size = dedupeSize();
        const heapMb = Math.round(process.memoryUsage().heapUsed / 1048576);
        expect(
          size,
          `dedupe entries after ${i} closes must grow linearly (size=${size}, heap=${heapMb}MB, expected <= ${4 * i + 32})`,
        ).toBeLessThanOrEqual(4 * i + 32);
      }
    }

    expect(host.currentSegmentSeq).toBe(5000);
    expect(new Set(chainRunIds).size).toBe(5001);

    // Successor segments are registered on the chain (the initial segment is
    // not pre-registered by the coordinator constructor).
    const segments = await store.listSegments({ tenantKind: "workspace", tenantId: "ws-m3v" }, chainRunIds[0] as string);
    expect(segments).toHaveLength(5000);
    // Carried state landed in the last successor header.
    const lastEvents = await historyEvents(store, chainRunIds[chainRunIds.length - 1] as string);
    expect(lastEvents).toHaveLength(1);
    expect(lastEvents[0]?.kind).toBe("segment.header");
    expect(isRec(lastEvents[0]?.payload) ? lastEvents[0]?.payload : {}).toMatchObject({ state: { n: 5000 } });

    // Exact event accounting: one run.continued_as_new close event per
    // predecessor segment (5000) + one segment.header per successor (5000).
    let totalEvents = 0;
    for (const id of chainRunIds) totalEvents += (await store.lastSeq(keyOf(id))) + 1;
    expect(totalEvents).toBe(10000);

    // Linear growth: bytes at 5000 segments ~= 5x bytes at 1000 segments.
    const totalBytes = await sumBytes();
    expect(bytesAt1000).toBeGreaterThan(0);
    const ratio = totalBytes / bytesAt1000;
    expect(ratio, `byte growth ratio 5000/1000 (${totalBytes}/${bytesAt1000})`).toBeGreaterThan(4);
    expect(ratio).toBeLessThan(6);
    expect(gateway.calls).toHaveLength(0);
  }, 300000);
});
