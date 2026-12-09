/**
 * M3 durable primitives against the arp-spec ScriptedHost simulator
 * (message-level bridge, same pattern as agent-host.test.ts) plus
 * labelled in-test doubles where the simulator lacks a host feature:
 * - `input.rejected` round: simulator has no reject entry point, so the
 *   test injects the notification via host.buildNotification and counts
 *   the SDK's re-issued `input.request` wires.
 * - `budget.warning`: simulator exposes buildNotification; the test
 *   sends the notification directly.
 * No fakes live in src/.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ScriptedHost } from "../../arp-spec/src/simulator/index.js";
import type { ArpMessage } from "../../arp-spec/src/simulator/types.js";
import {
  ApprovalDeniedError,
  CancelledError,
  ScopeTimeoutError,
  defineAgent,
  defineSignal,
  serve,
  type AgentDefinition,
  type AgentStoreError,
  type ByteTransport,
  LengthPrefixedTransport,
  createInMemoryPair,
} from "../src/index.js";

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
  opts: { kick: "start" | "resume" | "none"; input?: unknown; resumeInput?: unknown },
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
                  ...(opts.resumeInput !== undefined ? { input: opts.resumeInput } : {}),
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
  agentDef: AgentDefinition<I, O>;
  send(messages: ArpMessage[]): Promise<void>;
  stop(): Promise<void>;
}

async function startHarness<I, O>(
  agentDef: AgentDefinition<I, O>,
  host: ScriptedHost,
  opts: {
    kick?: "start" | "resume";
    input?: unknown;
    resumeInput?: unknown;
    capabilities?: string[];
  } = {},
): Promise<Harness<I, O>> {
  const [agentByte, hostByte] = createInMemoryPair();
  const bridge = startBridge(host, hostByte, {
    kick: opts.kick ?? "start",
    input: opts.input,
    resumeInput: opts.resumeInput,
  });
  const servePromise = serve(agentDef, agentByte, {
    capabilities: opts.capabilities ?? ["durable_replay", "ui"],
  });
  servePromise.catch(() => undefined);
  return {
    host,
    bridge,
    servePromise,
    agentDef,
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

async function waitForCond(cond: () => boolean, label: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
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
  const term = h.bridge.toHost.find((m) => m["method"] === "run.complete" || m["method"] === "run.fail") as Record<string, unknown>;
  return term;
}

function terminalOutput(h: { bridge: Bridge }): Record<string, unknown> | undefined {
  const term = h.bridge.toHost.find((m) => m["method"] === "run.complete");
  return term !== undefined ? (wireParams(term)["output"] as Record<string, unknown> | undefined) : undefined;
}

function failParams(h: { bridge: Bridge }): Record<string, unknown> | undefined {
  const term = h.bridge.toHost.find((m) => m["method"] === "run.fail");
  return term !== undefined ? wireParams(term) : undefined;
}

const T0 = Date.parse("2026-12-09T12:00:00.000Z");

describe("M3 timers", () => {
  it("sleep/sleepUntil use timer.start (delay_ms authoritative), virtual clock, replay does not re-wait", async () => {
    const Agent = defineAgent({
      name: "com.example.sleeper",
      input: z.object({ text: z.string() }),
      output: z.object({ before: z.number(), after: z.number() }),
      async run(ctx) {
        const before = ctx.now();
        await ctx.sleep(100);
        await ctx.sleepUntil(ctx.now() + 60000);
        await ctx.sleep(0); // emits no timer
        return { before, after: ctx.now() };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitWire(h, "timer.start", 1);
      await h.send(host.advanceTime(100));
      await waitWire(h, "timer.start", 2);
      const delays = wireMessages(h, "timer.start").map((m) => wireParams(m)["delay_ms"]);
      expect(delays).toEqual([100, 60000]);
      await h.send(host.advanceTime(60000));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ before: T0, after: T0 + 100 + 60000 });
      expect(host.pendingTimerIds()).toHaveLength(0);
    } finally {
      await h.stop();
    }

    // Replay: recorded timer commands resolve without re-issuing timer.start.
    host.resetSession();
    const h2 = await startHarness(Agent, host, { kick: "resume" });
    try {
      await waitTerminal(h2);
      expect(terminalOutput(h2)).toEqual({ before: T0, after: T0 + 100 + 60000 });
      expect(wireMessages(h2, "timer.start")).toHaveLength(0);
    } finally {
      await h2.stop();
    }
  });
});

describe("M3 waits", () => {
  it("waitFor race: signal beats timeout, group_id shared, timer loser cancelled on the wire", async () => {
    const InvoicePaid = defineSignal("invoice.paid", z.object({ invoiceId: z.string() }));
    const Agent = defineAgent({
      name: "com.example.waiter",
      input: z.object({ text: z.string() }),
      output: z.object({ kind: z.string(), id: z.string(), invoiceId: z.string() }),
      async run(ctx) {
        const r = await ctx.waitFor([ctx.timeout(60000), ctx.signal(InvoicePaid)]);
        return { kind: r.source_kind, id: r.source_id, invoiceId: (r.value as { invoiceId: string }).invoiceId };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitWire(h, "signal.wait", 1);
      await waitWire(h, "timer.start", 1);
      const signalParams = wireParams(wireMessages(h, "signal.wait")[0] as Record<string, unknown>);
      const timerParams = wireParams(wireMessages(h, "timer.start")[0] as Record<string, unknown>);
      expect(typeof signalParams["group_id"]).toBe("string");
      expect(signalParams["group_id"]).toBe(timerParams["group_id"]);
      await h.send(host.deliverSignal({ signal_name: "invoice.paid", payload: { invoiceId: "inv-9" } }));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ kind: "signal", id: "invoice.paid", invoiceId: "inv-9" });
      const cancelledOnWire =
        wireMessages(h, "timer.cancel").length > 0 || wireMessages(h, "wait.cancel").length > 0;
      expect(cancelledOnWire).toBe(true);
      expect(host.pendingTimerIds()).toHaveLength(0);
    } finally {
      await h.stop();
    }
  });

  it("waitFor race: timeout beats a never-delivered signal", async () => {
    const Paid = defineSignal("paid", z.object({ id: z.string() }));
    const Agent = defineAgent({
      name: "com.example.wait-timeout",
      input: z.object({ text: z.string() }),
      output: z.object({ kind: z.string() }),
      async run(ctx) {
        const r = await ctx.waitFor([ctx.signal(Paid), ctx.timeout(5000)]);
        return { kind: r.source_kind };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitWire(h, "signal.wait", 1);
      await waitWire(h, "timer.start", 1);
      await h.send(host.advanceTime(5000));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ kind: "timeout" });
      expect(wireMessages(h, "wait.cancel").length).toBeGreaterThan(0);
    } finally {
      await h.stop();
    }
  });

  it("typed signal payload is validated on delivery", async () => {
    const Paid = defineSignal("paid", z.object({ id: z.string() }));
    const Agent = defineAgent({
      name: "com.example.wait-invalid",
      input: z.object({ text: z.string() }),
      output: z.object({ outcome: z.string(), code: z.string() }),
      async run(ctx) {
        try {
          await ctx.waitFor([ctx.signal(Paid), ctx.timeout(60000)]);
          return { outcome: "ok", code: "" };
        } catch (err) {
          const e = err as AgentStoreError;
          return { outcome: "invalid", code: e.code };
        }
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitWire(h, "signal.wait", 1);
      await h.send(host.deliverSignal({ signal_name: "paid", payload: { id: 42 } }));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ outcome: "invalid", code: "invalid_argument" });
    } finally {
      await h.stop();
    }
  });
});

describe("M3 approvals", () => {
  const approvalOpts = {
    key: "send:1",
    title: "Send email",
    description: "One email will be sent.",
    risk: "medium" as const,
    affectedResources: ["Inbox: 1 message"],
    preview: "hello body",
    actions: [
      { id: "approve", label: "Approve", kind: "approve" as const },
      { id: "deny", label: "Deny", kind: "deny" as const },
      { id: "edit", label: "Edit", kind: "edit" as const, editSchema: z.object({ body: z.string() }) },
    ],
  };

  it("approval timeout with onTimeout throw rejects as ApprovalTimeoutError (agent catches)", async () => {
    const Agent = defineAgent({
      name: "com.example.approver-timeout",
      input: z.object({ text: z.string() }),
      output: z.object({ outcome: z.string(), subcode: z.string() }),
      async run(ctx) {
        try {
          await ctx.approval.request({ ...approvalOpts, timeoutMs: 60000, onTimeout: "throw" });
          return { outcome: "approved", subcode: "" };
        } catch (err) {
          const e = err as AgentStoreError;
          return { outcome: "timeout", subcode: e.subcode ?? "" };
        }
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      const wireMsg = await waitWire(h, "approval.request", 1);
      const params = wireParams(wireMsg);
      expect(params["preview"]).toBe("hello body");
      expect(typeof params["preview_sha256"]).toBe("string");
      const actions = params["actions"] as Array<Record<string, unknown>>;
      expect(actions.find((a) => a["kind"] === "edit")?.["edit_schema"]).toBeDefined();
      await waitWire(h, "timer.start", 1);
      await h.send(host.advanceTime(60000));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ outcome: "timeout", subcode: "approval_timeout" });
      expect(wireMessages(h, "wait.cancel").length).toBeGreaterThan(0);
    } finally {
      await h.stop();
    }
  });

  it("approval denial throws ApprovalDeniedError", async () => {
    const Agent = defineAgent({
      name: "com.example.approver-deny",
      input: z.object({ text: z.string() }),
      output: z.object({ denied: z.boolean(), subcode: z.string() }),
      async run(ctx) {
        try {
          await ctx.approval.request({ ...approvalOpts, key: "send:2", timeoutMs: 60000, onTimeout: "throw" });
          return { denied: false, subcode: "" };
        } catch (err) {
          return { denied: err instanceof ApprovalDeniedError, subcode: (err as AgentStoreError).subcode ?? "" };
        }
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitWire(h, "approval.request", 1);
      await h.send(host.resolveApproval(null, "denied", "not appropriate"));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ denied: true, subcode: "approval_denied" });
    } finally {
      await h.stop();
    }
  });

  it("approval approved resolves with decision data", async () => {
    const Agent = defineAgent({
      name: "com.example.approver-ok",
      input: z.object({ text: z.string() }),
      output: z.object({ decision: z.string() }),
      async run(ctx) {
        const res = await ctx.approval.request({ ...approvalOpts, key: "send:3", timeoutMs: 60000, onTimeout: "throw" });
        return { decision: res.decision };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitWire(h, "approval.request", 1);
      await h.send(host.resolveApproval(null, "approved"));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ decision: "approved" });
      // Timeout timer loser cancelled after approval wins.
      expect(wireMessages(h, "timer.cancel").length + wireMessages(h, "wait.cancel").length).toBeGreaterThan(0);
    } finally {
      await h.stop();
    }
  });
});

describe("M3 structured input", () => {
  it("input.request rejected round re-prompts with field errors annotated, then resolves validated answers", async () => {
    const Agent = defineAgent({
      name: "com.example.form",
      input: z.object({ text: z.string() }),
      output: z.object({ age: z.number() }),
      async run(ctx) {
        // Dual-purpose accessor (05 App.C): ctx.input.request.
        const answers = await ctx.input.request({
          key: "confirm-age",
          title: "Your age?",
          form: z.object({ age: z.number() }),
        });
        return answers;
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitWire(h, "input.request", 1);
      const firstParams = wireParams(wireMessages(h, "input.request")[0] as Record<string, unknown>);
      expect(firstParams["input_schema"]).toBeDefined();
      await waitForCond(
        () => h.bridge.fromHost.some((m) => isRecordLike(m["result"]) && typeof (m["result"] as Record<string, unknown>)["input_id"] === "string"),
        "input ack with input_id",
      );
      const ack = h.bridge.fromHost.find(
        (m) => isRecordLike(m["result"]) && (m["result"] as Record<string, unknown>)["input_id"] !== undefined,
      ) as Record<string, unknown>;
      const firstInputId = (ack["result"] as Record<string, unknown>)["input_id"] as string;

      // Labelled double: simulator has no input-reject entry point, inject the notification.
      await h.send([
        host.buildNotification("input.rejected", {
          input_id: firstInputId,
          field_errors: [{ path: "age", message: "must be 18 or older" }],
        }),
      ]);
      await waitWire(h, "input.request", 2);
      const secondParams = wireParams(wireMessages(h, "input.request")[1] as Record<string, unknown>);
      expect(JSON.stringify(secondParams["field_errors"] ?? secondParams["validation_errors"])).toContain("must be 18 or older");

      await waitForCond(
        () => wireMessages(h, "input.request").length >= 2 && h.bridge.fromHost.filter((m) => isRecordLike(m["result"]) && (m["result"] as Record<string, unknown>)["input_id"] !== undefined).length >= 2,
        "second input ack",
      );
      const acks = h.bridge.fromHost.filter(
        (m) => isRecordLike(m["result"]) && (m["result"] as Record<string, unknown>)["input_id"] !== undefined,
      );
      const secondInputId = (acks[1]?.["result"] as Record<string, unknown>)["input_id"] as string;
      await h.send(host.provideInput(secondInputId, { age: 33 }));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ age: 33 });
      expect(wireMessages(h, "input.request")).toHaveLength(2);
    } finally {
      await h.stop();
    }
  });
});

function isRecordLike(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

describe("M3 sagas", () => {
  it("compensations run LIFO, best-effort, and failure surfaces saga_incomplete on run.fail", async () => {
    const order: string[] = [];
    const Agent = defineAgent({
      name: "com.example.saga",
      input: z.object({ text: z.string() }),
      output: z.object({ ok: z.boolean() }),
      async run(ctx) {
        await ctx.saga(
          "charge",
          async () => {
            order.push("charge");
            return { amount: 10 };
          },
          {
            compensate: async () => {
              order.push("refund");
            },
          },
        );
        await ctx.saga(
          "reserve",
          async () => {
            order.push("reserve");
            return { slot: 1 };
          },
          {
            compensate: async () => {
              order.push("unreserve");
              throw new Error("unreserve failed");
            },
          },
        );
        throw new Error("later step failed");
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(order).toEqual(["charge", "reserve", "unreserve", "refund"]);
      const fail = failParams(h) as Record<string, unknown>;
      expect(fail["code"]).toBe("internal");
      const details = fail["details"] as Record<string, unknown>;
      expect(details["subcode"]).toBe("saga_incomplete");
      expect(JSON.stringify(details["failures"])).toContain("reserve");
      expect(wireMessages(h, "saga.register")).toHaveLength(2);
      expect(host.historyKinds()).toContain("saga.register.completed");
    } finally {
      await h.stop();
    }
  });

  it("saga.clear() deregisters pending compensations (no wire compensation run)", async () => {
    const order: string[] = [];
    const Agent = defineAgent({
      name: "com.example.saga-clear",
      input: z.object({ text: z.string() }),
      output: z.object({ ok: z.boolean() }),
      async run(ctx) {
        await ctx.saga.add("charge", async () => {
          order.push("refund");
        });
        ctx.saga.clear();
        throw new Error("boom");
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(order).toEqual([]);
    } finally {
      await h.stop();
    }
  });
});

describe("M3 structured concurrency", () => {
  it("all: reverse live completion still returns declared-order results", async () => {
    const Agent = defineAgent({
      name: "com.example.parallel-all",
      input: z.object({ text: z.string() }),
      output: z.object({ results: z.array(z.string()) }),
      async run(ctx) {
        const results = await ctx.all([
          async () => {
            await ctx.sleep(60000);
            return "first";
          },
          async () => {
            await ctx.sleep(30000);
            return "second";
          },
        ]);
        return { results };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitWire(h, "timer.start", 2);
      await h.send(host.advanceTime(30000)); // second branch completes first
      await h.send(host.advanceTime(30000));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ results: ["first", "second"] });
    } finally {
      await h.stop();
    }
  });

  it("race on replay returns the history-first completion", async () => {
    const AllAgent = defineAgent({
      name: "com.example.race-src",
      input: z.object({ text: z.string() }),
      output: z.object({ results: z.array(z.string()) }),
      async run(ctx) {
        const results = await ctx.all([
          async () => {
            await ctx.sleep(60000);
            return "first";
          },
          async () => {
            await ctx.sleep(30000);
            return "second";
          },
        ]);
        return { results };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(AllAgent, host, { input: { text: "x" } });
    try {
      await waitWire(h, "timer.start", 2);
      await h.send(host.advanceTime(30000));
      await h.send(host.advanceTime(30000));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ results: ["first", "second"] });
    } finally {
      await h.stop();
    }

    const RaceAgent = defineAgent({
      name: "com.example.race-src",
      input: z.object({ text: z.string() }),
      output: z.object({ winner: z.string() }),
      async run(ctx) {
        const winner = await ctx.race([
          async () => {
            await ctx.sleep(60000);
            return "first";
          },
          async () => {
            await ctx.sleep(30000);
            return "second";
          },
        ]);
        return { winner };
      },
    });
    host.resetSession();
    const h2 = await startHarness(RaceAgent, host, { kick: "resume" });
    try {
      await waitTerminal(h2);
      expect(terminalOutput(h2)).toEqual({ winner: "second" });
      expect(wireMessages(h2, "timer.start")).toHaveLength(0);
    } finally {
      await h2.stop();
    }
  });

  it("parallel concurrency limit caps in-flight branches", async () => {
    const Agent = defineAgent({
      name: "com.example.parallel-limit",
      input: z.object({ text: z.string() }),
      output: z.object({ results: z.array(z.string()) }),
      async run(ctx) {
        const results = await ctx.parallel(
          [
            async () => {
              await ctx.sleep(60000);
              return "a";
            },
            async () => {
              await ctx.sleep(60000);
              return "b";
            },
            async () => {
              await ctx.sleep(60000);
              return "c";
            },
          ],
          { concurrency: 2 },
        );
        return { results };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitWire(h, "timer.start", 2);
      // Give the scheduler a beat: a third timer must not start yet.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(wireMessages(h, "timer.start")).toHaveLength(2);
      await h.send(host.advanceTime(60000));
      await waitWire(h, "timer.start", 3);
      await h.send(host.advanceTime(60000));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ results: ["a", "b", "c"] });
    } finally {
      await h.stop();
    }
  });

  it("scope timeout cancels children (AbortSignal observed) and throws ScopeTimeoutError", async () => {
    let sawAbort = false;
    const Agent = defineAgent({
      name: "com.example.scope-timeout",
      input: z.object({ text: z.string() }),
      output: z.object({ outcome: z.string(), sawAbort: z.boolean() }),
      async run(ctx) {
        try {
          await ctx.scope({ name: "work", timeoutMs: 50 }, async () => {
            await ctx.all([
              async () =>
                new Promise<never>((_resolve, reject) => {
                  ctx.abortSignal.addEventListener(
                    "abort",
                    () => {
                      sawAbort = true;
                      reject(new CancelledError("branch aborted"));
                    },
                    { once: true },
                  );
                }),
            ]);
          });
          return { outcome: "no-timeout", sawAbort };
        } catch (err) {
          return { outcome: err instanceof ScopeTimeoutError ? "scope_timeout" : String(err), sawAbort };
        }
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ outcome: "scope_timeout", sawAbort: true });
    } finally {
      await h.stop();
    }
  });

  it("shield survives a cancel notification until the shielded region completes", async () => {
    const Agent = defineAgent({
      name: "com.example.shielded",
      input: z.object({ text: z.string() }),
      output: z.object({ cleaned: z.string() }),
      async run(ctx) {
        const cleaned = await ctx.shield(async () => {
          await ctx.sleep(60000);
          return "cleaned";
        });
        return { cleaned };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitWire(h, "timer.start", 1);
      await h.send([host.cancelRun({ grace_deadline: new Date(Date.now() + 120000).toISOString() })]);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(h.bridge.toHost.some((m) => m["method"] === "run.complete" || m["method"] === "run.fail")).toBe(false);
      await h.send(host.advanceTime(60000));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ cleaned: "cleaned" });
    } finally {
      await h.stop();
    }
  });
});

describe("M3 continueAsNew / patched", () => {
  it("continueAsNew sends run.continue_as_new with state+carry and the host mints a successor run_id", async () => {
    const Agent = defineAgent({
      name: "com.example.roller",
      input: z.object({ text: z.string(), count: z.number() }),
      output: z.object({ text: z.string(), count: z.number() }),
      async run(ctx) {
        await ctx.continueAsNew({ text: "next", count: 2 }, { carryMemory: true, carryBudget: false });
        return { text: ctx.input.text, count: ctx.input.count };
      },
    });
    const host = new ScriptedHost({});
    const beforeRunId = host.currentRunId;
    const h = await startHarness(Agent, host, { input: { text: "roll", count: 1 } });
    try {
      const msg = await waitWire(h, "run.continue_as_new", 1);
      const params = wireParams(msg);
      expect(params["state"]).toEqual({ text: "next", count: 2 });
      expect(params["carry"]).toEqual({ memory: true, budget: false });
      await waitForCond(() => host.currentRunId !== beforeRunId, "successor run_id minted");
      expect(host.currentRunId).not.toBe(beforeRunId);
      expect(host.runState).toBe("continued_as_new");
      // Simulator archives the closed segment's history on continueAsNew.
      expect(host.archivedHistory.map((e) => e.kind)).toContain("run.continued_as_new");
    } finally {
      await h.stop();
    }
  });

  it("continueAsNew inside a step is rejected with a typed boundary error", async () => {
    const Agent = defineAgent({
      name: "com.example.roller-guard",
      input: z.object({ text: z.string() }),
      output: z.object({ subcode: z.string() }),
      async run(ctx) {
        const subcode = await ctx.step("inner", async () => {
          try {
            await ctx.continueAsNew({ text: "x" });
            return "no-throw";
          } catch (err) {
            return (err as AgentStoreError).subcode ?? (err as Error).name;
          }
        });
        return { subcode };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ subcode: "continue_as_new_not_at_boundary" });
    } finally {
      await h.stop();
    }
  });

  it("patched: deployed=true records patch.marker, undeployed=false, replay returns recorded outcomes without wires", async () => {
    const Agent = defineAgent({
      name: "com.example.patched",
      input: z.object({ text: z.string() }),
      output: z.object({ patchedV2: z.boolean(), legacy: z.boolean() }),
      async run(ctx) {
        const patchedV2 = ctx.patched("v2-summarize");
        const legacy = ctx.patched("v1-legacy");
        return { patchedV2, legacy };
      },
    });
    const host = new ScriptedHost({});
    host.patchedMarkers.push("v2-summarize"); // deployed set snapshot at handshake
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ patchedV2: true, legacy: false });
      const markers = wireMessages(h, "patch.marker").map((m) => wireParams(m)["patch_id"]);
      expect(markers).toEqual(["v2-summarize"]);
    } finally {
      await h.stop();
    }

    host.resetSession();
    const h2 = await startHarness(Agent, host, { kick: "resume" });
    try {
      await waitTerminal(h2);
      expect(terminalOutput(h2)).toEqual({ patchedV2: true, legacy: false });
      expect(wireMessages(h2, "patch.marker")).toHaveLength(0);
    } finally {
      await h2.stop();
    }
  });
});

describe("M3 checkpoint mode", () => {
  it("checkpoint save/resume: checkpointState restored, step memoization disabled (steps re-execute)", async () => {
    let executions = 0;
    const Agent = defineAgent({
      name: "com.example.checkpointer",
      mode: "checkpoint",
      input: z.object({ count: z.number() }),
      output: z.object({
        count: z.number(),
        resumedFrom: z.number(),
        executions: z.number(),
        state: z.object({ count: z.number() }).nullable(),
      }),
      async run(ctx) {
        const resumed = ctx.checkpointState as { count?: number } | undefined;
        const start = resumed?.count ?? ctx.input.count;
        const next = await ctx.step("work", async () => {
          executions += 1;
          return start + 1;
        });
        await ctx.checkpoint({ count: next });
        return {
          count: next,
          resumedFrom: resumed?.count ?? -1,
          executions,
          state: ctx.checkpointState as { count: number } | null,
        };
      },
    });
    const host = new ScriptedHost({ executionMode: "checkpoint" });
    const h = await startHarness(Agent, host, {
      input: { count: 10 },
      capabilities: ["checkpoint"],
    });
    try {
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ count: 11, resumedFrom: -1, executions: 1, state: { count: 11 } });
      const saves = wireMessages(h, "checkpoint.save").map((m) => wireParams(m)["payload"]);
      expect(saves).toEqual([{ count: 11 }]);
    } finally {
      await h.stop();
    }

    host.resetSession();
    const h2 = await startHarness(Agent, host, {
      kick: "resume",
      resumeInput: { count: 999 },
      capabilities: ["checkpoint"],
    });
    try {
      await waitTerminal(h2);
      // Resumes from checkpoint payload (11), not the resume input (999);
      // the step re-executes in checkpoint mode (executions reaches 2).
      expect(terminalOutput(h2)).toEqual({ count: 12, resumedFrom: 11, executions: 2, state: { count: 12 } });
    } finally {
      await h2.stop();
    }
  });

  it("ctx.checkpoint in durable mode is permission_denied", async () => {
    const Agent = defineAgent({
      name: "com.example.checkpoint-guard",
      input: z.object({ text: z.string() }),
      output: z.object({ subcode: z.string() }),
      async run(ctx) {
        try {
          await ctx.checkpoint({ x: 1 });
          return { subcode: "no-throw" };
        } catch (err) {
          return { subcode: (err as AgentStoreError).subcode ?? "" };
        }
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ subcode: "wrong_execution_mode" });
    } finally {
      await h.stop();
    }
  });
});

describe("M3 budgets", () => {
  it("budget reserve/query/release on the wire plus budget.warning callback", async () => {
    let warned = false;
    const Agent = defineAgent({
      name: "com.example.budgeted",
      input: z.object({ text: z.string() }),
      output: z.object({
        remainingAfterReserve: z.number(),
        remainingAfterRelease: z.number(),
        warned: z.boolean(),
      }),
      async run(ctx) {
        ctx.budget.onWarning(() => {
          warned = true;
        });
        const reservation = await ctx.budget.reserve(500, "tool");
        await ctx.sleep(1000); // parking window for the test to deliver budget.warning
        const remainingAfterReserve = await ctx.budget.remaining;
        await reservation.release();
        const snapshot = await ctx.budget.query();
        return { remainingAfterReserve, remainingAfterRelease: snapshot.remainingMinor, warned };
      },
    });
    const host = new ScriptedHost({ budget: { totalMinor: 100000, currency: "USD" } });
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitWire(h, "budget.reserve", 1);
      await waitWire(h, "timer.start", 1);
      await h.send([
        host.buildNotification("budget.warning", { budget_snapshot: host.budgetSnapshot(), threshold: 0.75 }),
      ]);
      await waitForCond(() => warned, "budget.warning callback fired");
      await h.send(host.advanceTime(1000));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({
        remainingAfterReserve: 99500,
        remainingAfterRelease: 100000,
        warned: true,
      });
      expect(wireMessages(h, "budget.release")).toHaveLength(1);
    } finally {
      await h.stop();
    }
  });

  it("scope budget splits on the wire and scope-local reserves are capped", async () => {
    const Agent = defineAgent({
      name: "com.example.scope-budget",
      input: z.object({ text: z.string() }),
      output: z.object({ outcome: z.string() }),
      async run(ctx) {
        return ctx.scope({ name: "spend", budgetMinor: 1000 }, async () => {
          await ctx.budget.reserve(400, "a");
          try {
            await ctx.budget.reserve(700, "b");
            return { outcome: "no-throw" };
          } catch (err) {
            return { outcome: (err as AgentStoreError).code };
          }
        });
      },
    });
    const host = new ScriptedHost({ budget: { totalMinor: 100000, currency: "USD" } });
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ outcome: "budget_exceeded" });
      const splits = wireMessages(h, "budget.split");
      expect(splits).toHaveLength(1);
      expect(wireParams(splits[0] as Record<string, unknown>)["amount_minor"]).toBe(1000);
    } finally {
      await h.stop();
    }
  });
});
