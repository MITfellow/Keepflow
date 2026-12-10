/**
 * Labelled test double harness: bridges the SDK agent (in-process `serve`)
 * to the arp-spec `ScriptedHost` simulator over the in-memory framed
 * transport, following the harness pattern in
 * `packages/sdk-ts/test/m3-durable.test.ts` / `agent-host.test.ts`.
 *
 * ScriptedHost is a test simulator, not production Runtime v2: model/tool
 * effects are scripted via HostConfig, and approval/input/timer/child
 * resolution is driven by explicit test calls (advanceTime,
 * resolveApproval, provideInput, completeChild). No fakes live in src/.
 */
import { ScriptedHost } from "../../../packages/arp-spec/src/simulator/index.js";
import type { ArpMessage } from "../../../packages/arp-spec/src/simulator/types.js";
import {
  LengthPrefixedTransport,
  createInMemoryPair,
  serve,
  type AgentDefinition,
  type ByteTransport,
} from "@agentstore/agent";
import type { HostConfig } from "../../../packages/arp-spec/src/simulator/host.js";

export { ScriptedHost };
export type { HostConfig };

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

export interface Harness<I, O> {
  host: ScriptedHost;
  bridge: Bridge;
  servePromise: Promise<void>;
  agentDef: AgentDefinition<I, O>;
  send(messages: ArpMessage[]): Promise<void>;
  stop(): Promise<void>;
}

export async function startHarness<I, O>(
  agentDef: AgentDefinition<I, O>,
  host: ScriptedHost,
  opts: { kick?: "start" | "resume"; input?: unknown; capabilities?: string[] } = {},
): Promise<Harness<I, O>> {
  const [agentByte, hostByte] = createInMemoryPair();
  const bridge = startBridge(host, hostByte, { kick: opts.kick ?? "start", input: opts.input });
  const servePromise = serve(agentDef, agentByte, {
    capabilities: opts.capabilities ?? ["durable_replay", "ui", "children", "a2a", "triggers"],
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
      await Promise.race([servePromise.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 3000))]);
    },
  };
}

export async function waitForCond(cond: () => boolean, label: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function wireMessages(h: { bridge: Bridge }, method: string): Array<Record<string, unknown>> {
  return h.bridge.toHost.filter((m) => m["method"] === method);
}

export function wireParams(msg: Record<string, unknown>): Record<string, unknown> {
  return (msg["params"] as Record<string, unknown> | undefined) ?? {};
}

export async function waitWire(
  h: { bridge: Bridge },
  method: string,
  count = 1,
): Promise<Record<string, unknown>> {
  await waitForCond(() => wireMessages(h, method).length >= count, `${count}x ${method}`);
  return wireMessages(h, method)[count - 1] as Record<string, unknown>;
}

export async function waitTerminal(h: { bridge: Bridge }): Promise<Record<string, unknown>> {
  await waitForCond(
    () => h.bridge.toHost.some((m) => m["method"] === "run.complete" || m["method"] === "run.fail"),
    "terminal run.complete/run.fail",
  );
  const term = h.bridge.toHost.find(
    (m) => m["method"] === "run.complete" || m["method"] === "run.fail",
  ) as Record<string, unknown>;
  return term;
}

export function terminalOutput(h: { bridge: Bridge }): Record<string, unknown> | undefined {
  const term = h.bridge.toHost.find((m) => m["method"] === "run.complete");
  return term !== undefined ? (wireParams(term)["output"] as Record<string, unknown> | undefined) : undefined;
}

export function failParams(h: { bridge: Bridge }): Record<string, unknown> | undefined {
  const term = h.bridge.toHost.find((m) => m["method"] === "run.fail");
  return term !== undefined ? wireParams(term) : undefined;
}

export function failSubcode(h: { bridge: Bridge }): string | undefined {
  const fail = failParams(h);
  const details = fail?.["details"] as Record<string, unknown> | undefined;
  return typeof details?.["subcode"] === "string" ? details["subcode"] : undefined;
}

/** Run a non-interactive graph to terminal and capture outputs + recorded step paths. */
export async function runOnce<I, O>(
  agentDef: AgentDefinition<I, O>,
  host: ScriptedHost,
  input: unknown,
): Promise<{
  output: Record<string, unknown> | undefined;
  fail: Record<string, unknown> | undefined;
  subcode: string | undefined;
  stepPaths: string[];
}> {
  const h = await startHarness(agentDef, host, { input });
  try {
    await waitTerminal(h);
    return {
      output: terminalOutput(h),
      fail: failParams(h),
      subcode: failSubcode(h),
      stepPaths: h.host.history.map((e) => e.step_path),
    };
  } finally {
    await h.stop();
  }
}
