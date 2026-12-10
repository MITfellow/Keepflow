"""Stdio subprocess smoke test: spawn serve_stdio, NDJSON in/out, kill child."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SRC = str(Path(__file__).resolve().parents[1] / "src")

SERVER_SCRIPT = """
import sys
sys.path.insert(0, {src!r})
from agentstore_tool_server import define_tool, serve_stdio

async def echo(ctx, args):
    ctx.progress("seen")
    return {{"echo": args.get("text")}}

tool = define_tool(
    name="echo",
    input={{"type": "object",
            "properties": {{"text": {{"type": "string"}}}},
            "required": ["text"]}},
    risk="read",
    handler=echo,
)
serve_stdio([tool])
"""

MCP_SCRIPT = """
import sys
sys.path.insert(0, {src!r})
from agentstore_tool_server import define_tool, serve_mcp_stdio

async def echo(ctx, args):
    return {{"echo": args.get("text")}}

serve_mcp_stdio([define_tool(name="echo", risk="read", handler=echo)])
"""


def write_script(directory: str, name: str, template: str) -> Path:
    path = Path(directory) / name
    path.write_text(template.format(src=SRC), encoding="utf-8")
    return path


class ServeStdioSubprocessTests(unittest.TestCase):
    def test_ndjson_dispatch_round_trip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            script = write_script(tmp, "server.py", SERVER_SCRIPT)
            proc = subprocess.Popen(
                [sys.executable, str(script)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
            )
            try:
                requests = "\n".join(
                    [
                        json.dumps(
                            {
                                "tool_id": "echo",
                                "args": {"text": "hi"},
                                "idempotency_key": "k1",
                            }
                        ),
                        json.dumps({"tool_id": "ghost", "args": {}}),
                        "not json{",
                        json.dumps(
                            {
                                "jsonrpc": "2.0",
                                "id": 42,
                                "method": "tools/call",
                                "params": {
                                    "tool_id": "echo",
                                    "args": {"text": "again"},
                                },
                            }
                        ),
                        "",
                    ]
                )
                stdout, _stderr = proc.communicate(input=requests, timeout=20)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
                self.fail("stdio server did not exit on EOF within timeout")
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=5)
            self.assertEqual(proc.returncode, 0)
            lines = [line for line in stdout.splitlines() if line.strip()]
            self.assertEqual(len(lines), 4)
            responses = [json.loads(line) for line in lines]
            self.assertTrue(responses[0]["ok"])
            self.assertEqual(responses[0]["result"], {"echo": "hi"})
            self.assertEqual(responses[0]["progress"], ["seen"])
            self.assertEqual(responses[1]["error"]["code"], "not_found")
            self.assertEqual(responses[2]["error"]["code"], "invalid_request")
            self.assertEqual(responses[3]["id"], 42)
            self.assertEqual(responses[3]["result"], {"echo": "again"})

    def test_mcp_stdio_initialize_round_trip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            script = write_script(tmp, "mcp_server.py", MCP_SCRIPT)
            proc = subprocess.Popen(
                [sys.executable, str(script)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
            )
            try:
                requests = "\n".join(
                    [
                        json.dumps(
                            {
                                "jsonrpc": "2.0",
                                "id": 1,
                                "method": "initialize",
                                "params": {
                                    "protocolVersion": "2024-11-05",
                                    "capabilities": {},
                                    "clientInfo": {"name": "t", "version": "0"},
                                },
                            }
                        ),
                        json.dumps(
                            {"jsonrpc": "2.0", "method": "notifications/initialized"}
                        ),
                        json.dumps(
                            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}
                        ),
                        "",
                    ]
                )
                stdout, _stderr = proc.communicate(input=requests, timeout=20)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
                self.fail("MCP stdio server did not exit on EOF within timeout")
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=5)
            self.assertEqual(proc.returncode, 0)
            lines = [line for line in stdout.splitlines() if line.strip()]
            self.assertEqual(len(lines), 2)
            init_response, list_response = (json.loads(line) for line in lines)
            self.assertEqual(
                init_response["result"]["serverInfo"]["name"],
                "agentstore-tool-server",
            )
            self.assertEqual(
                [t["name"] for t in list_response["result"]["tools"]], ["echo"]
            )


if __name__ == "__main__":
    unittest.main()
