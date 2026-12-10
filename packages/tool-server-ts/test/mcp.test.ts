import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createInMemoryChannelPair,
  createToolServerClient,
  defineTool,
  exposeAsMcp,
  wrapStdioMcpServer,
  type McpToolBundle,
} from "../src/index.js";
import { fixturePath, tsxCommand } from "./tsx-fixture.js";

function nextLine(lines: string[], waiters: Array<(v: string) => void>): Promise<string> {
  const existing = lines.shift();
  if (existing !== undefined) return Promise.resolve(existing);
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for NDJSON line")), 5000);
    waiters.push((v) => {
      clearTimeout(timer);
      resolve(v);
    });
  });
}

describe("exposeAsMcp (in-process, NDJSON over streams)", () => {
  it("answers initialize / tools/list / tools/call and isError for unknown tools", async () => {
    const echo = defineTool({
      name: "echo",
      description: "Echo text",
      input: z.object({ text: z.string() }),
      output: z.object({ echoed: z.string() }),
      risk: "read",
      idempotency: "idempotent",
      handler: async (_ctx, input) => ({ echoed: input.text }),
    });
    const toServer = new PassThrough();
    const fromServer = new PassThrough();
    const handle = exposeAsMcp([echo], { input: toServer, output: fromServer, name: "manual-fixture" });
    const lines: string[] = [];
    const waiters: Array<(v: string) => void> = [];
    const rl = createInterface({ input: fromServer, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter(line);
      else lines.push(line);
    });
    const rpc = async (obj: Record<string, unknown>): Promise<Record<string, unknown>> => {
      toServer.write(`${JSON.stringify(obj)}\n`);
      return JSON.parse(await nextLine(lines, waiters)) as Record<string, unknown>;
    };
    try {
      const init = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      });
      expect(init["result"]).toMatchObject({ serverInfo: { name: "manual-fixture" }, protocolVersion: "2024-11-05" });

      const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const toolsRaw = (list["result"] as { tools: Array<Record<string, unknown>> }).tools;
      expect(toolsRaw).toHaveLength(1);
      expect(toolsRaw[0]).toMatchObject({ name: "echo", annotations: { readOnlyHint: true, idempotentHint: true } });
      expect(toolsRaw[0]?.["inputSchema"]).toMatchObject({ type: "object", properties: { text: { type: "string" } } });

      const call = await rpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "echo", arguments: { text: "hello-mcp" } },
      });
      const callResult = call["result"] as { structuredContent?: unknown; isError?: boolean };
      expect(callResult.isError).toBe(false);
      expect(callResult.structuredContent).toEqual({ echoed: "hello-mcp" });

      const missing = await rpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "nope", arguments: {} },
      });
      const missingResult = missing["result"] as { isError?: boolean; content?: Array<{ text?: string }> };
      expect(missingResult.isError).toBe(true);
      expect(missingResult.content?.[0]?.text).toContain("not_found");
    } finally {
      rl.close();
      await handle.close();
    }
  });
});

describe("wrapStdioMcpServer (spawned fixture)", () => {
  let bridge: McpToolBundle | undefined;

  afterAll(async () => {
    await bridge?.close();
  });

  it("maps fixture tools to ToolDefs and calls through serveToolServer", async () => {
    const { command, args } = tsxCommand();
    bridge = await wrapStdioMcpServer(command, [...args, fixturePath("mcp-echo-server.ts")], undefined, { timeoutMs: 15000 });
    try {
      expect(bridge.serverInfo?.name).toBe("echo-fixture");
      expect(bridge.map((t) => t.name)).toEqual(["mcp.echo-fixture.echo"]);
      expect(bridge.tools).toHaveLength(1);
      expect(bridge.tools[0]).toMatchObject({
        risk: "read",
        idempotency: "idempotent_with_key",
        taintReturns: ["tainted"],
      });
      expect(bridge.tools[0]?.inputSchema).toMatchObject({ type: "object", properties: { text: { type: "string" } } });

      // Direct bridge call (original MCP name).
      await expect(bridge.callTool("echo", { text: "direct" })).resolves.toEqual({ echoed: "direct" });

      // Through the native wire: AgentStore tools served from the bridge.
      const [clientChannel, serverChannel] = createInMemoryChannelPair();
      const { serveToolServer } = await import("../src/index.js");
      const server = serveToolServer(bridge.tools, serverChannel);
      const client = createToolServerClient(clientChannel);
      try {
        const env = await client.callTool("mcp.echo-fixture.echo", { text: "via-bridge" }, { idempotencyKey: "bridge-1" });
        expect(env.result).toEqual({ echoed: "via-bridge" });
        expect(env.taintReturns).toEqual(["tainted"]);
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      await bridge.close();
    }
    expect(bridge.closed).toBe(true);
    await expect(bridge.callTool("echo", { text: "after-close" })).rejects.toMatchObject({ code: "tool_failed" });
  }, 30000);

  it("toolsFilter excludes non-matching tools", async () => {
    const { command, args } = tsxCommand();
    const filtered = await wrapStdioMcpServer(command, [...args, fixturePath("mcp-echo-server.ts")], ["no-such-tool"], {
      timeoutMs: 15000,
    });
    try {
      expect(filtered.tools).toHaveLength(0);
      expect(filtered.rawTools.map((t) => t.name)).toEqual(["echo"]);
    } finally {
      await filtered.close();
    }
  }, 30000);
});
