/**
 * E3 nondeterminism adversarial corpus (04 §13 suite 3, 07 §5.3/§14):
 * deliberately buggy TS agents driven against the ScriptedHost simulator
 * via sdk-ts serve() (m3-durable.test.ts bridge pattern).
 *
 * Oracle per case: first run completes; replay (fresh serve(), same
 * ScriptedHost history via resetSession + run.resume) MUST surface a loud
 * NondeterminismError — on the wire as an `error.report` notification with
 * code `nondeterminism_detected` (details.step_path / history_index) plus a
 * terminal run.fail — never a silent pass. Control cases at the bottom are
 * the legitimate-determinism counterexamples and MUST replay cleanly with
 * identical output.
 *
 * Divergence mechanics: the buggy choice is made in orchestration code
 * (step name or top-level tool arguments, inside a named scope so the
 * error carries step_path "work#0"). Environment flips between phases
 * simulate the replay host observing different ambient state (wall clock,
 * entropy, env, locale-parsed dates, insertion orders); intrinsic cases
 * (closure/global mutation) diverge on their own across the two runs.
 * Randomness/clock use INSIDE a step activity is Activity Code (04 §1.6)
 * and is covered as a control, not a bug.
 */
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { ScriptedHost } from "../src/simulator/index.js";
import type { ArpMessage } from "../src/simulator/types.js";
import {
  defineAgent,
  defineToolRef,
  serve,
  type AgentDefinition,
  type ByteTransport,
  LengthPrefixedTransport,
  createInMemoryPair,
} from "../../sdk-ts/src/index.js";

// ------------------------------------------------------------------- harness

interface Bridge {
  transport: LengthPrefixedTransport;
  pump: Promise<void>;
  toHost: Array<Record<string, unknown>>;
  fromHost: Array<Record<string, unknown>>;
  stop(): Promise<void>;
}

function startBridge(
  host: ScriptedHost,
  byte: ByteTransport,
  opts: { kick: "start" | "resume" | "none"; input?: unknown },
): Bridge {
  const transport = new LengthPrefixedTransport(byte);
  const toHost: Array<Record<string, unknown>> = [];
  const fromHost: Array<Record<string, unknown>> = [];
  let kicked = false;
  const pump = (async (): Promise<void> => {
    try {
      for await (const raw of transport.messages()) {
        const msg = raw as ArpMessage;
        toHost.push(raw as Record<string, unknown>);
        const outs = await host.handle(msg);
        for (const out of outs) {
          fromHost.push(out as unknown as Record<string, unknown>);
          await transport.send(out);
        }
        if (!kicked && opts.kick !== "none" && msg.method === "initialized") {
          kicked = true;
          const kickMsg =
            opts.kick === "start"
              ? host.startRun(opts.input ?? null)
              : host.buildRequest("run.resume", {
                  run_id: host.currentRunId,
                  attempt: host.currentAttempt,
                  replay_info: { is_replay: true, history_event_count: host.history.length, resume_seq: 1 },
                });
          fromHost.push(kickMsg as unknown as Record<string, unknown>);
          await transport.send(kickMsg);
        }
      }
    } catch {
      // Pump ends on transport close in tests.
    }
  })();
  return {
    transport,
    pump,
    toHost,
    fromHost,
    async stop(): Promise<void> {
      await transport.close().catch(() => undefined);
      await Promise.race([pump, new Promise((resolve) => setTimeout(resolve, 2000))]);
    },
  };
}

interface Harness<I, O> {
  host: ScriptedHost;
  bridge: Bridge;
  servePromise: Promise<void>;
  send(messages: ArpMessage[]): Promise<void>;
  stop(): Promise<void>;
}

async function startHarness<I, O>(
  agentDef: AgentDefinition<I, O>,
  host: ScriptedHost,
  opts: { kick?: "start" | "resume"; input?: unknown; capabilities?: string[] } = {},
): Promise<Harness<I, O>> {
  const [agentByte, hostByte] = createInMemoryPair();
  const bridge = startBridge(host, hostByte, {
    kick: opts.kick ?? "start",
    input: opts.input,
  });
  const servePromise = serve(agentDef, agentByte, {
    capabilities: opts.capabilities ?? ["durable_replay", "ui"],
  });
  servePromise.catch(() => undefined);
  return {
    host,
    bridge,
    servePromise,
    async send(messages: ArpMessage[]): Promise<void> {
      for (const m of messages) {
        bridge.fromHost.push(m as unknown as Record<string, unknown>);
        await bridge.transport.send(m);
      }
    },
    async stop(): Promise<void> {
      await bridge.stop();
      await Promise.race([
        servePromise.catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    },
  };
}

// Harness deadlines use performance.now so Date.now spies (ND cases) cannot
// break the harness itself.
async function waitForCond(cond: () => boolean, label: string, timeoutMs = 10000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function wireMessages(h: { bridge: Bridge }, method: string): Array<Record<string, unknown>> {
  return h.bridge.toHost.filter((m) => m["method"] === method);
}

function wireParams(msg: Record<string, unknown>): Record<string, unknown> {
  return (msg["params"] as Record<string, unknown> | undefined) ?? {};
}

async function waitWire(h: { bridge: Bridge }, method: string, count = 1): Promise<Record<string, unknown>> {
  await waitForCond(() => wireMessages(h, method).length >= count, `${count}x ${method}`);
  return wireMessages(h, method)[count - 1] as Record<string, unknown>;
}

async function waitTerminal(h: { bridge: Bridge }): Promise<Record<string, unknown>> {
  await waitForCond(
    () => h.bridge.toHost.some((m) => m["method"] === "run.complete" || m["method"] === "run.fail"),
    "terminal run.complete/run.fail",
  );
  return h.bridge.toHost.find(
    (m) => m["method"] === "run.complete" || m["method"] === "run.fail",
  ) as Record<string, unknown>;
}

interface CaseOpts {
  /** Exact expected phase-1 output (skipped when checkFirst is given). */
  firstOutput?: unknown;
  checkFirst?: (output: Record<string, unknown>) => void;
  /** Flip ambient state between phase 1 and replay. */
  flip?: () => void;
  driveFirst?: (h: Harness<never, never>) => Promise<void>;
  /** Buggy cases: expected step_path in the nondeterminism error. */
  expectStepPath?: string;
  /** Controls: replay must complete with identical output. */
  expectCleanReplay?: boolean;
}

interface CaseResult {
  firstOutput: Record<string, unknown>;
  replayWires: Array<Record<string, unknown>>;
  replayOutput?: Record<string, unknown>;
}

async function runCase<I, O>(
  agent: AgentDefinition<I, O>,
  host: ScriptedHost,
  opts: CaseOpts,
): Promise<CaseResult> {
  const h1 = await startHarness(agent, host, { kick: "start", input: { text: "x" } });
  let firstOutput: Record<string, unknown>;
  try {
    if (opts.driveFirst !== undefined) await opts.driveFirst(h1 as unknown as Harness<never, never>);
    const term1 = await waitTerminal(h1);
    expect(term1["method"], "phase 1 must complete").toBe("run.complete");
    firstOutput = wireParams(term1)["output"] as Record<string, unknown>;
    if (opts.checkFirst !== undefined) opts.checkFirst(firstOutput);
    else expect(firstOutput).toEqual(opts.firstOutput);
  } finally {
    await h1.stop();
  }

  opts.flip?.();
  host.resetSession();

  const h2 = await startHarness(agent, host, { kick: "resume" });
  try {
    const term2 = await waitTerminal(h2);
    if (opts.expectCleanReplay === true) {
      expect(term2["method"], "control replay must complete cleanly").toBe("run.complete");
      const out2 = wireParams(term2)["output"] as Record<string, unknown>;
      expect(out2, "control replay output identical to phase 1").toEqual(firstOutput);
      return { firstOutput, replayWires: h2.bridge.toHost, replayOutput: out2 };
    }
    // Buggy case: loud NondeterminismError, never silent completion.
    expect(term2["method"], "buggy replay must fail loudly").toBe("run.fail");
    const report = wireMessages(h2, "error.report")[0];
    expect(report, "error.report notification emitted on replay mismatch").toBeDefined();
    const reportParams = wireParams(report as Record<string, unknown>);
    expect(reportParams["code"]).toBe("nondeterminism_detected");
    const details = (reportParams["details"] as Record<string, unknown> | undefined) ?? {};
    if (opts.expectStepPath !== undefined) {
      expect(details["step_path"]).toBe(opts.expectStepPath);
    }
    expect(typeof details["history_index"]).toBe("number");
    expect(wireMessages(h2, "run.complete")).toHaveLength(0);
    return { firstOutput, replayWires: h2.bridge.toHost };
  } finally {
    await h2.stop();
  }
}

/** Agent whose in-scope step NAME is chosen by pick() (orchestration). */
function labelAgent(pick: () => string): AgentDefinition<{ text: string }, { label: string }> {
  return defineAgent({
    name: "nd-label-agent",
    input: z.object({ text: z.string() }),
    output: z.object({ label: z.string() }),
    async run(ctx) {
      return ctx.scope({ name: "work" }, async () => {
        const label = pick();
        const value = await ctx.step(label, async () => label);
        return { label: value };
      });
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------- bugs

describe("E3 nondeterminism corpus — buggy agents must be caught at replay", () => {
  it("ND-01 closure counter mutated across executions", async () => {
    let calls = 0;
    const agent = labelAgent(() => {
      calls += 1;
      return calls === 1 ? "first" : "later";
    });
    await runCase(agent, new ScriptedHost({}), {
      firstOutput: { label: "first" },
      expectStepPath: "work#0",
    });
  });

  it("ND-02 Date.now() branch (wall clock)", async () => {
    const holder = { now: 1_700_000_000_000 }; // even
    vi.spyOn(Date, "now").mockImplementation(() => holder.now);
    const agent = labelAgent(() => (Date.now() % 2 === 0 ? "even" : "odd"));
    await runCase(agent, new ScriptedHost({}), {
      firstOutput: { label: "even" },
      expectStepPath: "work#0",
      flip: () => {
        holder.now = 1_700_000_000_001; // odd on the replay host
      },
    });
  });

  it("ND-03 Math.random() branch (unseeded platform RNG)", async () => {
    const holder = { v: 0.1 };
    vi.spyOn(Math, "random").mockImplementation(() => holder.v);
    const agent = labelAgent(() => (Math.random() < 0.5 ? "low" : "high"));
    await runCase(agent, new ScriptedHost({}), {
      firstOutput: { label: "low" },
      expectStepPath: "work#0",
      flip: () => {
        holder.v = 0.9;
      },
    });
  });

  it("ND-04 crypto.randomUUID() as step identity", async () => {
    const agent = labelAgent(() => `id-${randomUUID()}`);
    await runCase(agent, new ScriptedHost({}), {
      expectStepPath: "work#0",
      checkFirst: (out) => {
        expect(String(out["label"])).toMatch(/^id-[0-9a-f-]{36}$/);
      },
    });
  });

  it("ND-05 Object.keys insertion order decides the step", async () => {
    const env = { order: ["a", "b"] };
    const agent = labelAgent(() => {
      const obj: Record<string, string> = {};
      for (const k of env.order) obj[k] = k;
      return Object.keys(obj)[0] as string;
    });
    await runCase(agent, new ScriptedHost({}), {
      firstOutput: { label: "a" },
      expectStepPath: "work#0",
      flip: () => {
        env.order = ["b", "a"];
      },
    });
  });

  it("ND-06 Map insertion order decides the step", async () => {
    const env = { order: ["x", "y"] };
    const agent = labelAgent(() => {
      const map = new Map<string, string>();
      for (const k of env.order) map.set(k, k);
      return [...map.keys()][0] as string;
    });
    await runCase(agent, new ScriptedHost({}), {
      firstOutput: { label: "x" },
      expectStepPath: "work#0",
      flip: () => {
        env.order = ["y", "x"];
      },
    });
  });

  it("ND-07 Set iteration order decides the step", async () => {
    const env = { order: ["m", "n"] };
    const agent = labelAgent(() => {
      const set = new Set<string>(env.order);
      return [...set][0] as string;
    });
    await runCase(agent, new ScriptedHost({}), {
      firstOutput: { label: "m" },
      expectStepPath: "work#0",
      flip: () => {
        env.order = ["n", "m"];
      },
    });
  });

  it("ND-08 incrementing module-level global", async () => {
    ndGlobalCounter = 0;
    const agent = labelAgent(() => {
      ndGlobalCounter += 1;
      return ndGlobalCounter % 2 === 1 ? "odd" : "even";
    });
    await runCase(agent, new ScriptedHost({}), {
      firstOutput: { label: "odd" },
      expectStepPath: "work#0",
    });
  });

  it("ND-09 Date.parse of a locale-formatted string (parse-result divergence)", async () => {
    // Rationale: human/locale date strings parse to different epochs under
    // different replay-host locales/timezones; the env flip simulates the
    // different parse outcome.
    const env = { text: "2026-12-09T12:00:00.000Z" };
    const cutoff = Date.parse("2026-12-10T00:00:00.000Z");
    const agent = labelAgent(() => (Date.parse(env.text) < cutoff ? "dec9" : "dec10plus"));
    await runCase(agent, new ScriptedHost({}), {
      firstOutput: { label: "dec9" },
      expectStepPath: "work#0",
      flip: () => {
        env.text = "2026-12-11T12:00:00.000Z";
      },
    });
  });

  it("ND-10 float accumulation order", async () => {
    const env = { parts: [1e16, 1, -1e16] };
    const agent = labelAgent(() => {
      let sum = 0;
      for (const p of env.parts) sum += p;
      return sum === 0 ? "zero" : "nonzero";
    });
    await runCase(agent, new ScriptedHost({}), {
      firstOutput: { label: "zero" },
      expectStepPath: "work#0",
      flip: () => {
        env.parts = [1e16, -1e16, 1];
      },
    });
  });

  it("ND-11 new Date(ambientNow) construction", async () => {
    const env = { ms: Date.UTC(2026, 11, 9, 12) };
    const agent = labelAgent(() => (new Date(env.ms).getUTCDate() === 9 ? "d9" : "d10"));
    await runCase(agent, new ScriptedHost({}), {
      firstOutput: { label: "d9" },
      expectStepPath: "work#0",
      flip: () => {
        env.ms = Date.UTC(2026, 11, 10, 12);
      },
    });
  });

  it("ND-12 process.env read mid-run (orchestration)", async () => {
    process.env["ND_E3_CASE"] = "alpha";
    try {
      const agent = labelAgent(() => process.env["ND_E3_CASE"] ?? "missing");
      await runCase(agent, new ScriptedHost({}), {
        firstOutput: { label: "alpha" },
        expectStepPath: "work#0",
        flip: () => {
          process.env["ND_E3_CASE"] = "beta";
        },
      });
    } finally {
      delete process.env["ND_E3_CASE"];
    }
  });

  it("ND-13 seeded RNG state mutated across steps/runs", async () => {
    const state = { s: 42 };
    const agent = labelAgent(() => {
      state.s = (state.s * 9301 + 49297) % 233280;
      return state.s % 2 === 0 ? "even" : "odd";
    });
    await runCase(agent, new ScriptedHost({}), {
      firstOutput: { label: "odd" },
      expectStepPath: "work#0",
    });
  });

  it("ND-14 Promise completion-order assumption (real timer race)", async () => {
    const env = { delays: { a: 1, b: 25 } };
    const agent = defineAgent({
      name: "nd-race-order",
      input: z.object({ text: z.string() }),
      output: z.object({ label: z.string() }),
      async run(ctx) {
        return ctx.scope({ name: "work" }, async () => {
          const order: string[] = [];
          const task = async (name: string, ms: number): Promise<void> => {
            await new Promise((resolve) => setTimeout(resolve, ms));
            order.push(name);
          };
          await Promise.all([task("a", env.delays.a), task("b", env.delays.b)]);
          const label = order[0] as string;
          await ctx.step(label, async () => label);
          return { label };
        });
      },
    });
    await runCase(agent, new ScriptedHost({}), {
      firstOutput: { label: "a" },
      expectStepPath: "work#0",
      flip: () => {
        env.delays = { a: 25, b: 1 };
      },
    });
  });

  it("ND-15 shared mutable object across async branches", async () => {
    const env = { delays: { x: 1, y: 25 } };
    const agent = defineAgent({
      name: "nd-shared-mutable",
      input: z.object({ text: z.string() }),
      output: z.object({ label: z.string() }),
      async run(ctx) {
        return ctx.scope({ name: "work" }, async () => {
          const shared: string[] = [];
          const branch = async (name: string, ms: number): Promise<void> => {
            await new Promise((resolve) => setTimeout(resolve, ms));
            shared.push(name);
          };
          await Promise.all([branch("x", env.delays.x), branch("y", env.delays.y)]);
          const label = shared[0] as string;
          await ctx.step(label, async () => label);
          return { label };
        });
      },
    });
    await runCase(agent, new ScriptedHost({}), {
      firstOutput: { label: "x" },
      expectStepPath: "work#0",
      flip: () => {
        env.delays = { x: 25, y: 1 };
      },
    });
  });

  it("ND-16 unstable top-level tool argument (idempotency-key-carrying arg)", async () => {
    const EchoRef = defineToolRef({
      name: "echo.nd",
      input: z.object({ v: z.number() }),
      output: z.object({ ok: z.boolean() }),
      idempotency: "idempotent",
    });
    const env = { v: 1 };
    const agent = defineAgent({
      name: "nd-tool-arg",
      tools: [EchoRef],
      input: z.object({ text: z.string() }),
      output: z.object({ label: z.string() }),
      async run(ctx) {
        return ctx.scope({ name: "work" }, async () => {
          await ctx.tools.call(EchoRef, { v: env.v });
          return { label: `v${env.v}` };
        });
      },
    });
    const host = new ScriptedHost({ tools: { "echo.nd": { result: { ok: true } } } });
    await runCase(agent, host, {
      firstOutput: { label: "v1" },
      expectStepPath: "work#0",
      flip: () => {
        env.v = 2;
      },
    });
  });
});

// Module-level mutable global for ND-08 (deliberately shared across runs).
let ndGlobalCounter = 0;

// ------------------------------------------------------------------- controls

const T0 = Date.parse("2026-12-09T12:00:00.000Z");

describe("E3 controls — legitimate determinism must replay cleanly", () => {
  it("C1 pure step agent replays without re-issuing step.begin", async () => {
    const agent = labelAgent(() => "fixed");
    const result = await runCase(agent, new ScriptedHost({}), {
      firstOutput: { label: "fixed" },
      expectCleanReplay: true,
    });
    const replayBegins = result.replayWires.filter((m) => m["method"] === "step.begin");
    expect(replayBegins).toHaveLength(0);
  });

  it("C2 ctx.now()/ctx.sleep user replays identically without re-issuing the timer", async () => {
    const agent = defineAgent({
      name: "nd-now-sleep",
      input: z.object({ text: z.string() }),
      output: z.object({ before: z.number(), after: z.number() }),
      async run(ctx) {
        const before = ctx.now();
        await ctx.sleep(100);
        return { before, after: ctx.now() };
      },
    });
    const host = new ScriptedHost({});
    const result = await runCase(agent, host, {
      firstOutput: { before: T0, after: T0 + 100 },
      expectCleanReplay: true,
      driveFirst: async (h) => {
        await waitWire(h, "timer.start", 1);
        await h.send(host.advanceTime(100));
      },
    });
    const replayTimers = result.replayWires.filter((m) => m["method"] === "timer.start");
    expect(replayTimers).toHaveLength(0);
  });

  it("C3 ctx.random()/ctx.uuid() user replays identical draws", async () => {
    const agent = defineAgent({
      name: "nd-det-random",
      input: z.object({ text: z.string() }),
      output: z.object({ r: z.number(), u: z.string() }),
      async run(ctx) {
        const r = ctx.random();
        const u = ctx.uuid();
        await ctx.step("draw", async () => 1);
        return { r, u };
      },
    });
    await runCase(agent, new ScriptedHost({}), {
      expectCleanReplay: true,
      checkFirst: (out) => {
        const r = out["r"] as number;
        expect(r).toBeGreaterThanOrEqual(0);
        expect(r).toBeLessThan(1);
        expect(String(out["u"])).toMatch(/^[0-9a-f-]{36}$/);
      },
    });
  });

  it("C4 Math.random() INSIDE step activity is memoized Activity Code (legitimate)", async () => {
    // Rationale (04 §1.6): activity code may use real randomness; its recorded
    // outcome replays as data without re-execution.
    let executions = 0;
    const holder = { v: 0.42 };
    vi.spyOn(Math, "random").mockImplementation(() => holder.v);
    const agent = defineAgent({
      name: "nd-activity-random",
      input: z.object({ text: z.string() }),
      output: z.object({ v: z.number() }),
      async run(ctx) {
        const v = await ctx.step("roll", async () => {
          executions += 1;
          return Math.random();
        });
        return { v };
      },
    });
    await runCase(agent, new ScriptedHost({}), {
      firstOutput: { v: 0.42 },
      expectCleanReplay: true,
      flip: () => {
        holder.v = 0.99; // replay must NOT observe this: activity is memoized
      },
    });
    expect(executions, "activity executed exactly once across record+replay").toBe(1);
  });
});
