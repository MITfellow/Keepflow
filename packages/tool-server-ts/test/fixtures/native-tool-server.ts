/**
 * Fixture native tool server for the StdioChannel subprocess smoke test:
 * AgentStore length-prefixed framing over this process's stdio. Spawned
 * by channel.test.ts through tsx; killed by the test in afterAll.
 */
import { z } from "zod";
import { defineTool, serveToolServer, StdioChannel } from "../../src/index.js";

const echo = defineTool({
  name: "native.echo",
  description: "Echo the provided text back",
  input: z.object({ text: z.string() }),
  output: z.object({ echoed: z.string() }),
  risk: "read",
  idempotency: "idempotent",
  handler: async (_ctx, input) => ({ echoed: input.text }),
});

serveToolServer([echo], StdioChannel.stdio());
