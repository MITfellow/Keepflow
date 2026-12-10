/**
 * Gateway conformance harness (SDK M5): a scripted client over an
 * InMemoryChannel exercising every tier, idempotent replay, dry-run
 * no-execute proof, validation fields, unknown tool, deadline abort,
 * and streaming progress order.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createInMemoryChannelPair,
  createToolServerClient,
  defineTool,
  serveToolServer,
  ToolServerError,
  toolResult,
  type AnyToolDef,
  type ToolHandlerContext,
  type ToolServerClient,
  type ToolServerHandle,
} from "../src/index.js";

function sleepSignal(ctx: ToolHandlerContext, ms: number, onAbort: () => void): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => resolve(), ms);
    ctx.signal.addEventListener(
      "abort",
      () => {
        onAbort();
        clearTimeout(timer);
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      },
      { once: true },
    );
  });
}

interface Counters {
  add: number;
  send: number;
  sendDry: number;
  seal: number;
  purge: number;
  adminPurge: number;
  badOut: number;
  slow: number;
  slowAborted: boolean;
  lastCtx?: { labels: readonly string[]; key: string | null; deadline: number | null; dryRun: boolean };
}

interface Setup {
  client: ToolServerClient;
  server: ToolServerHandle;
  counters: Counters;
}

function makeTools(counters: Counters): AnyToolDef[] {
  const add = defineTool({
    name: "calc.add",
    input: z.strictObject({ a: z.number(), b: z.number() }),
    output: z.object({ sum: z.number() }),
    risk: "read",
    idempotency: "idempotent",
    handler: async (_ctx, input) => {
      counters.add += 1;
      return { sum: input.a + input.b };
    },
  });

  const send = defineTool({
    name: "mail.send",
    input: z.object({ to: z.string(), subject: z.string() }),
    output: z.object({ id: z.string(), to: z.string() }),
    risk: "write_reversible",
    idempotency: "idempotent_with_key",
    taintReturns: ["pii"],
    dryRun: {
      simulate: async (_ctx, input) => {
        counters.sendDry += 1;
        return { id: "simulated", to: input.to };
      },
    },
    handler: async (_ctx, input) => {
      counters.send += 1;
      return { id: `msg-${counters.send}`, to: input.to };
    },
  });

  const seal = defineTool({
    name: "audit.seal",
    input: z.object({}),
    output: z.object({ seq: z.number() }),
    risk: "write_irreversible",
    idempotency: "non_idempotent",
    taintReturns: ["tainted"],
    handler: async () => {
      counters.seal += 1;
      return { seq: counters.seal };
    },
  });

  const purge = defineTool({
    name: "data.purge",
    input: z.object({ scope: z.string() }),
    output: z.object({ purged: z.string() }),
    risk: "destructive",
    idempotency: "non_idempotent",
    handler: async (_ctx, input) => {
      counters.purge += 1;
      return { purged: input.scope };
    },
  });

  const adminPurge = defineTool({
    name: "admin.purge",
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
    risk: "destructive",
    idempotency: "non_idempotent",
    handler: async () => {
      counters.adminPurge += 1;
      return { ok: true };
    },
  });

  const stream = defineTool({
    name: "report.stream",
    input: z.object({ topic: z.string() }),
    output: z.object({ text: z.string() }),
    risk: "read",
    idempotency: "idempotent",
    handler: async function* (ctx) {
      ctx.progress(5, "starting");
      yield { percent: 10, message: "early" };
      yield "chunk-a";
      yield { chunk: "chunk-b" };
      ctx.progress(90, "finishing");
      return toolResult({ text: "done" }, 7);
    },
  });

  const slow = defineTool({
    name: "slow.wait",
    input: z.object({ ms: z.number() }),
    output: z.object({ done: z.boolean() }),
    risk: "read",
    idempotency: "idempotent",
    handler: async (ctx, input) => {
      counters.slow += 1;
      await sleepSignal(ctx, input.ms, () => {
        counters.slowAborted = true;
      });
      return { done: true };
    },
  });

  const slowTimed = defineTool({
    name: "slow.timed",
    input: z.object({ ms: z.number() }),
    output: z.object({ done: z.boolean() }),
    risk: "read",
    idempotency: "idempotent",
    timeoutMs: 40,
    handler: async (ctx, input) => {
      counters.slow += 1;
      await sleepSignal(ctx, input.ms, () => {
        counters.slowAborted = true;
      });
      return { done: true };
    },
  });

  const badOut = defineTool({
    name: "bad.output",
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
    risk: "read",
    idempotency: "idempotent",
    handler: async () => {
      counters.badOut += 1;
      // Deliberately invalid output shape (runtime cast: the point is that
      // the engine rejects it against the declared output schema).
      return { nope: 1 } as unknown as { ok: boolean };
    },
  });

  const ctxEcho = defineTool({
    name: "ctx.echo",
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
    risk: "read",
    idempotency: "idempotent",
    handler: async (ctx) => {
      counters.lastCtx = { labels: ctx.labels, key: ctx.idempotencyKey, deadline: ctx.deadlineMs, dryRun: ctx.dryRun };
      return { ok: true };
    },
  });

  return [add, send, seal, purge, adminPurge, stream, slow, slowTimed, badOut, ctxEcho];
}

function setup(): Setup {
  const counters: Counters = {
    add: 0,
    send: 0,
    sendDry: 0,
    seal: 0,
    purge: 0,
    adminPurge: 0,
    badOut: 0,
    slow: 0,
    slowAborted: false,
  };
  const [clientChannel, serverChannel] = createInMemoryChannelPair();
  const server = serveToolServer(makeTools(counters), serverChannel, {
    authorize: (info) => info.toolName !== "admin.purge",
  });
  const client = createToolServerClient(clientChannel);
  return { client, server, counters };
}

describe("tool-server conformance (in-memory channel)", () => {
  let s: Setup;

  beforeEach(() => {
    s = setup();
  });

  afterEach(async () => {
    await s.client.close();
    await s.server.close();
  });

  it("tools.list returns risk/idempotency/taint metadata for every tool", async () => {
    const tools = await s.client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("calc.add")).toMatchObject({ risk: "read", idempotency: "idempotent" });
    expect(byName.get("mail.send")).toMatchObject({
      risk: "write_reversible",
      idempotency: "idempotent_with_key",
      taintReturns: ["pii"],
    });
    expect(byName.get("audit.seal")).toMatchObject({ risk: "write_irreversible", idempotency: "non_idempotent", taintReturns: ["tainted"] });
    expect(byName.get("data.purge")).toMatchObject({ risk: "destructive" });
    expect(byName.get("calc.add")?.inputSchema).toMatchObject({ type: "object" });
    expect(byName.get("slow.timed")?.timeoutMs).toBe(40);
  });

  it("calls an idempotent read tool", async () => {
    const env = await s.client.callTool("calc.add", { a: 2, b: 3 });
    expect(env.result).toEqual({ sum: 5 });
    expect(s.counters.add).toBe(1);
  });

  it("idempotent replay: same key returns stored result without re-executing (handler count 1)", async () => {
    const first = await s.client.callTool("mail.send", { to: "a@example.com", subject: "hi" }, { idempotencyKey: "order-1" });
    const second = await s.client.callTool("mail.send", { to: "a@example.com", subject: "hi" }, { idempotencyKey: "order-1" });
    expect(first.result).toEqual({ id: "msg-1", to: "a@example.com" });
    expect(second.result).toEqual(first.result);
    expect(second.replayed).toBe(true);
    expect(s.counters.send).toBe(1);

    // A different key is a new execution.
    const third = await s.client.callTool("mail.send", { to: "a@example.com", subject: "hi" }, { idempotencyKey: "order-2" });
    expect(third.result).toEqual({ id: "msg-2", to: "a@example.com" });
    expect(s.counters.send).toBe(2);

    // The key is scoped by (tool_name, key): the same key on another
    // idempotent tool does not collide.
    const addEnv = await s.client.callTool("calc.add", { a: 1, b: 1 }, { idempotencyKey: "order-1" });
    expect(addEnv.result).toEqual({ sum: 2 });
    expect(s.counters.add).toBe(1);

    // L-6: same key + different arguments executes (no wrong replay);
    // same key + same arguments in different key order still replays.
    const other = await s.client.callTool("mail.send", { to: "b@example.com", subject: "hi" }, { idempotencyKey: "order-1" });
    expect(other.replayed).toBe(false);
    expect(other.result).toEqual({ id: "msg-3", to: "b@example.com" });
    expect(s.counters.send).toBe(3);
    const reordered = await s.client.callTool("mail.send", { subject: "hi", to: "a@example.com" }, { idempotencyKey: "order-1" });
    expect(reordered.replayed).toBe(true);
    expect(s.counters.send).toBe(3);
  });

  it("idempotent (unkeyed tier) replays when a key is supplied", async () => {
    const first = await s.client.callTool("calc.add", { a: 4, b: 5 }, { idempotencyKey: "add-1" });
    const second = await s.client.callTool("calc.add", { a: 4, b: 5 }, { idempotencyKey: "add-1" });
    expect(second.result).toEqual(first.result);
    expect(second.replayed).toBe(true);
    expect(s.counters.add).toBe(1);
  });

  it("idempotent_with_key without a key fails invalid_argument before execution", async () => {
    await expect(s.client.callTool("mail.send", { to: "a@example.com", subject: "hi" })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(s.counters.send).toBe(0);
  });

  it("non_idempotent executes every time and records the warning counter", async () => {
    const first = await s.client.callTool("audit.seal", {});
    const second = await s.client.callTool("audit.seal", {});
    expect(first.result).toEqual({ seq: 1 });
    expect(second.result).toEqual({ seq: 2 });
    expect(s.counters.seal).toBe(2);
    const stats = s.server.stats();
    expect(stats.nonIdempotentExecutions).toBe(2);
    expect(stats.warnings.non_idempotent_execution).toBe(2);
    expect(stats.perTool["audit.seal"]?.nonIdempotentExecutions).toBe(2);
  });

  it("dry-run with a simulate handler never executes the main handler", async () => {
    const env = await s.client.callTool("mail.send", { to: "a@example.com", subject: "hi" }, { dryRun: true });
    expect(env.result).toEqual({ id: "simulated", to: "a@example.com" });
    expect(env.dryRun).toBe(true);
    expect(env.simulated).toBe(true);
    expect(s.counters.send).toBe(0);
    expect(s.counters.sendDry).toBe(1);
  });

  it("dry-run on a mutating tool without a dry handler simulates WITHOUT executing", async () => {
    const env = await s.client.callTool("data.purge", { scope: "all" }, { dryRun: true });
    expect(env.result).toEqual({ dry_run: true, simulated: true });
    expect(env.dryRun).toBe(true);
    expect(env.simulated).toBe(true);
    expect(s.counters.purge).toBe(0);
  });

  it("dry-run on a read tool executes (reads are the dry run)", async () => {
    const env = await s.client.callTool("calc.add", { a: 1, b: 2 }, { dryRun: true });
    expect(env.result).toEqual({ sum: 3 });
    expect(env.dryRun).toBe(true);
    expect(env.simulated).toBe(false);
    expect(s.counters.add).toBe(1);
  });

  it("validation errors carry field paths and the handler never runs", async () => {
    let caught: unknown;
    try {
      await s.client.callTool("calc.add", { a: "not-a-number" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ToolServerError);
    const toolErr = caught as ToolServerError;
    expect(toolErr.code).toBe("invalid_argument");
    const paths = (toolErr.fields ?? []).map((f) => f.path);
    expect(paths).toContain("a");
    expect(paths).toContain("b");
    expect(s.counters.add).toBe(0);

    // Extra field against a strict object schema also fails before execution.
    await expect(s.client.callTool("calc.add", { a: 1, b: 2, extra: 3 })).rejects.toMatchObject({ code: "invalid_argument" });
    expect(s.counters.add).toBe(0);
  });

  it("unknown tool answers not_found", async () => {
    await expect(s.client.callTool("nope.missing", {})).rejects.toMatchObject({ code: "not_found" });
  });

  it("authorize denial answers permission_denied before execution", async () => {
    await expect(s.client.callTool("admin.purge", {})).rejects.toMatchObject({ code: "permission_denied" });
    expect(s.counters.adminPurge).toBe(0);
  });

  it("caller deadline aborts a slow handler via signal and answers deadline_exceeded", async () => {
    await expect(s.client.callTool("slow.wait", { ms: 5000 }, { deadlineMs: 50 })).rejects.toMatchObject({
      code: "deadline_exceeded",
    });
    expect(s.counters.slow).toBe(1);
    expect(s.counters.slowAborted).toBe(true);
  });

  it("tool timeoutMs bounds execution even without a caller deadline", async () => {
    await expect(s.client.callTool("slow.timed", { ms: 5000 })).rejects.toMatchObject({ code: "deadline_exceeded" });
    expect(s.counters.slowAborted).toBe(true);
  });

  it("an already-passed deadline fails without executing", async () => {
    await expect(s.client.callTool("calc.add", { a: 1, b: 1 }, { deadline: Date.now() - 1000 })).rejects.toMatchObject({
      code: "deadline_exceeded",
    });
    expect(s.counters.add).toBe(0);
  });

  it("streaming generator: progress/chunk notifications arrive in order before the result", async () => {
    const events: string[] = [];
    const env = await s.client.callTool(
      "report.stream",
      { topic: "q3" },
      {
        onProgress: (evt) => {
          events.push(`progress:${evt.percent ?? "-"}:${evt.message ?? ""}`);
        },
        onChunk: (chunk) => {
          events.push(`chunk:${String(chunk)}`);
        },
      },
    );
    expect(env.result).toEqual({ text: "done" });
    expect(env.costMinor).toBe(7);
    expect(events).toEqual(["progress:5:starting", "progress:10:early", "chunk:chunk-a", "chunk:chunk-b", "progress:90:finishing"]);
  });

  it("invalid handler output fails tool_failed against the output schema", async () => {
    await expect(s.client.callTool("bad.output", {})).rejects.toMatchObject({ code: "tool_failed" });
    expect(s.counters.badOut).toBe(1);
  });

  it("handler context carries labels, idempotency key, deadline and dryRun=false", async () => {
    await s.client.callTool("ctx.echo", {}, { idempotencyKey: "ctx-1", labels: ["pii"], deadlineMs: 5000 });
    expect(s.counters.lastCtx?.labels).toEqual(["pii"]);
    expect(s.counters.lastCtx?.key).toBe("ctx-1");
    expect(s.counters.lastCtx?.dryRun).toBe(false);
    expect(s.counters.lastCtx?.deadline).toBeGreaterThan(Date.now());
  });
});

describe("defineTool / registry validation", () => {
  it("rejects an empty name and duplicate registry names", async () => {
    expect(() =>
      defineTool({
        name: " ",
        input: z.object({}),
        output: z.object({}),
        risk: "read",
        idempotency: "idempotent",
        handler: async () => ({}),
      }),
    ).toThrow(TypeError);

    const tool = defineTool({
      name: "dup.tool",
      input: z.object({}),
      output: z.object({}),
      risk: "read",
      idempotency: "idempotent",
      handler: async () => ({}),
    });
    const [a] = createInMemoryChannelPair();
    expect(() => serveToolServer([tool, tool], a)).toThrow(/duplicate/);
    await a.close();
  });
});
