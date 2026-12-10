# agentstore-tool-server

Tool-server authoring kit for AgentStore tools: register typed tools,
validate every call at the framework boundary, honour idempotency tiers,
deadlines and dry-run previews, and serve them over stdio or MCP.
Stdlib-only Python `>=3.11,<3.12` (mirrors `packages/sdk-py`); no
third-party dependencies, no installs needed for local tests
(`src/` is put on `sys.path` by the tests).

```python
import asyncio
from agentstore_tool_server import ToolServer, define_tool

async def echo(ctx, args):
    ctx.progress("seen")
    return {"echo": args["text"]}

tool = define_tool(
    name="echo",
    input={"type": "object",
           "properties": {"text": {"type": "string"}},
           "required": ["text"]},
    risk="read",
    idempotency="idempotent",
    handler=echo,
)

async def main() -> None:
    server = ToolServer([tool])
    print(await server.call({
        "tool_id": "echo", "args": {"text": "hi"},
        "idempotency_key": "k1", "deadline_ms": 5000,
    }))

asyncio.run(main())
```

Subprocess tool server (NDJSON lines: one dispatch request per line,
one result/error dict per line):

```python
from agentstore_tool_server import serve_stdio
serve_stdio([tool])
```

MCP server (JSON-RPC NDJSON: `initialize`, `tools/list`, `tools/call`):

```python
from agentstore_tool_server import serve_mcp_stdio
serve_mcp_stdio([tool])
```

MCP client bridge (spawn an external MCP server, expose its tools as
`ToolDef`s named `mcp.<server>.<tool>`):

```python
from agentstore_tool_server import McpClientBridge, ToolServer

bridge = McpClientBridge([sys.executable, "-m", "some_mcp_server"],
                         server_name="fs")
defs = await bridge.list_tool_defs()   # idempotent_with_key, tainted
server = ToolServer(defs)
await server.call({"tool_id": "mcp.fs.read_file",
                   "args": {"path": "x"}, "idempotency_key": "k1"})
await bridge.close()
```

## Semantics

- **Handlers** are `async (ctx, args_dict) -> dict`. `ctx` carries
  `idempotency_key`, `deadline` (absolute epoch milliseconds or None;
  `deadline_ms` is an alias), `timeout_ms`, `dry_run`, `labels`, and
  `progress(message)` (ordered;
  also surfaced via the server `on_progress(tool_id, message)` callback
  and the envelope's `progress` list).
- **Validation (light)** runs before any handler: `args` must be an
  object; dataclass `input` specs require their no-default fields;
  dict-schema specs honour `required` and
  `additionalProperties: false`. No coercion or output validation.
- **Idempotency tiers**: `idempotent` (replays a cached success when a
  key is supplied), `idempotent_with_key` (key required), and
  `non_idempotent` (always executes; counted in `server.stats()`).
  The store is in-memory with a TTL judged by an injectable clock.
- **Dry-run**: the tool's `dry_run` handler if given, else a `read`-risk
  tool executes for real (with `ctx.dry_run`), else a simulated
  `{"dry_run": true}` stub. Dry-run never touches the idempotency store.
- **Deadlines**: the minimum of the tool `timeout_ms`, the request
  relative `deadline_ms`, and any request absolute `deadline`
  (epoch-ms/ISO), enforced with `asyncio.wait_for` (handler task is
  cancelled; typed `deadline_exceeded`, retryable). Sync handlers run
  inline and cannot be timed out mid-call.
- **Errors** are dicts, never raised across dispatch:
  `invalid_request`, `not_found`, `validation_error`,
  `idempotency_key_required`, `deadline_exceeded`, `tool_failed`.

## Limits (honest scope)

- In-memory only: no persistence, no multi-process/multi-host dedupe,
  no in-flight duplicate suppression for concurrent same-key calls.
- Stdio progress is embedded in the response envelope, not streamed as
  separate lines (one request line → one response line).
- MCP is the minimal `initialize`/`ping`/`tools/list`/`tools/call`
  subset above; no sampling, roots, resources, prompts, or streaming.
- No authz/taint enforcement here: `risk`, `labels` and `taint_returns`
  are declarations the host kernel consumes; this package only routes
  and records them. This is not a sandbox.
