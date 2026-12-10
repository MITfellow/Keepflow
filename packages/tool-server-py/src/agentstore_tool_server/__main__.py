"""Smoke entry point: ``python -m agentstore_tool_server [--mcp]``.

Serves a single ``echo`` tool over stdio (dispatch NDJSON by default,
MCP JSON-RPC with ``--mcp``) until stdin reaches EOF.
"""

from __future__ import annotations

import sys
from typing import Any, Optional, Sequence

from .mcp import serve_mcp_stdio
from .server import ToolContext, define_tool
from .stdio import serve_stdio


async def _echo(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    ctx.progress("echo")
    return {"echo": args.get("text")}


ECHO_TOOL = define_tool(
    name="echo",
    input={
        "type": "object",
        "properties": {"text": {"type": "string"}},
        "required": ["text"],
    },
    risk="read",
    idempotency="idempotent",
    handler=_echo,
    description="Echoes the text argument back (smoke tool).",
)


def main(argv: Optional[Sequence[str]] = None) -> None:
    args = list(sys.argv[1:] if argv is None else argv)
    if "--mcp" in args:
        serve_mcp_stdio([ECHO_TOOL])
    else:
        serve_stdio([ECHO_TOOL])


if __name__ == "__main__":
    main()
