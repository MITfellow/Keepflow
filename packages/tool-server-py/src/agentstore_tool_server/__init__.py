"""agentstore-tool-server: tool-server authoring kit (SDK M5, stdlib-only).

Distribution ``agentstore-tool-server`` / import
``agentstore_tool_server`` (requires Python >=3.11,<3.12; no
third-party dependencies). Canonical entry points: :func:`define_tool`,
:class:`ToolServer`, :func:`serve_stdio`, :class:`McpServer`,
:func:`serve_mcp_stdio`, :class:`McpClientBridge`.
"""

from __future__ import annotations

from .mcp import (
    McpBridgeError,
    McpClientBridge,
    McpServer,
    McpToolError,
    handle_mcp_message,
    serve_mcp_stdio,
    serve_mcp_stdio_async,
)
from .server import (
    Handler,
    IdempotencyStore,
    ToolContext,
    ToolDef,
    ToolServer,
    ToolServerError,
    define_tool,
)
from .stdio import serve_stdio, serve_stdio_async

__version__ = "0.1.0"

__all__ = [
    "__version__",
    "define_tool",
    "ToolDef",
    "ToolContext",
    "ToolServer",
    "ToolServerError",
    "IdempotencyStore",
    "Handler",
    "serve_stdio",
    "serve_stdio_async",
    "McpServer",
    "McpBridgeError",
    "McpToolError",
    "McpClientBridge",
    "handle_mcp_message",
    "serve_mcp_stdio",
    "serve_mcp_stdio_async",
]
