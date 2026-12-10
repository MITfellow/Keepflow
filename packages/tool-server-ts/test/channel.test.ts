import { spawn, type ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createInMemoryChannelPair,
  createToolServerClient,
  defineTool,
  encodeLengthPrefixedFrame,
  LengthPrefixedDecoder,
  serveToolServer,
  StdioChannel,
} from "../src/index.js";
import { fixturePath, tsxCommand } from "./tsx-fixture.js";

const echoTool = defineTool({
  name: "native.echo",
  input: z.object({ text: z.string() }),
  output: z.object({ echoed: z.string() }),
  risk: "read",
  idempotency: "idempotent",
  handler: async (_ctx, input) => ({ echoed: input.text }),
});

describe("length-prefixed framing", () => {
  it("tolerates split/coalesced chunks and round-trips values", () => {
    const frame1 = encodeLengthPrefixedFrame({ type: "tool.call", id: 1 });
    const frame2 = encodeLengthPrefixedFrame({ type: "tool.result", result: [1, 2, 3] });
    const wire = new Uint8Array(frame1.length + frame2.length);
    wire.set(frame1, 0);
    wire.set(frame2, frame1.length);

    const decoder = new LengthPrefixedDecoder();
    const decoded: unknown[] = [];
    for (let i = 0; i < wire.length; i += 1) {
      decoded.push(...decoder.push(wire.subarray(i, i + 1)));
    }
    decoder.finish();
    expect(decoded).toEqual([
      { type: "tool.call", id: 1 },
      { type: "tool.result", result: [1, 2, 3] },
    ]);
  });

  it("rejects zero-length and oversize frames, then stays dead", () => {
    const zero = new LengthPrefixedDecoder();
    expect(() => zero.push(new Uint8Array([0, 0, 0, 0]))).toThrow(/zero-length/);
    expect(() => zero.push(new Uint8Array([1]))).toThrow(/dead/);

    const oversize = new LengthPrefixedDecoder(8);
    expect(() => oversize.push(new Uint8Array([0, 0, 0, 100]))).toThrow(/exceeds/);

    const truncated = new LengthPrefixedDecoder();
    truncated.push(new Uint8Array([0, 0]));
    expect(() => truncated.finish()).toThrow(/truncated/);
  });

  it("rejects encoding an oversize body", () => {
    expect(() => encodeLengthPrefixedFrame({ big: "x".repeat(64) }, 8)).toThrow(/exceeds/);
  });
});

describe("InMemoryChannel pair", () => {
  it("delivers cloned messages both ways and ends iteration on close", async () => {
    const [a, b] = createInMemoryChannelPair();
    const sent = { nested: { v: 1 } };
    a.send(sent);
    sent.nested.v = 99; // clone-on-send: receiver must not observe this
    const itB = b[Symbol.asyncIterator]();
    const first = await itB.next();
    expect(first.done).toBe(false);
    expect(first.value).toEqual({ nested: { v: 1 } });

    b.send({ reply: true });
    const itA = a[Symbol.asyncIterator]();
    expect((await itA.next()).value).toEqual({ reply: true });

    a.close();
    expect((await itB.next()).done).toBe(true);
    await b.close();
  });
});

describe("StdioChannel over stream pair", () => {
  it("serves a tool call over length-prefixed framing", async () => {
    const aToB = new PassThrough();
    const bToA = new PassThrough();
    const serverChannel = new StdioChannel({ input: aToB, output: bToA });
    const clientChannel = new StdioChannel({ input: bToA, output: aToB });
    const server = serveToolServer([echoTool], serverChannel);
    const client = createToolServerClient(clientChannel);
    try {
      const env = await client.callTool("native.echo", { text: "framed" });
      expect(env.result).toEqual({ echoed: "framed" });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("StdioChannel subprocess smoke (native fixture server)", () => {
  let child: ChildProcess | undefined;

  afterAll(async () => {
    if (child !== undefined && child.exitCode === null) {
      child.kill("SIGKILL");
    }
  });

  it("calls a tool in a spawned tsx fixture process", async () => {
    const { command, args } = tsxCommand();
    child = spawn(command, [...args, fixturePath("native-tool-server.ts")], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (child.stdin === null || child.stdout === null) throw new Error("fixture child missing stdio pipes");
    const channel = new StdioChannel({ input: child.stdout, output: child.stdin });
    const client = createToolServerClient(channel);
    try {
      const env = await client.callTool("native.echo", { text: "over-process-stdio" });
      expect(env.result).toEqual({ echoed: "over-process-stdio" });
    } finally {
      await client.close();
      child.kill("SIGTERM");
      await Promise.race([
        new Promise<void>((resolve) => {
          child?.once("exit", () => resolve());
        }),
        new Promise<void>((resolve) => {
          setTimeout(resolve, 2000);
        }),
      ]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  }, 30000);
});
