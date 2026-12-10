/**
 * Fixture MCP server for subprocess tests: one read tool exposed over
 * stdio MCP via exposeAsMcp. Spawned by mcp.test.ts through tsx; killed
 * by the bridge close() in afterAll. Never logs to stdout (protocol).
 */
import { z } from "zod";
import { defineTool, exposeAsMcp } from "../../src/index.js";

const echo = defineTool({
  name: "echo",
  description: "Echo the provided text back",
  input: z.object({ text: z.string() }),
  output: z.object({ echoed: z.string() }),
  risk: "read",
  idempotency: "idempotent",
  handler: async (_ctx, input) => ({ echoed: input.text }),
});

void exposeAsMcp([echo], { name: "echo-fixture", version: "0.0.0-test" });
