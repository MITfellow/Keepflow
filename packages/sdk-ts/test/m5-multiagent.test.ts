/**
 * M5 multi-agent surface: children (`spawnChild`/`callAgent`/`ChildHandle`),
 * triggers, taint-label propagation audit, raw-bytes artifact digests, and
 * per-branch parallel budget splits.
 *
 * Two labelled harnesses:
 * - ScriptedHost integration (arp-spec simulator, message-level bridge, same
 *   pattern as m3/m4 tests) for spawn/await replay, a2a capability denial,
 *   trigger delivery, tool-chain taint, and parallel budget replay.
 * - Direct-context labelled fake transport (in-test only, never in src/) for
 *   pre-wire validation and digest vectors the simulator does not implement
 *   (coordinator raw-bytes host digest rule for $bytes_base64 forms).
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { canonicalBytes, sha256Hex } from "../../arp-spec/src/index.js";
import { ScriptedHost } from "../../arp-spec/src/simulator/index.js";
import type { ArpMessage } from "../../arp-spec/src/simulator/types.js";
import {
  AgentContextImpl,
  AgentStoreError,
  InvalidArgumentError,
  PermissionDeniedError,
  SecretExposureError,
  brandValue,
  defineAgent,
  defineToolRef,
  serve,
  valueLabels,
  LengthPrefixedTransport,
  createInMemoryPair,
  type AgentDefinition,
  type AgentRef,
  type ArpMessageOut,
  type ByteTransport,
} from "../src/index.js";

const CHILD_PIN: AgentRef = {
  agent_id: "com.example.researcher",
  agent_version: "1.2.3",
  content_digest: "a".repeat(64),
};
const OTHER_PIN: AgentRef = {
  agent_id: "com.example.researcher",
  agent_version: "1.2.3",
  content_digest: "b".repeat(64),
};
const HELLO_RAW_SHA256 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

// ------------------------------------------------------------ integration harness (m3 pattern)

interface Bridge {
  transport: LengthPrefixedTransport;
  pump: Promise<void>;
  toHost: Array<Record<string, unknown>>;
  fromHost: Array<Record<string, unknown>>;
  stop(): Promise<void>;
}

function startBridge(host: ScriptedHost, byte: ByteTransport, opts: { kick: "start" | "resume" | "none"; input?: unknown }): Bridge {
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
  const bridge = startBridge(host, hostByte, { kick: opts.kick ?? "start", input: opts.input });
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
      await Promise.race([servePromise.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 3000))]);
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

function wireMetaLabels(msg: Record<string, unknown>): string[] {
  const meta = msg["meta"] as Record<string, unknown> | undefined;
  return Array.isArray(meta?.["labels"]) ? (meta["labels"] as string[]) : [];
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
  return h.bridge.toHost.find((m) => m["method"] === "run.complete" || m["method"] === "run.fail") as Record<string, unknown>;
}

function terminalOutput(h: { bridge: Bridge }): Record<string, unknown> | undefined {
  const term = h.bridge.toHost.find((m) => m["method"] === "run.complete");
  return term !== undefined ? (wireParams(term)["output"] as Record<string, unknown> | undefined) : undefined;
}

// ------------------------------------------------------------ direct fake transport (labelled)

interface CapturedCall {
  method: string;
  params: Record<string, unknown>;
  opts: Record<string, unknown> | undefined;
}

type FakeRequest = (method: string, params: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;

function makeDirect(
  request: FakeRequest,
  opts: { children?: readonly AgentRef[]; runContextExtra?: Record<string, unknown> } = {},
): { ctx: AgentContextImpl<Record<string, unknown>>; calls: CapturedCall[]; chunks: Array<Record<string, unknown>> } {
  const calls: CapturedCall[] = [];
  const chunks: Array<Record<string, unknown>> = [];
  const fakeSession = {
    runId: "run-direct",
    attempt: 1,
    request: (method: string, params: Record<string, unknown>, ropts?: Record<string, unknown>) => {
      calls.push({ method, params, opts: ropts });
      return request(method, params, ropts);
    },
    notify: async () => undefined,
    registerProducer: () => undefined,
    sendStreamChunk: async (_streamId: string, data: unknown) => {
      chunks.push(data as Record<string, unknown>);
    },
    endProducerStream: async () => undefined,
  };
  const ctx = new AgentContextImpl<Record<string, unknown>>({
    session: fakeSession as unknown as never,
    runContext: {
      run_id: "run-direct",
      agent_id: "com.example.direct",
      agent_version: "1.0.0",
      source: "developer_test",
      attempt: 1,
      chain_id: "run-direct",
      segment_seq: 0,
      execution_mode: "durable",
      granted_scopes: [],
      patched_set: [],
      budget_snapshot: { currency: "USD", total_minor: 100000, reserved_minor: 0, spent_minor: 0, reservations: [] },
      ...(opts.runContextExtra ?? {}),
    },
    input: {},
    tiers: ["fast"],
    tools: [],
    ...(opts.children !== undefined ? { children: opts.children } : {}),
    grantedCapabilities: [],
    limits: {},
    abortController: new AbortController(),
    historyEvents: [],
    anchorSeedMs: Date.parse("2026-12-09T12:00:00.000Z"),
  });
  return { ctx, calls, chunks };
}

function unexpected(method: string): Promise<never> {
  return Promise.reject(new Error(`unexpected fake method ${method}`));
}

const ToolA = defineToolRef({
  name: "a.fetch",
  idempotency: "idempotent",
  input: z.object({ q: z.number() }),
  output: z.object({ rows: z.array(z.number()) }),
});
const ToolB = defineToolRef({
  name: "b.use",
  idempotency: "idempotent",
  input: z.object({ data: z.unknown() }),
  output: z.object({ ok: z.boolean() }),
});

// ------------------------------------------------------------ children: direct validation

describe("M5 children validation (direct fake transport)", () => {
  it("undeclared / unpinned refs throw pre-wire; run_context children also declare", async () => {
    const { ctx, calls } = makeDirect(async (m) => unexpected(m), { children: [CHILD_PIN] });
    await expect(ctx.spawnChild(OTHER_PIN, { q: 1 })).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(ctx.spawnChild(OTHER_PIN, { q: 1 })).rejects.toMatchObject({ subcode: "child_not_declared" });
    await expect(
      ctx.spawnChild({ agent_id: CHILD_PIN.agent_id, agent_version: CHILD_PIN.agent_version } as never, { q: 1 }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(
      ctx.spawnChild({ agent_id: CHILD_PIN.agent_id, agent_version: CHILD_PIN.agent_version } as never, { q: 1 }),
    ).rejects.toMatchObject({ subcode: "unpinned_agent_ref" });
    await expect(
      ctx.spawnChild({ agent_id: CHILD_PIN.agent_id, agent_version: "1.2.3", content_digest: "XYZ" }, { q: 1 }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    expect(calls).toHaveLength(0);

    // Host-supplied run_context.children declares pins when defineAgent did not.
    const rc = makeDirect(async (m) => unexpected(m), { runContextExtra: { children: [CHILD_PIN] } });
    await expect(rc.ctx.spawnChild(OTHER_PIN, { q: 1 })).rejects.toMatchObject({ subcode: "child_not_declared" });
    expect(rc.calls).toHaveLength(0);
  });

  it("spawnChild happy path: exact pin + attenuation wire, await typed output, cancel wire", async () => {
    const { ctx, calls } = makeDirect(
      async (method) => {
        if (method === "run.spawn_child") return { child_run_id: "child-1" };
        if (method === "run.await") return { child_run_id: "child-1", status: "pending", wait_id: "wait-1" };
        if (method === "child.cancel") return { cancelled: true };
        return unexpected(method);
      },
      { children: [CHILD_PIN] },
    );
    const input = brandValue({ q: "hello" }, ["tainted"]);
    const handle = await ctx.spawnChild<{ answer: number }>(CHILD_PIN, input, {
      budget: { amountMinor: 300 },
      scopes: ["mail.read"],
      timeoutMs: 60000,
      outputSchema: z.object({ answer: z.number() }),
    });
    expect(handle.runId).toBe("child-1");
    expect(handle.childRunId).toBe("child-1");
    expect(ctx.child(handle).childRunId).toBe("child-1");
    const spawnCall = calls.find((c) => c.method === "run.spawn_child") as CapturedCall;
    expect(spawnCall.params["agent_ref"]).toEqual(CHILD_PIN);
    expect(spawnCall.params["budget_cap_minor"]).toBe(300);
    expect(spawnCall.params["scopes"]).toEqual(["mail.read"]);
    expect(spawnCall.params["timeout_ms"]).toBe(60000);
    expect(spawnCall.params["labels"]).toEqual(["tainted"]);
    expect((spawnCall.opts?.["labels"] as string[])).toContain("tainted");

    const pending = handle.await();
    await waitForCond(() => calls.some((c) => c.method === "run.await"), "run.await wire");
    ctx.handleNotification({
      method: "child.completed",
      params: { child_run_id: "child-1", outcome: "completed", output: { answer: 42 } },
      meta: { seq: 99 },
    } as unknown as ArpMessageOut);
    await expect(pending).resolves.toEqual({ answer: 42 });

    const cancelled = await handle.cancel("no longer needed");
    expect(cancelled).toBe(true);
    const cancelCall = calls.find((c) => c.method === "child.cancel") as CapturedCall;
    expect(cancelCall.params).toEqual({ child_run_id: "child-1", reason: "no longer needed" });
  });

  it("secret-branded spawn inputs and signal payloads throw SecretExposureError pre-wire", async () => {
    const { ctx, calls } = makeDirect(async (m) => unexpected(m), { children: [CHILD_PIN] });
    const secretData = brandValue({ q: "x" }, ["secret"]);
    await expect(ctx.spawnChild(CHILD_PIN, secretData)).rejects.toBeInstanceOf(SecretExposureError);
    await expect(ctx.signal.send("evt", secretData)).rejects.toBeInstanceOf(SecretExposureError);
    expect(calls).toHaveLength(0);
  });

  it("callAgent range form resolves via declared pin; unpinned and undeclared throw pre-wire", async () => {
    const ok = makeDirect(
      async (method) => {
        if (method === "agent.call") return { output: { echo: { q: "hi" }, agent_call: true }, labels: ["pii"] };
        return unexpected(method);
      },
      { children: [CHILD_PIN] },
    );
    const out = await ok.ctx.callAgent<{ echo: { q: string }; agent_call: boolean }>(
      { agentId: CHILD_PIN.agent_id, versionRange: "^1.0.0" },
      { q: "hi" },
      { budgetMinor: 700, outputSchema: z.object({ echo: z.object({ q: z.string() }), agent_call: z.boolean() }) },
    );
    expect(out.echo.q).toBe("hi");
    expect(valueLabels(out)).toContain("pii");
    const callWire = ok.calls.find((c) => c.method === "agent.call") as CapturedCall;
    expect(callWire.params["agent_ref"]).toEqual(CHILD_PIN);
    expect(callWire.params["agent_id"]).toBe(CHILD_PIN.agent_id);
    expect(callWire.params["exact_version"]).toBe(CHILD_PIN.agent_version);
    expect(callWire.params["digest"]).toBe(CHILD_PIN.content_digest);
    expect(callWire.params["budget_cap_minor"]).toBe(700);

    const noDecl = makeDirect(async (m) => unexpected(m));
    await expect(noDecl.ctx.callAgent({ agentId: "com.example.other", versionRange: "^1.0.0" }, { q: 1 })).rejects.toMatchObject({
      code: "invalid_argument",
      subcode: "unpinned_agent_ref",
    });
    expect(noDecl.calls).toHaveLength(0);

    const missing = makeDirect(async (m) => unexpected(m), { children: [CHILD_PIN] });
    await expect(missing.ctx.callAgent({ agentId: "com.example.missing" }, { q: 1 })).rejects.toMatchObject({ subcode: "unpinned_agent_ref" });
    await expect(missing.ctx.callAgent(OTHER_PIN, { q: 1 })).rejects.toMatchObject({ subcode: "child_not_declared" });
    expect(missing.calls).toHaveLength(0);
  });
});

// ------------------------------------------------------------ triggers: direct

describe("M5 triggers (direct fake transport)", () => {
  it("register maps schedule/webhook/event specs + passthrough opts; unregister wire", async () => {
    const { ctx, calls } = makeDirect(async (method) => {
      if (method === "trigger.register") return { trigger_id: "trig-1" };
      if (method === "trigger.unregister") return { unregistered: true };
      return unexpected(method);
    });
    const reg = await ctx.trigger.register(
      { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" },
      undefined,
      { concurrencyKey: "daily", overlapPolicy: "skip" },
    );
    expect(reg.triggerId).toBe("trig-1");
    const regWire = calls.find((c) => c.method === "trigger.register") as CapturedCall;
    expect(regWire.params["trigger_spec"]).toEqual({ kind: "schedule", cron: "0 9 * * *", timezone: "UTC" });
    expect(regWire.params["kind"]).toBe("schedule");
    expect(regWire.params["cron"]).toBe("0 9 * * *");
    expect(regWire.params["concurrency_key"]).toBe("daily");
    expect(regWire.params["overlap_policy"]).toEqual({ mode: "skip" });
    expect(regWire.params["overlap_mode"]).toBe("skip");

    await ctx.trigger.register({ kind: "webhook", path: "/hooks/incoming" });
    const hookWire = calls.filter((c) => c.method === "trigger.register")[1] as CapturedCall;
    expect(hookWire.params["trigger_spec"]).toEqual({ kind: "webhook", url: "/hooks/incoming", path: "/hooks/incoming" });

    await ctx.trigger.register({ kind: "event", name: "invoice.paid", filter: { amount_gt: 100 } });
    const evWire = calls.filter((c) => c.method === "trigger.register")[2] as CapturedCall;
    expect(evWire.params["trigger_spec"]).toEqual({ kind: "event", event_name: "invoice.paid", name: "invoice.paid", filter: { amount_gt: 100 } });

    const before = calls.length;
    await expect(ctx.trigger.register({ kind: "schedule" } as never)).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(before);

    const unregistered = await reg.unregister();
    expect(unregistered).toBe(true);
    const unregWire = calls.find((c) => c.method === "trigger.unregister") as CapturedCall;
    expect(unregWire.params).toEqual({ trigger_id: "trig-1" });
  });

  it("in-run handler fires once per event_id on trigger.fired", async () => {
    const events: Array<Record<string, unknown>> = [];
    const { ctx } = makeDirect(async (method) => {
      if (method === "trigger.register") return { trigger_id: "trig-9" };
      return unexpected(method);
    });
    await ctx.trigger.register({ kind: "event", name: "invoice.paid" }, (event) => {
      events.push({ ...event } as Record<string, unknown>);
    });
    const fire = (): void => {
      ctx.handleNotification({
        method: "trigger.fired",
        params: { trigger_id: "trig-9", event_id: "ev-1", fired_at: "2026-12-10T09:00:00.000Z", payload: { x: 1 } },
        meta: { seq: 1 },
      } as unknown as ArpMessageOut);
    };
    fire();
    fire(); // duplicate delivery deduped by event_id
    await waitForCond(() => events.length >= 1, "handler fired");
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ triggerId: "trig-9", eventId: "ev-1", payload: { x: 1 } });
  });
});

// ------------------------------------------------------------ taint propagation: direct

describe("M5 taint propagation (direct fake transport)", () => {
  it("branded tool result feeds next tool call meta.labels; trusted never sent", async () => {
    const { ctx, calls } = makeDirect(async (method, params) => {
      if (method === "tool.call" && params["tool_id"] === "a.fetch") return { result: { rows: [1, 2] }, labels: ["tainted"] };
      if (method === "tool.call") return { result: { ok: true }, labels: [] };
      return unexpected(method);
    });
    const r1 = await ctx.tools.call(ToolA, { q: 1 });
    await ctx.tools.call(ToolB, { data: r1 });
    const second = calls.filter((c) => c.method === "tool.call")[1] as CapturedCall;
    expect((second.opts?.["labels"] as string[])).toContain("tainted");
    expect(second.params["labels"]).toEqual(["tainted"]);

    const trustedInput = brandValue({ v: 1 }, ["trusted", "pii"]);
    await ctx.tools.call(ToolB, { data: trustedInput });
    const third = calls.filter((c) => c.method === "tool.call")[2] as CapturedCall;
    expect((third.opts?.["labels"] as string[])).toContain("pii");
    expect((third.opts?.["labels"] as string[])).not.toContain("trusted");
  });

  it("secret-branded plain data into tool.call throws SecretExposureError pre-wire", async () => {
    const { ctx, calls } = makeDirect(async (m) => unexpected(m));
    const secretData = brandValue({ v: 1 }, ["secret"]);
    await expect(ctx.tools.call(ToolB, { data: secretData })).rejects.toBeInstanceOf(SecretExposureError);
    expect(calls.filter((c) => c.method === "tool.call")).toHaveLength(0);
  });

  it("model.generate/object results brand from response labels (join with input brands)", async () => {
    const { ctx, calls } = makeDirect(async (method, params) => {
      if (method === "model.generate") {
        const hasSchema = typeof params["response_schema"] === "object" && params["response_schema"] !== null;
        return hasSchema
          ? { content: JSON.stringify({ summary: "s" }), usage: { total_tokens: 2 }, labels: ["pii"] }
          : { content: "hello", usage: { total_tokens: 2 }, labels: ["tainted"] };
      }
      if (method === "tool.call") return { result: { ok: true }, labels: [] };
      return unexpected(method);
    });
    const gen = await ctx.model.generate({ tier: "fast", prompt: "hi" });
    expect(gen.text).toBe("hello");
    expect(valueLabels(gen)).toContain("tainted");
    await ctx.tools.call(ToolB, { data: gen });
    const toolCall = calls.find((c) => c.method === "tool.call") as CapturedCall;
    expect((toolCall.opts?.["labels"] as string[])).toContain("tainted");

    const brandedPart = brandValue([{ type: "text" as const, text: "x" }], ["tainted"]);
    const obj = await ctx.model.object({
      tier: "fast",
      schema: z.object({ summary: z.string() }),
      messages: [{ role: "user", content: brandedPart }],
    });
    expect(obj.summary).toBe("s");
    expect(valueLabels(obj)).toContain("tainted");
    expect(valueLabels(obj)).toContain("pii");
    const genCalls = calls.filter((c) => c.method === "model.generate");
    expect((genCalls[genCalls.length - 1]?.opts?.["labels"] as string[])).toContain("tainted");
  });
});

// ------------------------------------------------------------ artifact digests: direct fake (raw host rule)

function hostRawDigest(content: unknown): { sha256: string; bytes: number } {
  const isEnv = (v: unknown): boolean =>
    typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v as Record<string, unknown>).length === 1 && typeof (v as Record<string, unknown>)["$bytes_base64"] === "string";
  if (isEnv(content)) {
    const raw = Buffer.from((content as { $bytes_base64: string }).$bytes_base64, "base64");
    return { sha256: sha256Hex(raw), bytes: raw.length };
  }
  if (Array.isArray(content) && content.every((el) => isEnv(el))) {
    const raw = Buffer.concat(content.map((el) => Buffer.from((el as { $bytes_base64: string }).$bytes_base64, "base64")));
    return { sha256: sha256Hex(raw), bytes: raw.length };
  }
  return { sha256: sha256Hex(canonicalBytes(content)), bytes: canonicalBytes(content).length };
}

describe("M5 artifact digests (direct fake, coordinator raw-bytes host rule)", () => {
  it("bytes form: known sha256('hello') raw vector accepted; string form: canonicalBytes vector", async () => {
    let counter = 0;
    const { ctx, calls } = makeDirect(async (method, params) => {
      if (method === "artifact.put") {
        const d = hostRawDigest(params["content"]);
        counter += 1;
        return { artifact_id: `art-${counter}`, sha256: d.sha256, bytes: d.bytes };
      }
      return unexpected(method);
    });
    const refBytes = await ctx.artifacts.put(new TextEncoder().encode("hello"), { sha256: HELLO_RAW_SHA256 });
    expect(refBytes.sha256).toBe(HELLO_RAW_SHA256);
    expect(refBytes.bytes).toBe(5);

    const canonicalHello = sha256Hex(canonicalBytes("hello"));
    expect(canonicalHello).not.toBe(HELLO_RAW_SHA256);
    const refStr = await ctx.artifacts.put("hello", { sha256: canonicalHello });
    expect(refStr.sha256).toBe(canonicalHello);
    expect(refStr.bytes).toBe(canonicalBytes("hello").length);

    const putsBefore = calls.filter((c) => c.method === "artifact.put").length;
    await expect(ctx.artifacts.put("hello", { sha256: HELLO_RAW_SHA256 })).rejects.toMatchObject({
      code: "invalid_argument",
      subcode: "artifact_sha_mismatch",
    });
    await expect(ctx.artifacts.put(new TextEncoder().encode("hello"), { sha256: canonicalHello })).rejects.toMatchObject({
      subcode: "artifact_sha_mismatch",
    });
    expect(calls.filter((c) => c.method === "artifact.put")).toHaveLength(putsBefore);
  });

  it("artifact.get verifies raw digest; wrong host digest rejected", async () => {
    const envelope = { $bytes_base64: Buffer.from("hello", "utf8").toString("base64") };
    const raw = hostRawDigest(envelope);
    const { ctx } = makeDirect(async (method, params) => {
      if (method === "artifact.get" && params["artifact_id"] === "good") {
        return { content: envelope, sha256: raw.sha256, bytes: raw.bytes, media_type: "text/plain", labels: [] };
      }
      if (method === "artifact.get" && params["artifact_id"] === "bad") {
        return { content: envelope, sha256: "f".repeat(64), bytes: raw.bytes, media_type: "text/plain", labels: [] };
      }
      return unexpected(method);
    });
    const text = await ctx.artifacts.get({ $artifact: "good", sha256: raw.sha256, bytes: raw.bytes });
    expect(new TextDecoder().decode(text)).toBe("hello");
    await expect(ctx.artifacts.get({ $artifact: "bad", sha256: "f".repeat(64), bytes: raw.bytes })).rejects.toMatchObject({
      code: "protocol_error",
      subcode: "artifact_sha_mismatch",
    });
  });

  it("streaming put discovers raw-digest artifact; wrong expected sha fails pre-wire", async () => {
    const makeStreamFake = (): { ctx: AgentContextImpl<Record<string, unknown>>; calls: CapturedCall[]; chunks: Array<Record<string, unknown>> } => {
      let madeRef: ReturnType<typeof makeDirect> | undefined;
      const made = makeDirect(async (method, params) => {
        if (method === "artifact.put" && params["stream"] === true) return { stream_id: "stream-1", streaming: true };
        if (method === "artifact.list") {
          const captured = madeRef?.chunks ?? [];
          const raw = Buffer.concat(captured.map((e) => Buffer.from(e["$bytes_base64"] as string, "base64")));
          return {
            items: [
              {
                artifact_id: "art-stream",
                sha256: sha256Hex(raw),
                bytes: raw.length,
                media_type: "application/octet-stream",
                created_at: "2026-12-10T00:00:00.000Z",
              },
            ],
          };
        }
        return unexpected(method);
      });
      madeRef = made;
      return made;
    };
    async function* gen(): AsyncIterable<Uint8Array> {
      yield new TextEncoder().encode("hello ");
      yield new TextEncoder().encode("world");
    }
    const good = makeStreamFake();
    const ref = await good.ctx.artifacts.put(gen(), { sha256: sha256Hex(Buffer.from("hello world", "utf8")) });
    expect(ref.sha256).toBe(sha256Hex(Buffer.from("hello world", "utf8")));
    expect(ref.bytes).toBe(11);

    const bad = makeStreamFake();
    async function* gen2(): AsyncIterable<Uint8Array> {
      yield new TextEncoder().encode("hello ");
      yield new TextEncoder().encode("world");
    }
    await expect(bad.ctx.artifacts.put(gen2(), { sha256: HELLO_RAW_SHA256 })).rejects.toMatchObject({ subcode: "artifact_sha_mismatch" });
    expect(bad.calls.filter((c) => c.method === "artifact.put")).toHaveLength(0);
  });
});

// ------------------------------------------------------------ integration: children

describe("M5 children (ScriptedHost integration)", () => {
  it("spawnChild + await with typed output; replay replays spawn/await without wires", async () => {
    const Agent = defineAgent({
      name: "com.example.m5-spawn",
      children: [CHILD_PIN],
      input: z.object({ text: z.string() }),
      output: z.object({ answer: z.number(), childId: z.string(), viaWaitSource: z.boolean() }),
      async run(ctx) {
        const handle = await ctx.spawnChild<{ answer: number }>(
          CHILD_PIN,
          { q: ctx.input.text },
          { budget: { amountMinor: 500 }, scopes: ["mail.read"], timeoutMs: 60000, outputSchema: z.object({ answer: z.number() }) },
        );
        const out = await handle.await();
        return { answer: out.answer, childId: handle.runId, viaWaitSource: ctx.child(handle).childRunId === handle.runId };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" }, capabilities: ["durable_replay", "children", "ui"] });
    try {
      const spawnWire = await waitWire(h, "run.spawn_child", 1);
      const params = wireParams(spawnWire);
      expect(params["agent_ref"]).toEqual(CHILD_PIN);
      expect(params["budget_cap_minor"]).toBe(500);
      expect(params["scopes"]).toEqual(["mail.read"]);
      expect(params["timeout_ms"]).toBe(60000);
      await h.send(host.completeChild(null, "completed", { answer: 42 }));
      await waitTerminal(h);
      const out = terminalOutput(h) as Record<string, unknown>;
      expect(out["answer"]).toBe(42);
      expect(typeof out["childId"]).toBe("string");
      expect(out["viaWaitSource"]).toBe(true);
      expect(wireMessages(h, "run.await").length).toBeGreaterThanOrEqual(1);
    } finally {
      await h.stop();
    }

    host.resetSession();
    const h2 = await startHarness(Agent, host, { kick: "resume", capabilities: ["durable_replay", "children", "ui"] });
    try {
      await waitTerminal(h2);
      expect((terminalOutput(h2) as Record<string, unknown>)["answer"]).toBe(42);
      expect(wireMessages(h2, "run.spawn_child")).toHaveLength(0);
      expect(wireMessages(h2, "run.await")).toHaveLength(0);
    } finally {
      await h2.stop();
    }
  });

  it("callAgent resolves range via declared pin; missing a2a capability maps permission_denied", async () => {
    const Agent = defineAgent({
      name: "com.example.m5-call",
      children: [CHILD_PIN],
      input: z.object({ text: z.string() }),
      output: z.object({ q: z.string(), code: z.string(), subcode: z.string() }),
      async run(ctx) {
        try {
          const out = await ctx.callAgent<{ echo: { q: string }; agent_call: boolean }>(
            { agentId: CHILD_PIN.agent_id, versionRange: "^1.0.0" },
            { q: ctx.input.text },
            { budgetMinor: 700, outputSchema: z.object({ echo: z.object({ q: z.string() }), agent_call: z.boolean() }) },
          );
          return { q: out.echo.q, code: "", subcode: "" };
        } catch (err) {
          const e = err as AgentStoreError;
          return { q: "", code: e.code, subcode: e.subcode ?? "" };
        }
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "hi" }, capabilities: ["durable_replay", "a2a", "ui"] });
    try {
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ q: "hi", code: "", subcode: "" });
      const callWire = wireMessages(h, "agent.call")[0] as Record<string, unknown>;
      expect(wireParams(callWire)["agent_ref"]).toEqual(CHILD_PIN);
      expect(wireParams(callWire)["budget_cap_minor"]).toBe(700);
    } finally {
      await h.stop();
    }

    const host2 = new ScriptedHost({});
    const h2 = await startHarness(Agent, host2, { input: { text: "hi" }, capabilities: ["durable_replay", "ui"] });
    try {
      await waitTerminal(h2);
      expect(terminalOutput(h2)).toEqual({ q: "", code: "permission_denied", subcode: "capability_not_granted" });
    } finally {
      await h2.stop();
    }
  });
});

// ------------------------------------------------------------ integration: triggers + taint + parallel budgets

describe("M5 triggers (ScriptedHost integration)", () => {
  it("register + waitFor(trigger) delivery + unregister; replay without wires", async () => {
    const Agent = defineAgent({
      name: "com.example.m5-trigger",
      input: z.object({ text: z.string() }),
      output: z.object({ x: z.number(), unregistered: z.boolean(), kind: z.string(), hasTrigger: z.boolean() }),
      async run(ctx) {
        const reg = await ctx.trigger.register(
          { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" },
          { concurrencyKey: "daily", overlapPolicy: "skip" },
        );
        const fired = await ctx.waitFor(ctx.trigger(reg.triggerId));
        const payload = (fired.value as { payload?: { x?: number } }).payload;
        const unregistered = await reg.unregister();
        return { x: payload?.x ?? -1, unregistered, kind: fired.source_kind, hasTrigger: reg.triggerId !== "" };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" }, capabilities: ["durable_replay", "triggers", "ui"] });
    try {
      const regWire = await waitWire(h, "trigger.register", 1);
      expect(wireParams(regWire)["trigger_spec"]).toEqual({ kind: "schedule", cron: "0 9 * * *", timezone: "UTC" });
      expect(wireParams(regWire)["concurrency_key"]).toBe("daily");
      expect(wireParams(regWire)["overlap_policy"]).toEqual({ mode: "skip" });
      expect(wireParams(regWire)["overlap_mode"]).toBe("skip");
      await waitForCond(
        () => h.bridge.fromHost.some((m) => typeof m["result"] === "object" && m["result"] !== null && "trigger_id" in (m["result"] as Record<string, unknown>)),
        "trigger.register response",
      );
      const resp = h.bridge.fromHost.find(
        (m) => typeof m["result"] === "object" && m["result"] !== null && "trigger_id" in (m["result"] as Record<string, unknown>),
      ) as Record<string, unknown>;
      const triggerId = (resp["result"] as Record<string, unknown>)["trigger_id"] as string;
      await h.send([
        host.buildNotification("trigger.fired", {
          trigger_id: triggerId,
          event_id: "ev-1",
          fired_at: "2026-12-10T09:00:00.000Z",
          payload: { x: 7 },
        }),
      ]);
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ x: 7, unregistered: true, kind: "trigger", hasTrigger: true });
      const unregWire = wireMessages(h, "trigger.unregister")[0] as Record<string, unknown>;
      expect(wireParams(unregWire)["trigger_id"]).toBe(triggerId);
    } finally {
      await h.stop();
    }

    host.resetSession();
    const h2 = await startHarness(Agent, host, { kick: "resume", capabilities: ["durable_replay", "triggers", "ui"] });
    try {
      await waitTerminal(h2);
      expect((terminalOutput(h2) as Record<string, unknown>)["x"]).toBe(7);
      expect(wireMessages(h2, "trigger.register")).toHaveLength(0);
      expect(wireMessages(h2, "trigger.unregister")).toHaveLength(0);
    } finally {
      await h2.stop();
    }
  });
});

describe("M5 taint + parallel budgets (ScriptedHost integration)", () => {
  it("host-tainted tool result propagates meta.labels into the next tool call", async () => {
    const FetchRows = defineToolRef({
      name: "a.fetch",
      idempotency: "idempotent",
      input: z.object({ q: z.number() }),
      output: z.object({ rows: z.array(z.number()) }),
    });
    const UseRows = defineToolRef({
      name: "b.use",
      idempotency: "idempotent",
      input: z.object({ data: z.unknown() }),
      output: z.object({ ok: z.boolean() }),
    });
    const Agent = defineAgent({
      name: "com.example.m5-taint",
      tools: [FetchRows, UseRows],
      input: z.object({ text: z.string() }),
      output: z.object({ ok: z.boolean(), rows: z.number() }),
      async run(ctx) {
        const r1 = await ctx.tools.call(FetchRows, { q: 1 });
        const r2 = await ctx.tools.call(UseRows, { data: r1 });
        return { ok: r2.ok, rows: r1.rows.length };
      },
    });
    const host = new ScriptedHost({
      tools: {
        "a.fetch": { result: { rows: [1, 2] }, labels: ["tainted"] },
        "b.use": { result: { ok: true }, labels: [] },
      },
    });
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ ok: true, rows: 2 });
      const toolWires = wireMessages(h, "tool.call");
      expect(toolWires).toHaveLength(2);
      expect(wireMetaLabels(toolWires[1] as Record<string, unknown>)).toContain("tainted");
      expect(wireParams(toolWires[1] as Record<string, unknown>)["labels"]).toEqual(["tainted"]);
    } finally {
      await h.stop();
    }
  });

  it("parallel budgetMinor escrows one budget.split per branch and settles on completion; replay clean", async () => {
    const Agent = defineAgent({
      name: "com.example.m5-parbudget",
      input: z.object({ text: z.string() }),
      output: z.object({ codes: z.string() }),
      async run(ctx) {
        const results = await ctx.parallel(
          [1, 2],
          async () => {
            try {
              await ctx.budget.reserve(600, "x");
              return "reserved";
            } catch (err) {
              return (err as AgentStoreError).code;
            }
          },
          { budgetMinor: 1000, failFast: false },
        );
        return { codes: results.join(",") };
      },
    });
    const host = new ScriptedHost({ budget: { totalMinor: 100000, currency: "USD" } });
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ codes: "budget_exceeded,budget_exceeded" });
      const splits = wireMessages(h, "budget.split");
      expect(splits).toHaveLength(2);
      expect(splits.map((s) => wireParams(s)["amount_minor"])).toEqual([500, 500]);
      expect(splits.map((s) => wireParams(s)["recipient"])).toEqual(["parallel:$0#0", "parallel:$1#0"]);
      const transferIds = h.bridge.fromHost
        .map((m) => m["result"])
        .filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null && typeof (r as Record<string, unknown>)["transfer_id"] === "string")
        .map((r) => r["transfer_id"] as string);
      const releases = wireMessages(h, "budget.release");
      expect(releases).toHaveLength(2);
      expect(releases.map((r) => wireParams(r)["reservation_id"]).sort()).toEqual([...transferIds].sort());
    } finally {
      await h.stop();
    }

    host.resetSession();
    const h2 = await startHarness(Agent, host, { kick: "resume" });
    try {
      await waitTerminal(h2);
      expect(terminalOutput(h2)).toEqual({ codes: "budget_exceeded,budget_exceeded" });
      expect(wireMessages(h2, "budget.split")).toHaveLength(0);
      expect(wireMessages(h2, "budget.release")).toHaveLength(0);
    } finally {
      await h2.stop();
    }
  });
});
