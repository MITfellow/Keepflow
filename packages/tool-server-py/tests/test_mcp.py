"""MCP server helper tests via in-memory dispatch (no subprocess)."""

from __future__ import annotations

import json
import sys
import unittest
from dataclasses import dataclass
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from agentstore_tool_server import McpServer, ToolContext, define_tool, handle_mcp_message


@dataclass
class EchoIn:
    text: str


def make_server() -> McpServer:
    async def echo(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
        return {"echo": args.get("text")}

    async def boom(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
        raise RuntimeError("external exploded")

    return McpServer(
        [
            define_tool(name="echo", handler=echo, input=EchoIn, risk="read"),
            define_tool(name="boom", handler=boom, risk="write"),
        ]
    )


class McpServerTests(unittest.IsolatedAsyncioTestCase):
    async def test_initialize_shape(self) -> None:
        server = make_server()
        response = await server.handle(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": {"name": "test", "version": "0"},
                },
            }
        )
        assert response is not None
        self.assertEqual(response["id"], 1)
        result = response["result"]
        self.assertEqual(result["protocolVersion"], "2024-11-05")
        self.assertIn("tools", result["capabilities"])
        self.assertEqual(result["serverInfo"]["name"], "agentstore-tool-server")

    async def test_tools_list_shape(self) -> None:
        server = make_server()
        response = await server.handle(
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}
        )
        assert response is not None
        tools = response["result"]["tools"]
        by_name = {tool["name"]: tool for tool in tools}
        self.assertEqual(sorted(by_name), ["boom", "echo"])
        echo_schema = by_name["echo"]["inputSchema"]
        self.assertEqual(echo_schema["required"], ["text"])
        self.assertEqual(echo_schema["properties"]["text"], {"type": "string"})

    async def test_tools_call_success_shape(self) -> None:
        server = make_server()
        response = await server.handle(
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "echo", "arguments": {"text": "hi"}},
            }
        )
        assert response is not None
        result = response["result"]
        self.assertFalse(result["isError"])
        self.assertEqual(result["structuredContent"], {"echo": "hi"})
        self.assertEqual(json.loads(result["content"][0]["text"]), {"echo": "hi"})

    async def test_tools_call_tool_error_is_is_error(self) -> None:
        server = make_server()
        response = await server.handle(
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {"name": "boom", "arguments": {}},
            }
        )
        assert response is not None
        result = response["result"]
        self.assertTrue(result["isError"])
        error = json.loads(result["content"][0]["text"])
        self.assertEqual(error["code"], "tool_failed")

    async def test_tools_call_unknown_tool_is_rpc_error(self) -> None:
        server = make_server()
        response = await server.handle(
            {
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {"name": "ghost", "arguments": {}},
            }
        )
        assert response is not None
        self.assertEqual(response["error"]["code"], -32602)

    async def test_ping_notification_and_unknown_method(self) -> None:
        server = make_server()
        ping = await server.handle(
            {"jsonrpc": "2.0", "id": 6, "method": "ping", "params": {}}
        )
        assert ping is not None
        self.assertEqual(ping["result"], {})
        note = await server.handle(
            {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}
        )
        self.assertIsNone(note)
        unknown = await server.handle(
            {"jsonrpc": "2.0", "id": 7, "method": "resources/list", "params": {}}
        )
        assert unknown is not None
        self.assertEqual(unknown["error"]["code"], -32601)

    async def test_handle_mcp_message_helper(self) -> None:
        async def echo(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            return {"echo": args.get("text")}

        tool = define_tool(name="echo", handler=echo, risk="read")
        response = await handle_mcp_message(
            [tool],
            {
                "jsonrpc": "2.0",
                "id": 8,
                "method": "tools/call",
                "params": {"name": "echo", "arguments": {"text": "yo"}},
            },
        )
        assert response is not None
        self.assertEqual(response["result"]["structuredContent"], {"echo": "yo"})


if __name__ == "__main__":
    unittest.main()
