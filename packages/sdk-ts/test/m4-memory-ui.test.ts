/**
 * M4 memory/artifacts/context/ui/notify/secrets against the arp-spec
 * ScriptedHost simulator (message-level bridge, same pattern as m3 tests).
 * Direct-context tests use a labelled fake-session double (in-test only,
 * never in src/) for predicate semantics the simulator does not implement
 * (key-prefix + label: predicates on memory.query) and for pure builder
 * shape assertions.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ScriptedHost } from "../../arp-spec/src/simulator/index.js";
import type { ArpMessage } from "../../arp-spec/src/simulator/types.js";
import {
  AgentContextImpl,
  InvalidArgumentError,
  PreconditionFailedError,
  SecretExposureError,
  SecretHandle,
  defineAgent,
  defineToolRef,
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

function startBridge(host: ScriptedHost, byte: ByteTransport, opts: { kick: "start" | "resume" | "none"; input?: unknown; resumeInput?: unknown }): Bridge {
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
  stop(): Promise<void>;
}

async function startHarness<I, O>(
  agentDef: AgentDefinition<I, O>,
  host: ScriptedHost,
  opts: { kick?: "start" | "resume"; input?: unknown; resumeInput?: unknown; capabilities?: string[] } = {},
): Promise<Harness<I, O>> {
  const [agentByte, hostByte] = createInMemoryPair();
  const bridge = startBridge(host, hostByte, { kick: opts.kick ?? "start", input: opts.input, resumeInput: opts.resumeInput });
  const servePromise = serve(agentDef, agentByte, {
    capabilities: opts.capabilities ?? ["durable_replay", "memory", "artifacts", "ui"],
  });
  servePromise.catch(() => undefined);
  return {
    host,
    bridge,
    servePromise,
    agentDef,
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

async function waitTerminal(h: { bridge: Bridge }): Promise<Record<string, unknown>> {
  await waitForCond(() => h.bridge.toHost.some((m) => m["method"] === "run.complete" || m["method"] === "run.fail"), "terminal");
  return h.bridge.toHost.find((m) => m["method"] === "run.complete" || m["method"] === "run.fail") as Record<string, unknown>;
}

function terminalOutput(h: { bridge: Bridge }): Record<string, unknown> | undefined {
  const term = h.bridge.toHost.find((m) => m["method"] === "run.complete");
  return term !== undefined ? (wireParams(term)["output"] as Record<string, unknown> | undefined) : undefined;
}

function failParams(h: { bridge: Bridge }): Record<string, unknown> | undefined {
  const term = h.bridge.toHost.find((m) => m["method"] === "run.fail");
  return term !== undefined ? wireParams(term) : undefined;
}

// ------------------------------------------------------------ memory

describe("M4 memory", () => {
  it("put/get/cas-conflict/delete recorded; replay returns records without wires", async () => {
    const Agent = defineAgent({
      name: "com.example.mem-basic",
      input: z.object({ text: z.string() }),
      output: z.object({
        count: z.number(),
        labelsJoined: z.string(),
        version2: z.string(),
        conflictIsPrecondition: z.boolean(),
        conflictCode: z.string(),
        conflictSubcode: z.string(),
        deleted: z.boolean(),
        afterDelete: z.string(),
      }),
      async run(ctx) {
        await ctx.memory.user.put("brief.count", { count: 1 }, { ttlMs: 60000, labels: ["pii"], tags: ["counter"] });
        const got = await ctx.memory.user.get<{ count: number }>("brief.count");
        const version2 = await ctx.memory.user.cas("brief.count", got!.version, { count: 2 });
        let conflictIsPrecondition = false;
        let conflictCode = "";
        let conflictSubcode = "";
        try {
          await ctx.memory.user.cas("brief.count", got!.version, { count: 3 });
        } catch (err) {
          conflictIsPrecondition = err instanceof PreconditionFailedError;
          conflictCode = (err as AgentStoreError).code;
          conflictSubcode = (err as AgentStoreError).subcode ?? "";
        }
        const deleted = await ctx.memory.user.delete("brief.count");
        const after = await ctx.memory.user.get("brief.count");
        return {
          count: got!.value.count,
          labelsJoined: got!.labels.join(","),
          version2,
          conflictIsPrecondition,
          conflictCode,
          conflictSubcode,
          deleted,
          afterDelete: after === undefined ? "missing" : "present",
        };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({
        count: 1,
        labelsJoined: "pii",
        version2: "2",
        conflictIsPrecondition: true,
        conflictCode: "precondition_failed",
        conflictSubcode: "cas_conflict",
        deleted: true,
        afterDelete: "missing",
      });
      const putWire = wireMessages(h, "memory.put")[0] as Record<string, unknown>;
      const putParams = wireParams(putWire);
      expect(putParams["namespace"]).toBe("user");
      expect(putParams["ttl_ms"]).toBe(60000);
      expect(putParams["labels"]).toEqual(["pii"]);
      expect(putParams["tags"]).toEqual(["counter"]);
      expect(putParams["memory_labels"]).toEqual({ "tag:counter": "true" });
      expect(((putWire["meta"] as Record<string, unknown>)["labels"] as string[])).toContain("pii");
      const casWire = wireParams(wireMessages(h, "memory.cas")[0] as Record<string, unknown>);
      expect(casWire["namespace"]).toBe("user");
      expect(casWire["expected_version"]).toBe("1");
    } finally {
      await h.stop();
    }

    host.resetSession();
    const h2 = await startHarness(Agent, host, { kick: "resume" });
    try {
      await waitTerminal(h2);
      expect(terminalOutput(h2)).toEqual({
        count: 1,
        labelsJoined: "pii",
        version2: "2",
        conflictIsPrecondition: true,
        conflictCode: "precondition_failed",
        conflictSubcode: "cas_conflict",
        deleted: true,
        afterDelete: "missing",
      });
      expect(wireMessages(h2, "memory.put")).toHaveLength(0);
      expect(wireMessages(h2, "memory.cas")).toHaveLength(0);
      expect(wireMessages(h2, "memory.get")).toHaveLength(0);
      expect(wireMessages(h2, "memory.delete")).toHaveLength(0);
    } finally {
      await h2.stop();
    }
  });

  it("non-serializable memory value throws InvalidArgumentError before any wire", async () => {
    const Agent = defineAgent({
      name: "com.example.mem-bad",
      input: z.object({ text: z.string() }),
      output: z.object({ code: z.string(), puts: z.number() }),
      async run(ctx) {
        const circular: Record<string, unknown> = {};
        circular["self"] = circular;
        try {
          await ctx.memory.user.put("bad", circular);
          return { code: "no-throw", puts: -1 };
        } catch (err) {
          return { code: (err as AgentStoreError).code, puts: 0 };
        }
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ code: "invalid_argument", puts: 0 });
      expect(wireMessages(h, "memory.put")).toHaveLength(0);
    } finally {
      await h.stop();
    }
  });

  it("flat namespace API, list prefix, query contains with provenance, export spillover materialized", async () => {
    const Agent = defineAgent({
      name: "com.example.mem-query",
      input: z.object({ text: z.string() }),
      output: z.object({
        flatOk: z.boolean(),
        listKeys: z.string(),
        queryKey: z.string(),
        querySource: z.string(),
        queryNamespace: z.string(),
        queryScore: z.number(),
        exportHasArtifact: z.boolean(),
        matCount: z.number(),
        matBytesOk: z.boolean(),
      }),
      async run(ctx) {
        await ctx.memory.put("notes/a", "alpha beta", { namespace: "session" });
        await ctx.memory.user.put("notes/b", "beta gamma");
        await ctx.memory.user.put("notes/c", "delta");
        const flat = await ctx.memory.get("notes/a", { namespace: "session" });
        const list = await ctx.memory.user.list({ prefix: "notes/" });
        const q = await ctx.memory.user.query({ contains: "beta" });
        const hit = q.hits[0]!;
        const exp = await ctx.memory.user.export();
        const mat = exp.artifactRef !== undefined ? await ctx.artifacts.materialize(exp.artifactRef) : null;
        const matBytes = exp.artifactRef !== undefined ? await ctx.artifacts.get(exp.artifactRef) : new Uint8Array(0);
        return {
          flatOk: flat?.value === "alpha beta",
          listKeys: list.entries.map((e) => e.key).sort().join(","),
          queryKey: hit.key,
          querySource: hit.source,
          queryNamespace: hit.namespace,
          queryScore: hit.score,
          exportHasArtifact: exp.artifactRef !== undefined && exp.exportId !== "",
          matCount: Array.isArray(mat) ? mat.length : -1,
          matBytesOk: matBytes.length > 0,
        };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(failParams(h)).toBeUndefined();
      expect(terminalOutput(h)).toEqual({
        flatOk: true,
        listKeys: "notes/b,notes/c",
        queryKey: "notes/b",
        querySource: "memory:user/notes/b",
        queryNamespace: "user",
        queryScore: 1,
        exportHasArtifact: true,
        matCount: 2,
        matBytesOk: true,
      });
      const qParams = wireParams(wireMessages(h, "memory.query")[0] as Record<string, unknown>);
      expect(qParams["namespace"]).toBe("user");
      expect(qParams["predicate"]).toEqual({ op: "contains", field: "", value: "beta" });
      const expParams = wireParams(wireMessages(h, "memory.export")[0] as Record<string, unknown>);
      expect(expParams["namespace"]).toBe("user");
      const flatPut = wireParams(wireMessages(h, "memory.put")[0] as Record<string, unknown>);
      expect(flatPut["namespace"]).toBe("session");
    } finally {
      await h.stop();
    }
  });
});

// ------------------------------------------------------------ artifacts

describe("M4 artifacts", () => {
  it("single-shot put/get/range/list/delete/ref; invalid range rejected", async () => {
    const Agent = defineAgent({
      name: "com.example.art-basic",
      input: z.object({ text: z.string() }),
      output: z.object({
        text: z.string(),
        ranged: z.string(),
        ranged2: z.string(),
        listCount: z.number(),
        refMatches: z.boolean(),
        shaOk: z.boolean(),
        badRangeSubcode: z.string(),
        deleted: z.boolean(),
        refId: z.string(),
      }),
      async run(ctx) {
        const ref1 = await ctx.artifacts.put(new TextEncoder().encode("hello world"), { contentType: "text/plain" });
        const text = new TextDecoder().decode(await ctx.artifacts.get(ref1));
        const ranged = new TextDecoder().decode(await ctx.artifacts.get(ref1, { offset: 6, length: 5 }));
        const ranged2 = new TextDecoder().decode(await ctx.artifacts.getRange(ref1, { start: 0, endExclusive: 5 }));
        const ref2 = await ctx.artifacts.put("second", { contentType: "text/plain" });
        const list = await ctx.artifacts.list({});
        const resolved = await ctx.artifacts.ref(ref1);
        let badRangeSubcode = "";
        try {
          await ctx.artifacts.get(ref1, { offset: 999 });
        } catch (err) {
          badRangeSubcode = (err as AgentStoreError).subcode ?? "";
        }
        const deleted = await ctx.artifacts.delete(ref2);
        return {
          text,
          ranged,
          ranged2,
          listCount: list.items.length,
          refMatches: resolved.$artifact === ref1.$artifact && resolved.sha256 === ref1.sha256 && resolved.bytes === ref1.bytes,
          shaOk: /^[a-f0-9]{64}$/.test(ref1.sha256),
          badRangeSubcode,
          deleted,
          refId: ref1.$artifact,
        };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      const out = terminalOutput(h) as Record<string, unknown>;
      expect(failParams(h)).toBeUndefined();
      expect(out["text"]).toBe("hello world");
      expect(out["ranged"]).toBe("world");
      expect(out["ranged2"]).toBe("hello");
      expect(out["listCount"]).toBe(2);
      expect(out["refMatches"]).toBe(true);
      expect(out["shaOk"]).toBe(true);
      expect(out["badRangeSubcode"]).toBe("artifact_range_invalid");
      expect(out["deleted"]).toBe(true);
      const putParams = wireParams(wireMessages(h, "artifact.put")[0] as Record<string, unknown>);
      expect(putParams["media_type"]).toBe("text/plain");
      expect(putParams["content"]).toEqual({ $bytes_base64: Buffer.from("hello world", "utf8").toString("base64") });
      const getParams = wireParams(wireMessages(h, "artifact.get")[0] as Record<string, unknown>);
      expect(getParams["artifact_id"]).toBe(out["refId"]);
    } finally {
      await h.stop();
    }
  });

  it("streaming put via stream:true chunks; replay does not re-stream", async () => {
    const Agent = defineAgent({
      name: "com.example.art-stream",
      input: z.object({ text: z.string() }),
      output: z.object({ text: z.string(), refId: z.string() }),
      async run(ctx) {
        async function* gen(): AsyncIterable<Uint8Array> {
          yield new TextEncoder().encode("hello ");
          yield new TextEncoder().encode("world");
        }
        const ref = await ctx.artifacts.put(gen(), { contentType: "text/plain" });
        const text = new TextDecoder().decode(await ctx.artifacts.get(ref));
        return { text, refId: ref.$artifact };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      const out = terminalOutput(h) as Record<string, unknown>;
      expect(failParams(h)).toBeUndefined();
      expect(out["text"]).toBe("hello world");
      const putParams = wireParams(wireMessages(h, "artifact.put")[0] as Record<string, unknown>);
      expect(putParams["stream"]).toBe(true);
      expect(wireMessages(h, "stream.chunk")).toHaveLength(2);
      expect(wireMessages(h, "stream.end")).toHaveLength(1);
    } finally {
      await h.stop();
    }

    host.resetSession();
    const h2 = await startHarness(Agent, host, { kick: "resume" });
    try {
      await waitTerminal(h2);
      expect((terminalOutput(h2) as Record<string, unknown>)["text"]).toBe("hello world");
      expect(wireMessages(h2, "artifact.put")).toHaveLength(0);
      expect(wireMessages(h2, "stream.chunk")).toHaveLength(0);
      expect(wireMessages(h2, "artifact.get")).toHaveLength(0);
    } finally {
      await h2.stop();
    }
  });
});

// ------------------------------------------------------------ context

describe("M4 context", () => {
  it("tokens per segment via count_tokens; summarize compact recorded + offload artifact; replay rebuilds window", async () => {
    const Agent = defineAgent({
      name: "com.example.ctx-compact",
      tiers: ["fast"],
      input: z.object({ text: z.string() }),
      output: z.object({
        tokensTotal: z.number(),
        before: z.number(),
        evicted: z.string(),
        pinnedFirst: z.string(),
        hasSummary: z.boolean(),
        summaryLen: z.number(),
        afterMatches: z.boolean(),
        artifactHas: z.boolean(),
        msgIds: z.string(),
      }),
      async run(ctx) {
        await ctx.context.pin("sys", { role: "system", content: "be brief" });
        await ctx.context.evictable("e1", "alpha turn one");
        await ctx.context.evictable("e2", "beta turn two");
        await ctx.context.evictable("e3", "gamma turn three");
        const tokens = await ctx.context.tokens("fast");
        const res = await ctx.context.compact("summarize_older_turns", { tier: "fast", maxTokens: 30, offloadToArtifact: true });
        const msgs = ctx.context.messages();
        const summarySeg = msgs.find((m) => m.content.includes("SUMMARY-TEXT"));
        const summaryLen = summarySeg !== undefined ? summarySeg.content.length : -1;
        const expectedAfter = res.beforeTokens - "alpha turn one".length - "beta turn two".length + summaryLen;
        return {
          tokensTotal: tokens.totalTokens,
          before: res.beforeTokens,
          evicted: res.evictedIds.join(","),
          pinnedFirst: msgs[0]?.id ?? "",
          hasSummary: summarySeg !== undefined,
          summaryLen,
          afterMatches: res.afterTokens === expectedAfter,
          artifactHas: res.artifactRef !== undefined,
          msgIds: msgs.map((m) => m.id).join(","),
        };
      },
    });
    // Simulator consumes one models[] entry per model.* call incl. count_tokens:
    // 4 (tokens()) + 4 (compact inner counts) precede the summarization generate.
    const host = new ScriptedHost({ models: [...Array.from({ length: 8 }, () => ({})), { content: "SUMMARY-TEXT" }] });
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      const out = terminalOutput(h) as Record<string, unknown>;
      expect(failParams(h)).toBeUndefined();
      expect(out["tokensTotal"]).toBe(8 + 14 + 13 + 16);
      expect(out["before"]).toBe(51);
      expect(out["evicted"]).toBe("e1,e2");
      expect(out["pinnedFirst"]).toBe("sys");
      expect(out["hasSummary"]).toBe(true);
      expect(out["afterMatches"]).toBe(true);
      expect(out["artifactHas"]).toBe(true);
      expect(String(out["msgIds"])).toContain("e3");
      expect(wireMessages(h, "model.generate")).toHaveLength(1);
      expect(wireMessages(h, "artifact.put")).toHaveLength(1);
      expect(wireMessages(h, "model.count_tokens").length).toBeGreaterThanOrEqual(9);
      const countParams = wireParams(wireMessages(h, "model.count_tokens")[0] as Record<string, unknown>);
      expect(countParams["model"]).toBe("fast-small");
    } finally {
      await h.stop();
    }

    host.resetSession();
    const h2 = await startHarness(Agent, host, { kick: "resume" });
    try {
      await waitTerminal(h2);
      const out2 = terminalOutput(h2) as Record<string, unknown>;
      expect(out2["evicted"]).toBe("e1,e2");
      expect(out2["hasSummary"]).toBe(true);
      expect(out2["tokensTotal"]).toBe(51);
      expect(wireMessages(h2, "model.generate")).toHaveLength(0);
      expect(wireMessages(h2, "artifact.put")).toHaveLength(0);
      expect(wireMessages(h2, "model.count_tokens")).toHaveLength(0);
    } finally {
      await h2.stop();
    }
  });

  it("sliding_window compact drops oldest without a model call", async () => {
    const Agent = defineAgent({
      name: "com.example.ctx-slide",
      tiers: ["fast"],
      input: z.object({ text: z.string() }),
      output: z.object({ evicted: z.string(), hasPlaceholder: z.boolean(), kept: z.string() }),
      async run(ctx) {
        await ctx.context.add({ id: "sys", role: "system", content: "rules", pinned: true });
        await ctx.context.add({ id: "a", role: "user", content: "aaaa" });
        await ctx.context.add({ id: "b", role: "user", content: "bbbb" });
        await ctx.context.add({ id: "c", role: "user", content: "cccc" });
        const res = await ctx.context.compact("sliding_window", { tier: "fast", maxTokens: 12 });
        const msgs = ctx.context.messages();
        return {
          evicted: res.evictedIds.join(","),
          hasPlaceholder: msgs.some((m) => m.content.includes("[compacted")),
          kept: msgs.map((m) => m.id).join(","),
        };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      const out = terminalOutput(h) as Record<string, unknown>;
      expect(failParams(h)).toBeUndefined();
      // total 5+4+4+4=17; evict a ->13 >12; evict b ->9 <=12.
      expect(out["evicted"]).toBe("a,b");
      expect(out["hasPlaceholder"]).toBe(true);
      expect(String(out["kept"])).toContain("c");
      expect(wireMessages(h, "model.generate")).toHaveLength(0);
    } finally {
      await h.stop();
    }
  });
});

// ------------------------------------------------------------ ui / notify

describe("M4 ui + notify", () => {
  it("ui render/patch/remove wire shapes (replace ops, update patch, tree replace)", async () => {
    const Agent = defineAgent({
      name: "com.example.ui-basic",
      input: z.object({ text: z.string() }),
      output: z.object({ rendered: z.boolean(), patched: z.boolean(), removed: z.boolean() }),
      async run(ctx) {
        const m = ctx.ui.markdown("Hello world", { id: "m1" });
        const card = ctx.ui.metricCard("Score", 42, { unit: "pts", id: "c1" });
        const r1 = await ctx.ui.render([m, card]);
        const p = await ctx.ui.patch("m1", [{ op: "replace", path: "/text", value: "Updated" }]);
        const rm = await ctx.ui.remove("c1");
        return { rendered: typeof r1.renderId === "string", patched: typeof p.renderId === "string", removed: typeof rm.renderId === "string" };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(failParams(h)).toBeUndefined();
      const renders = wireMessages(h, "ui.render");
      expect(renders).toHaveLength(3);
      expect(wireParams(renders[0] as Record<string, unknown>)["ops"]).toEqual([
        { op: "replace", component: { id: "m1", type: "Markdown", text: "Hello world" } },
        { op: "append", component: { id: "c1", type: "MetricCard", label: "Score", value: 42, unit: "pts" } },
      ]);
      expect(wireParams(renders[1] as Record<string, unknown>)["ops"]).toEqual([
        { op: "update", id: "m1", patch: { text: "Updated" } },
      ]);
      expect(wireParams(renders[2] as Record<string, unknown>)["ops"]).toEqual([
        { op: "replace", component: { id: "m1", type: "Markdown", text: "Updated" } },
      ]);
    } finally {
      await h.stop();
    }
  });

  it("notify.user maps title/body to message; recorded and replay-free", async () => {
    const Agent = defineAgent({
      name: "com.example.notify-basic",
      input: z.object({ text: z.string() }),
      output: z.object({ ok: z.boolean() }),
      async run(ctx) {
        const res = await ctx.notify.user({ title: "Done", body: "All synced", severity: "success" });
        return { ok: res.notificationId !== "" };
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ ok: true });
      const wire = wireMessages(h, "notify.user")[0] as Record<string, unknown>;
      expect(wireParams(wire)).toEqual({ message: "Done\nAll synced", severity: "success" });
      expect(typeof ((wire["meta"] as Record<string, unknown>)["idempotency_key"])).toBe("string");
    } finally {
      await h.stop();
    }
    host.resetSession();
    const h2 = await startHarness(Agent, host, { kick: "resume" });
    try {
      await waitTerminal(h2);
      expect(terminalOutput(h2)).toEqual({ ok: true });
      expect(wireMessages(h2, "notify.user")).toHaveLength(0);
    } finally {
      await h2.stop();
    }
  });
});

// ------------------------------------------------------------ secrets

const CrmSync = defineToolRef({
  name: "crm.sync",
  idempotency: "idempotent",
  input: z.object({ apiKeyRef: z.object({ $secret_ref: z.string() }), id: z.string() }),
  output: z.object({ synced: z.boolean() }),
});

describe("M4 secrets", () => {
  it("handle mints, serializes to $secret_ref in a credential slot, and is rejected at log/ui/model/memory sinks", async () => {
    const Agent = defineAgent({
      name: "com.example.secret-slot",
      tiers: ["fast"],
      tools: [CrmSync],
      input: z.object({ text: z.string() }),
      output: z.object({
        synced: z.boolean(),
        serializedOk: z.boolean(),
        rendered: z.string(),
        hasValue: z.boolean(),
        hasPresent: z.boolean(),
        logCode: z.string(),
        uiCode: z.string(),
        modelCode: z.string(),
        memoryCode: z.string(),
      }),
      async run(ctx) {
        const handle = await ctx.secrets.get("crm/api_key");
        const serialized = JSON.stringify({ k: handle });
        const res = await ctx.tools.call(CrmSync, {
          apiKeyRef: handle as unknown as { $secret_ref: string },
          id: "7",
        });
        const capture = (fn: () => unknown): string => {
          try {
            fn();
            return "no-throw";
          } catch (err) {
            return (err as AgentStoreError).code;
          }
        };
        const logCode = capture(() => ctx.log("info", "x", { k: handle }));
        const uiCode = capture(() => ctx.ui.markdown(handle as unknown as string));
        let modelCode = "no-throw";
        try {
          await ctx.model.generate({ tier: "fast", prompt: handle as unknown as string });
        } catch (err) {
          modelCode = (err as AgentStoreError).code;
        }
        let memoryCode = "no-throw";
        try {
          await ctx.memory.user.put("leak", handle);
        } catch (err) {
          memoryCode = (err as AgentStoreError).code;
        }
        return {
          synced: res.synced,
          serializedOk: serialized.includes('"$secret_ref"') && !serialized.includes("CANARY"),
          rendered: String(handle),
          hasValue: "value" in handle,
          hasPresent: "present" in handle,
          logCode,
          uiCode,
          modelCode,
          memoryCode,
        };
      },
    });
    const host = new ScriptedHost({
      secrets: { granted: { "crm/api_key": "CANARY-SECRET-123" } },
      tools: { "crm.sync": { credentialSlots: ["apiKeyRef"], result: { synced: true }, labels: ["pii"] } },
    });
    const h = await startHarness(Agent, host, { input: { text: "x" } });
    try {
      await waitTerminal(h);
      expect(failParams(h)).toBeUndefined();
      expect(terminalOutput(h)).toEqual({
        synced: true,
        serializedOk: true,
        rendered: "[secret:crm/api_key]",
        hasValue: false,
        hasPresent: false,
        logCode: "taint_violation",
        uiCode: "taint_violation",
        modelCode: "taint_violation",
        memoryCode: "taint_violation",
      });
      const secretRes = h.bridge.fromHost.find(
        (m) => typeof m["result"] === "object" && m["result"] !== null && "handle_id" in (m["result"] as Record<string, unknown>),
      ) as Record<string, unknown>;
      const handleId = (secretRes["result"] as Record<string, unknown>)["handle_id"] as string;
      const toolParams = wireParams(wireMessages(h, "tool.call")[0] as Record<string, unknown>);
      expect(toolParams["args"]).toEqual({ apiKeyRef: { $secret_ref: handleId }, id: "7" });
      expect(wireMessages(h, "model.generate")).toHaveLength(0);
      expect(wireMessages(h, "memory.put")).toHaveLength(0);
      expect(wireMessages(h, "ui.render")).toHaveLength(0);
      expect(JSON.stringify(wireMessages(h, "log"))).not.toContain("CANARY");
    } finally {
      await h.stop();
    }

    // Replay: secret.get re-mints (dedupe-exempt), tool.call is recorded.
    host.resetSession();
    const h2 = await startHarness(Agent, host, { kick: "resume" });
    try {
      await waitTerminal(h2);
      expect((terminalOutput(h2) as Record<string, unknown>)["synced"]).toBe(true);
      expect(wireMessages(h2, "tool.call")).toHaveLength(0);
      expect(wireMessages(h2, "secret.get")).toHaveLength(1);
    } finally {
      await h2.stop();
    }
  });

  it("SecretExposureError class is thrown by sink guards (direct)", async () => {
    const ctx = makeDirectContext(async () => ({}));
    const handle = new SecretHandle("handle-1", "crm/api_key");
    expect(() => ctx.ui.markdown(handle as unknown as string)).toThrow(SecretExposureError);
    expect(() => ctx.log("info", "x", { k: handle })).toThrow(SecretExposureError);
    await expect(ctx.memory.user.put("k", handle)).rejects.toBeInstanceOf(SecretExposureError);
    await expect(ctx.model.generate({ tier: "fast", prompt: handle as unknown as string })).rejects.toBeInstanceOf(SecretExposureError);
    expect(JSON.stringify({ k: handle })).toBe('{"k":{"$secret_ref":"handle-1"}}');
    expect(String(handle)).toBe("[secret:crm/api_key]");
  });
});

// ------------------------------------------------------------ direct double: builders + query predicates

type FakeRequest = (method: string, params: Record<string, unknown>, opts?: unknown) => Promise<Record<string, unknown>>;

function makeDirectContext(request: FakeRequest): AgentContextImpl<Record<string, unknown>> {
  const fakeSession = {
    runId: "run-direct",
    attempt: 1,
    request: (method: string, params: Record<string, unknown>, opts?: unknown) => request(method, params, opts),
    notify: async () => undefined,
    registerProducer: () => undefined,
    sendStreamChunk: async () => undefined,
    endProducerStream: async () => undefined,
  };
  return new AgentContextImpl<Record<string, unknown>>({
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
    },
    input: {},
    tiers: ["fast"],
    tools: [],
    grantedCapabilities: [],
    limits: {},
    abortController: new AbortController(),
    historyEvents: [],
    anchorSeedMs: Date.parse("2026-12-09T12:00:00.000Z"),
  });
}

describe("M4 ui builders (schema shapes)", () => {
  it("all 17 builders emit flat catalogue components; invalid inputs rejected", async () => {
    const ctx = makeDirectContext(async () => ({}));
    const ui = ctx.ui;
    expect(ui.markdown("hi", { id: "a" })).toEqual({ id: "a", type: "Markdown", text: "hi" });
    expect(ui.codeBlock("x=1", { language: "ts" })).toEqual({ type: "CodeBlock", code: "x=1", language: "ts" });
    expect(ui.codeDiff("@@ -1 +1 @@")).toEqual({ type: "CodeDiff", diff: "@@ -1 +1 @@" });
    expect(ui.callout("note", { tone: "warning" })).toEqual({ type: "Callout", text: "note", tone: "warning" });
    expect(
      ui.citationList([{ label: "Doc", url: "https://example.com/d", artifactId: "art-1", memoryKey: "notes/a", namespace: "user", stepPath: "fetch#0" }]),
    ).toEqual({
      type: "CitationList",
      items: [{ label: "Doc", url: "https://example.com/d", artifact_id: "art-1", memory_key: "notes/a", namespace: "user", step_path: "fetch#0" }],
    });
    expect(ui.metricCard("N", 3, { unit: "pts" })).toEqual({ type: "MetricCard", label: "N", value: 3, unit: "pts" });
    expect(ui.dataTable(["a"], [["x", 1, true, null]])).toEqual({ type: "DataTable", columns: ["a"], rows: [["x", 1, true, null]] });
    expect(ui.chart("bar", { values: [1, 2] }, { title: "T" })).toEqual({ type: "Chart", chart_type: "bar", data: { values: [1, 2] }, title: "T" });
    expect(ui.keyValueList({ a: 1 })).toEqual({ type: "KeyValueList", items: [{ key: "a", value: 1 }] });
    expect(ui.statusBadge("ok", { tone: "neutral" })).toEqual({ type: "StatusBadge", label: "ok", tone: "neutral" });
    expect(ui.stepTimeline([{ label: "s1", status: "completed", detail: "done" }])).toEqual({
      type: "StepTimeline",
      steps: [{ label: "s1", status: "completed", detail: "done" }],
    });
    expect(ui.progressBar(50, { label: "half" })).toEqual({ type: "ProgressBar", value: 50, label: "half" });
    expect(ui.artifactPreview({ $artifact: "art-9", sha256: "a".repeat(64), bytes: 3 }, { name: "f.txt" })).toEqual({
      type: "ArtifactPreview",
      artifact_id: "art-9",
      name: "f.txt",
    });
    expect(ui.costSummary(123, "usd", { label: "run" })).toEqual({ type: "CostSummary", amount_minor: 123, currency: "USD", label: "run" });
    expect(ui.actionRow([{ id: "go", label: "Go", style: "primary" }])).toEqual({
      type: "ActionRow",
      actions: [{ id: "go", label: "Go", style: "primary" }],
    });
    expect(ui.approvalCard("ap-1", "Send?", { scopes: ["mail.send"] })).toEqual({
      type: "ApprovalCard",
      approval_id: "ap-1",
      prompt: "Send?",
      scopes: ["mail.send"],
    });
    expect(ui.inlineForm("f1", [{ name: "age", label: "Age", type: "number", required: true }])).toEqual({
      type: "InlineForm",
      form_id: "f1",
      fields: [{ name: "age", label: "Age", type: "number", required: true }],
    });
    expect(() => ui.progressBar(101)).toThrow(InvalidArgumentError);
    expect(() => ui.costSummary(1.5, "USD")).toThrow(InvalidArgumentError);
    expect(() => ui.chart("scatter" as never, {})).toThrow(InvalidArgumentError);
    expect(() => ui.markdown("")).not.toThrow(); // empty text is schema-legal (type string, no minLength)
    expect(() => ui.citationList([])).toThrow(InvalidArgumentError);
  });

  it("render rejects secret-labelled components before wire; patch validates fields", async () => {
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    const ctx = makeDirectContext(async (method, params) => {
      sent.push({ method, params });
      return { render_id: "r-1" };
    });
    const evil = { type: "Markdown", text: "x", $secret_ref: "h-1" } as unknown as never;
    await expect(ctx.ui.render(evil)).rejects.toBeInstanceOf(SecretExposureError);
    await expect(ctx.ui.render({ type: "Nope", text: "x" } as never)).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(sent.filter((s) => s.method === "ui.render")).toHaveLength(0);

    await ctx.ui.render(ctx.ui.markdown("hi", { id: "m1" }));
    await expect(ctx.ui.patch("m1", [{ op: "replace", path: "/nope", value: 1 }])).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(ctx.ui.patch("m1", [{ op: "replace", path: "/type", value: "CodeBlock" }])).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(ctx.ui.remove("missing")).rejects.toBeInstanceOf(InvalidArgumentError);
    const ok = await ctx.ui.patch("m1", [{ op: "replace", path: "/text", value: "v2" }]);
    expect(ok.renderId).toBe("r-1");
  });
});

describe("M4 memory query predicates (labelled fake-session double)", () => {
  it("prefix + discovery-label predicates rank deterministically with provenance", async () => {
    interface Rec { key: string; value: unknown; version: string; labels: string[]; memory_labels: Record<string, string> }
    const store = new Map<string, Rec>();
    const evalPred = (pred: Record<string, unknown>, rec: Rec): boolean => {
      const op = String(pred["op"] ?? "");
      const field = String(pred["field"] ?? "");
      const target = (f: string): unknown => {
        if (f === "key") return rec.key;
        if (f.startsWith("label:")) return rec.memory_labels[f.slice("label:".length)];
        if (f === "") return rec.value;
        return isRecordLike(rec.value) ? rec.value[f] : undefined;
      };
      switch (op) {
        case "eq": return JSON.stringify(target(field)) === JSON.stringify(pred["value"]);
        case "prefix": { const t = target(field); return typeof t === "string" && typeof pred["value"] === "string" && t.startsWith(pred["value"] as string); }
        case "contains": { const t = target(field); const s = typeof t === "string" ? t : JSON.stringify(t); return typeof pred["value"] === "string" && s.includes(pred["value"] as string); }
        case "and": return ((pred["args"] as Array<Record<string, unknown>>) ?? []).every((a) => evalPred(a, rec));
        case "or": return ((pred["args"] as Array<Record<string, unknown>>) ?? []).some((a) => evalPred(a, rec));
        case "not": { const args = (pred["args"] as Array<Record<string, unknown>>) ?? []; return args.length > 0 ? !evalPred(args[0] as Record<string, unknown>, rec) : false; }
        default: return false;
      }
    };
    const ctx = makeDirectContext(async (method, params) => {
      if (method === "memory.put") {
        const ns = String(params["namespace"]);
        const key = String(params["key"]);
        const compound = `${ns} ${key}`;
        const existing = store.get(compound);
        const version = String((existing !== undefined ? Number.parseInt(existing.version, 10) : 0) + 1);
        store.set(compound, {
          key,
          value: params["value"] ?? null,
          version,
          labels: Array.isArray(params["labels"]) ? (params["labels"] as string[]) : [],
          memory_labels: isRecordLike(params["memory_labels"]) ? (params["memory_labels"] as Record<string, string>) : {},
        });
        return { key, version };
      }
      if (method === "memory.query") {
        const ns = String(params["namespace"]);
        const pred = params["predicate"] as Record<string, unknown>;
        const items = [...store.entries()]
          .filter(([compound]) => compound.startsWith(`${ns} `))
          .map(([, rec]) => rec)
          .filter((rec) => evalPred(pred, rec))
          .map((rec) => ({ key: rec.key, value: rec.value, version: rec.version, labels: rec.labels, memory_labels: rec.memory_labels }));
        return { items };
      }
      throw new Error(`unexpected fake method ${method}`);
    });

    await ctx.memory.user.put("notes/a", "alpha note", { labels: { kind: "note" } });
    await ctx.memory.user.put("notes/b", "beta other", { labels: { kind: "other" } });
    await ctx.memory.user.put("misc/c", "alpha note", { labels: { kind: "note" } });
    const byPrefixLabels = await ctx.memory.user.query({ prefix: "notes/", labels: { kind: "note" } });
    expect(byPrefixLabels.hits.map((h) => h.key)).toEqual(["notes/a"]);
    expect(byPrefixLabels.hits[0]?.source).toBe("memory:user/notes/a");
    expect(byPrefixLabels.hits[0]?.namespace).toBe("user");
    const all = await ctx.memory.user.query({});
    expect(all.hits.map((h) => h.key)).toEqual(expect.arrayContaining(["misc/c", "notes/a", "notes/b"]));
    expect(all.hits).toHaveLength(3);
  });
});

function isRecordLike(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
