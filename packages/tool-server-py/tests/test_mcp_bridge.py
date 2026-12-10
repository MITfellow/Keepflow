"""MCP client bridge test: spawn our MCP stdio server, list + call, kill child."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from agentstore_tool_server import McpClientBridge, ToolServer

SRC = str(Path(__file__).resolve().parents[1] / "src")

SERVER_SCRIPT = """
import sys
sys.path.insert(0, {src!r})
from agentstore_tool_server import define_tool, serve_mcp_stdio

async def echo(ctx, args):
    return {{"echo": args.get("text")}}

async def boom(ctx, args):
    raise RuntimeError("external exploded")

serve_mcp_stdio([
    define_tool(name="echo", risk="read", input={{
        "type": "object",
        "properties": {{"text": {{"type": "string"}}}},
        "required": ["text"],
    }}, handler=echo),
    define_tool(name="boom", risk="write", handler=boom),
])
"""


class McpClientBridgeTests(unittest.IsolatedAsyncioTestCase):
    async def test_list_defs_and_dispatch_through_tool_server(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / "mcp_server.py"
            script.write_text(SERVER_SCRIPT.format(src=SRC), encoding="utf-8")
            bridge = McpClientBridge(
                [sys.executable, str(script)], server_name="test", timeout_s=20.0
            )
            try:
                defs = await bridge.list_tool_defs()
                by_name = {d.name: d for d in defs}
                self.assertEqual(
                    sorted(by_name), ["mcp.test.boom", "mcp.test.echo"]
                )
                echo_def = by_name["mcp.test.echo"]
                self.assertEqual(echo_def.idempotency, "idempotent_with_key")
                self.assertEqual(echo_def.taint_returns, "tainted")
                self.assertEqual(
                    echo_def.input_schema()["required"], ["text"]
                )

                server = ToolServer(defs)
                env = await server.call(
                    {
                        "tool_id": "mcp.test.echo",
                        "args": {"text": "bridged"},
                        "idempotency_key": "bk1",
                    }
                )
                self.assertTrue(env["ok"])
                self.assertEqual(env["result"], {"echo": "bridged"})

                # External tool failure surfaces as a typed dispatch error,
                # not a raw MCP payload.
                failed = await server.call(
                    {
                        "tool_id": "mcp.test.boom",
                        "args": {},
                        "idempotency_key": "bk2",
                    }
                )
                self.assertFalse(failed["ok"])
                self.assertEqual(failed["error"]["code"], "tool_failed")
            finally:
                await bridge.close()
            self.assertFalse(bridge.started)


if __name__ == "__main__":
    unittest.main()
