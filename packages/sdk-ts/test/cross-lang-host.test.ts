/**
 * Checkpoint 2 cross-language gate (coordinator integration test):
 * a real TS SDK agent AND the Python example agent (subprocess over
 * stdio) each execute hello-world + tool-call against the REAL
 * Runtime v2 ExecutionCoordinator (services/runtime-host) — not the
 * M1 simulator. Tool gateway/kernel are labelled test doubles injected
 * through the coordinator's ports (production defaults deny/unavailable
 * and are covered in runtime-host's own suite).
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { defineAgent, defineToolRef, serve } from "../src/index.js";
import {
  DeterministicEchoModelGateway,
  ExecutionCoordinator,
  InMemoryHistoryStore,
  ManualClock,
  StdioTransport,
  attachCoordinator,
  type CoordinatorConfig,
  type ToolCallRequest,
  type ToolCallResult,
  type ToolGateway,
} from "../../../services/runtime-host/src/index.js";
import { AllowAllKernelForTest } from "../../../services/runtime-host/test/fakes.js";

class SummarizeGatewayForTest implements ToolGateway {
  readonly calls: Array<{ toolId: string; args: unknown }> = [];
  async call(req: ToolCallRequest): Promise<ToolCallResult> {
    this.calls.push({ toolId: req.toolId, args: req.args });
    const text =
      req.args !== null && typeof req.args === "object" && "text" in (req.args as Record<string, unknown>)
        ? String((req.args as Record<string, unknown>)["text"])
        : "";
    return {
      result: { summary: `summary:${text}` },
      costMinor: 0,
      provider: "cross-lang-test-gateway",
    };
  }
}

function binding(overrides: Partial<CoordinatorConfig> = {}): CoordinatorConfig {
  return {
    tenantKind: "workspace",
    tenantId: "ws-xlang",
    runId: "run-xlang-1",
    agentId: "com.example.summarizer",
    agentVersion: "1.0.0",
    source: "developer_test",
    manifestCapabilities: ["durable_replay", "checkpoint", "streaming_model", "memory", "artifacts", "ui", "children", "taint_labels"],
    grantedScopes: ["tools:text.summarize"],
    budget: { currency: "USD", totalMinor: 1000 },
    startInput: { text: "hello cross-lang" },
    ...overrides,
  };
}

async function historyKinds(store: InMemoryHistoryStore, runId: string): Promise<string[]> {
  const res = await store.read({ tenantKind: "workspace", tenantId: "ws-xlang", runId }, 0, 200);
  const events = ((res as unknown as { events?: Array<Record<string, unknown>> }).events ?? []) as Array<
    Record<string, unknown>
  >;
  return events.map((e) => String(e["kind"] ?? e["type"] ?? "?"));
}

describe("Checkpoint 2: SDK agents vs real Runtime v2 coordinator", () => {
  it("TS agent: hello-world + tool call completes over byte streams", async () => {
    const store = new InMemoryHistoryStore();
    const gateway = new SummarizeGatewayForTest();
    const host = new ExecutionCoordinator(binding(), {
      history: store,
      toolGateway: gateway,
      kernelPolicy: new AllowAllKernelForTest(),
      modelGateway: new DeterministicEchoModelGateway(),
      clock: new ManualClock(),
    });
    const agentToHost = new PassThrough();
    const hostToAgent = new PassThrough();
    const hostTransport = new StdioTransport(agentToHost, hostToAgent);
    const detach = attachCoordinator(hostTransport, host);

    const Summarize = defineToolRef({
      name: "text.summarize",
      input: z.object({ text: z.string() }),
      output: z.object({ summary: z.string() }),
      idempotency: "idempotent",
    });
    const agent = defineAgent({
      name: "summarizer",
      id: "com.example.summarizer",
      version: "1.0.0",
      input: z.object({ text: z.string() }),
      output: z.object({ summary: z.string() }),
      tools: [Summarize],
      async run(ctx) {
        const out = await ctx.step("summarize", () =>
          ctx.tools.call(Summarize, { text: ctx.input.text }),
        );
        return { summary: out.summary };
      },
    });

    const servePromise = serve(agent, {
      readable: hostToAgent,
      writable: {
        write: (b: Uint8Array) => {
          agentToHost.write(b);
        },
      },
    });
    servePromise.catch(() => undefined);

    try {
      await vi.waitFor(
        async () => {
          const kinds = await historyKinds(store, "run-xlang-1");
          expect(kinds).toContain("run.completed");
        },
        { timeout: 15000, interval: 50 },
      );
      expect(gateway.calls).toHaveLength(1);
      expect(gateway.calls[0]?.toolId).toBe("text.summarize");
      const kinds = await historyKinds(store, "run-xlang-1");
      expect(kinds).toContain("tool.call.completed");
    } finally {
      detach();
      hostTransport.close();
      agentToHost.end();
      hostToAgent.end();
    }
  }, 30000);

  it("Python agent (subprocess over stdio): hello-world + tool call completes", async () => {
    const store = new InMemoryHistoryStore();
    const gateway = new SummarizeGatewayForTest();
    const host = new ExecutionCoordinator(binding({ runId: "run-xlang-py" }), {
      history: store,
      toolGateway: gateway,
      kernelPolicy: new AllowAllKernelForTest(),
      modelGateway: new DeterministicEchoModelGateway(),
      clock: new ManualClock(),
    });

    const child = spawn("python", ["packages/sdk-py/examples/hello_agent.py"], {
      cwd: process.cwd().replace(/packages[\\/]sdk-ts$/, "") || process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    if (!child.stdin || !child.stdout) throw new Error("child stdio missing");

    const hostTransport = new StdioTransport(child.stdout, child.stdin);
    const detach = attachCoordinator(hostTransport, host);

    try {
      await vi.waitFor(
        async () => {
          const kinds = await historyKinds(store, "run-xlang-py");
          expect(kinds).toContain("run.completed");
        },
        { timeout: 30000, interval: 100 },
      );
      expect(gateway.calls).toHaveLength(1);
      expect(gateway.calls[0]?.toolId).toBe("text.summarize");
      const args = gateway.calls[0]?.args as Record<string, unknown>;
      expect(args["text"]).toBe("hello cross-lang");
    } catch (err) {
      throw new Error(`python cross-lang E2E failed (stderr tail: ${stderr.slice(-800)}): ${String(err)}`);
    } finally {
      detach();
      hostTransport.close();
      child.stdin.end();
      child.kill();
    }
  }, 60000);

  it("TS agent durable: sleep + signal wait vs real coordinator (tick + deliverSignal)", async () => {
    const { defineSignal } = await import("../src/index.js");
    const store = new InMemoryHistoryStore();
    const clock = new ManualClock();
    const host = new ExecutionCoordinator(binding({ runId: "run-xlang-durable" }), {
      history: store,
      toolGateway: new SummarizeGatewayForTest(),
      kernelPolicy: new AllowAllKernelForTest(),
      modelGateway: new DeterministicEchoModelGateway(),
      clock,
    });
    const agentToHost = new PassThrough();
    const hostToAgent = new PassThrough();
    const hostTransport = new StdioTransport(agentToHost, hostToAgent);
    const detach = attachCoordinator(hostTransport, host);

    const GoSignal = defineSignal("go", z.object({ n: z.number() }));
    const agent = defineAgent({
      name: "durable-sleeper",
      id: "com.example.summarizer",
      version: "1.0.0",
      input: z.object({ text: z.string() }),
      output: z.object({ slept: z.boolean(), signalN: z.number() }),
      async run(ctx) {
        await ctx.sleep(50);
        const w = await ctx.waitFor(ctx.signal(GoSignal));
        const value = w.value as { n: number };
        return { slept: true, signalN: value.n };
      },
    });

    const servePromise = serve(agent, {
      readable: hostToAgent,
      writable: {
        write: (b: Uint8Array) => {
          agentToHost.write(b);
        },
      },
    });
    servePromise.catch(() => undefined);

    try {
      // Wait until the timer is registered, then fire it via the
      // coordinator tick (durable timer path, ManualClock-driven).
      await vi.waitFor(
        async () => {
          const kinds = await historyKinds(store, "run-xlang-durable");
          expect(kinds.some((k) => k.includes("timer"))).toBe(true);
        },
        { timeout: 15000, interval: 50 },
      );
      clock.advance(1000);
      for (const m of await host.tick()) hostTransport.send(m);
      for (const m of await host.deliverSignal({ signal_name: "go", payload: { n: 7 } })) {
        hostTransport.send(m);
      }
      await vi.waitFor(
        async () => {
          const kinds = await historyKinds(store, "run-xlang-durable");
          expect(kinds).toContain("run.completed");
        },
        { timeout: 15000, interval: 50 },
      );
      const kindsFinal = await historyKinds(store, "run-xlang-durable");
      expect(kindsFinal).toContain("timer.fired.completed");
      expect(kindsFinal).toContain("signal.delivered.completed");
      expect(kindsFinal).toContain("run.completed");
    } finally {
      detach();
      hostTransport.close();
      agentToHost.end();
      hostToAgent.end();
    }
  }, 30000);

  // Go proof client (Checkpoint 2 trio completion). Requires the Go
  // toolchain; skipped honestly when absent (CI setup-go covers it there).
  const GO_EXE =
    process.env.GO_EXE ??
    (spawnSync("go", ["version"], { stdio: "ignore" }).status === 0
      ? "go"
      : "C:\\Users\\DELL\\AppData\\Local\\Temp\\opencode\\go-sdk\\go\\bin\\go.exe");
  const goAvailable =
    GO_EXE === "go" || existsSync(GO_EXE);
  const itGo = goAvailable ? it : it.skip;
  let goHelloBin = "";

  beforeAll(() => {
    if (!goAvailable) return;
    const repoRoot = path.resolve(process.cwd(), "..", "..");
    goHelloBin = path.join(tmpdir(), "agentstore-go-hello.exe");
    execFileSync(GO_EXE, ["build", "-o", goHelloBin, "./cmd/hello"], {
      cwd: path.join(repoRoot, "packages", "sdk-go"),
      stdio: "pipe",
    });
  }, 180000);

  itGo(
    "Go agent (subprocess over stdio): hello-world + tool call completes",
    async () => {
      const store = new InMemoryHistoryStore();
      const gateway = new SummarizeGatewayForTest();
      const host = new ExecutionCoordinator(binding({ runId: "run-xlang-go" }), {
        history: store,
        toolGateway: gateway,
        kernelPolicy: new AllowAllKernelForTest(),
        modelGateway: new DeterministicEchoModelGateway(),
        clock: new ManualClock(),
      });

      const child = spawn(goHelloBin, [], { stdio: ["pipe", "pipe", "pipe"] });
      let stderr = "";
      child.stderr?.on("data", (c: Buffer) => {
        stderr += c.toString("utf8");
      });
      if (!child.stdin || !child.stdout) throw new Error("child stdio missing");

      const hostTransport = new StdioTransport(child.stdout, child.stdin);
      const detach = attachCoordinator(hostTransport, host);

      try {
        await vi.waitFor(
          async () => {
            const kinds = await historyKinds(store, "run-xlang-go");
            expect(kinds).toContain("run.completed");
          },
          { timeout: 30000, interval: 100 },
        );
        expect(gateway.calls).toHaveLength(1);
        expect(gateway.calls[0]?.toolId).toBe("text.summarize");
      } catch (err) {
        throw new Error(`go cross-lang E2E failed (stderr tail: ${stderr.slice(-800)}): ${String(err)}`);
      } finally {
        detach();
        hostTransport.close();
        child.stdin.end();
        child.kill();
      }
    },
    60000,
  );
});
