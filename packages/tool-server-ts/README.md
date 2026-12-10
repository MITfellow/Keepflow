# @agentstore/tool-server

Publisher tool-server authoring kit (SDK M5). Define typed tools once,
serve them over the native AgentStore wire or expose them as an MCP
server; wrap third-party MCP servers back into AgentStore tools.

## Trust position (read this first)

Tools defined with this package run in **publisher infrastructure,
outside the agent sandbox**. The sandbox reaches them only through the
Tool Gateway, and the Gateway is the control point: kernel policy,
grants, taint gates, and human approvals all happen gateway-side
(`docs/sdk/06-security-model.md`). This package intentionally grants
nothing:

- `serveToolServer` validates every call's input/output against the
  tool's Zod schemas, enforces deadlines and idempotency, and executes
  handlers. It does **not** decide whether a call should be allowed
  (the optional `authorize` hook is defense-in-depth only).
- Tool outputs are data, not trusted instructions. Declare
  `taintReturns` honestly (`"tainted"` / `"pii"`); MCP-bridged tools
  default to `["tainted"]`.
- A tool server is a standing connection to the publisher's systems:
  declare what it receives, retains, and shares (review policy G-8.1 /
  G-8.2, `docs/policy/store-guidelines.md`). Undisclosed sharing is a
  listing-reject class issue, not a code detail.

## Define and serve a tool

```ts
import { z } from "zod";
import { defineTool, serveToolServer, StdioChannel } from "@agentstore/tool-server";

const sendMail = defineTool({
  name: "mail.send",
  description: "Send one email",
  input: z.object({ to: z.string(), subject: z.string(), body: z.string() }),
  output: z.object({ id: z.string() }),
  risk: "write_reversible",
  idempotency: "idempotent_with_key",
  taintReturns: ["pii"],
  timeoutMs: 10_000,
  // Optional dry-run simulation. Without it, mutating tools are never
  // executed on a dry run (see contract below).
  dryRun: async (_ctx, input) => {
    return { id: `dry:${input.to}` };
  },
  handler: async (ctx, input) => {
    // ctx: { idempotencyKey, deadline (epoch ms), dryRun, signal, labels,
    //        progress(percent?, message?), emitChunk(chunk) }
    return { result: { id: await yourMailer.send(input) }, costMinor: 25 };
  },
});

// stdout is the framing channel: never console.log to it in this process.
serveToolServer([sendMail], StdioChannel.stdio());
```

Handlers may also be async generators: each yielded value is forwarded
as a `tool.chunk` notification (a yielded object with only
`chunk`/`percent`/`message` keys becomes a chunk/progress event), and
the generator's return value is the tool output
(`{result, costMinor?}` wrapper or the bare output).

## Native wire

`serveToolServer(tools, transport, opts?)` takes any `MessageChannel`
(`send` / `messages()` / `close()`):

- `InMemoryChannel` pairs (`createInMemoryChannelPair()`) for tests and
  in-process embedding.
- `StdioChannel` — 4-byte big-endian length-prefixed JSON framing over
  byte streams, byte-layout compatible with ARP framing (bodies are
  `JSON.stringify`, not canonicalized; semantics match: zero-length and
  oversize frames rejected, partial/coalesced tolerated, decoder dead
  after a framing error).

Messages (JSON objects; `type` is also accepted as `kind`/`method`):

| Direction | Shape |
|---|---|
| request | `{type:"tool.call", id, params:{tool_id\|name, args, idempotency_key?, deadline_ms?\|timeout_ms?\|deadline?, labels?, dry_run?}}` |
| request | `{type:"tools.list", id}` → `{type:"tools.list.result", id, tools:[{name, tool_id, risk, idempotency, taintReturns, timeoutMs?, inputSchema, outputSchema}]}` |
| success | `{type:"tool.result", id, tool_id, result, costMinor?, dry_run?, simulated?, replayed?}` |
| error | `{type:"tool.error", id, tool_id?, error:{code, message, fields?:[{path,message}]}}` with `code` ∈ `tool_failed \| not_found \| permission_denied \| invalid_argument \| deadline_exceeded \| internal_error` |
| notify | `{type:"tool.progress", id:callId, tool_id, percent?, message?}` / `{type:"tool.chunk", id:callId, tool_id, chunk}` |

`deadline_ms`/`timeout_ms` are relative budgets from receipt;
`deadline` is an absolute epoch/ISO deadline. The effective deadline is
the minimum of the caller's budget, the tool's `timeoutMs`, and the
server default. On expiry the handler's `AbortSignal` fires and the
call fails `deadline_exceeded` even if the handler ignores the signal
(cooperative handlers should stop on `ctx.signal`).

Use `createToolServerClient(channel)` for a scripted client
(`listTools()`, `callTool(name, args, opts)` with `onProgress` /
`onChunk` callbacks).

## Idempotency contract

Tiers match `defineToolRef` in `@agentstore/agent`:

- **`idempotent_with_key`** — `idempotency_key` is required; a repeated
  `(tool, key)` returns the stored result without re-executing
  (concurrent duplicates share the in-flight execution). Missing key →
  `invalid_argument`.
- **`idempotent`** — same replay semantics when a key is supplied;
  without a key the call executes and is not stored.
- **`non_idempotent`** — executes every time. Each execution increments
  the `nonIdempotentExecutions` / `warnings.non_idempotent_execution`
  counters exposed by `handle.stats()` — retries of these tools are
  visible, never silent.

Keys are scoped by `(tool_name, key, args_fingerprint)` inside an
`IdempotencyStore` (port: `get(key)` / `set(key, {result, costMinor?})`).
`InMemoryIdempotencyStore` (TTL + LRU cap) is for tests/local use;
production should supply a durable store. Reusing a key with different
arguments executes again (the args fingerprint differs); tenant/run
scoping remains the Gateway's job. Only successful, non-dry-run outcomes
are stored.

## Dry-run contract

With `dry_run: true` the server **never mutates through the main
handler** unless the tool says it may:

1. Tool declares `dryRun` (handler, or `{simulate: handler}`) → that
   handler runs; result is `dryRun: true` (`simulated: true` only for
   the `{simulate}` form).
2. No `dryRun`, tool `risk: "read"` → the main handler executes (a read
   is its own dry run).
3. Otherwise → `{dry_run: true, simulated: true}` is returned and the
   handler does not run.

Dry runs bypass the idempotency store entirely.

## MCP bridge

Wrap an existing MCP server (spawned over stdio, hand-rolled JSON-RPC /
NDJSON — no MCP SDK dependency):

```ts
import { wrapStdioMcpServer } from "@agentstore/tool-server";

const bridge = await wrapStdioMcpServer("npx", ["-y", "some-mcp-server"], ["tool_a"]);
// bridge is the ToolDef[] array, augmented: .tools, .rawTools, .serverInfo,
// .callTool(name, args, opts), .request(method, params), .close()
serveToolServer(bridge.tools, transport);
await bridge.close(); // SIGTERM, then SIGKILL after 1s; child never outlives this silently
```

Mapped tools are named `mcp.<server>.<tool>`, are
`idempotent_with_key` (the key is forwarded in `tools/call` `_meta`),
default `taintReturns: ["tainted"]`, and take their risk from the MCP
`readOnlyHint` annotation when present (else `write_irreversible`, or
`defaultRisk`). Their declared MCP `inputSchema` is carried through as
a JSON-Schema passthrough; `tools/call` forwards
`notifications/progress` and honors caller abort via
`notifications/cancelled`.

Expose AgentStore tools to MCP clients instead:

```ts
import { exposeAsMcp } from "@agentstore/tool-server";

const handle = exposeAsMcp([sendMail], { name: "my-tools" }); // stdio MCP server
// handle.done, handle.close(), handle.stats(), handle.mcpTools()
```

## Security notes

- Every input is Zod-validated at this boundary before the handler
  runs; every output is validated before it is returned or stored.
  Validation failures are `invalid_argument` (input, with per-field
  `path`/`message`) or `tool_failed` (output) — the handler/output
  never leak through as a success.
- Unknown tools answer `not_found`; the optional `authorize` hook can
  answer `permission_denied`. Neither replaces Gateway policy.
- Handlers run with the publisher process's own privileges and
  credentials. Scope tokens narrowly, keep secrets out of args/logs/
  results, and treat all caller input as untrusted.
- Streaming notifications are ordered per call but a replayed
  idempotent result carries no chunks (the first call already sent
  them).
- The in-memory idempotency store and `authorize` hook are local-test
  grade. Production deployments need a durable store and Gateway
  mediation; do not expose `StdioChannel` directly to untrusted
  networks (it is a local pipe protocol, not a network protocol).

## Development

```sh
pnpm install
pnpm --filter @agentstore/tool-server typecheck
pnpm --filter @agentstore/tool-server test
```

Tests use in-memory channels plus spawned fixture subprocesses
(`test/fixtures/`, via the workspace `tsx`); every child process is
killed in `afterAll`/test teardown.
