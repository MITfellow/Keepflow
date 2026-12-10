"""NDJSON stdio transport for subprocess tool servers.

Protocol: one JSON object per line in each direction. A request line is
either a dispatch dict (see :mod:`.server`) or a JSON-RPC-ish envelope
``{"jsonrpc": "2.0", "id": ..., "method": "tools/call", "params":
<dispatch dict>}``; an envelope ``id`` is echoed on the response. The
response line is the dispatch result/error dict. Malformed lines get an
``invalid_request`` error response and the loop continues. All
diagnostics go to stderr; stdout carries responses only.

``serve_stdio`` is the synchronous entry point (it runs its own event
loop); ``serve_stdio_async`` is the coroutine core for embedders that
already own a loop.
"""

from __future__ import annotations

import asyncio
import json
import sys
from typing import Any, Iterable, Optional, Union, cast

from .server import ToolServer

__all__ = ["serve_stdio", "serve_stdio_async"]

# L-3: cap NDJSON lines (parity with the TS peer's 1 MiB frame bound).
MAX_LINE_BYTES = 1_048_576


def _read_line_capped() -> bytes:
    return sys.stdin.buffer.readline(MAX_LINE_BYTES + 2)

ToolsArg = Union[Iterable[Any], ToolServer]

_CALL_METHODS = frozenset({"tools/call", "call", "tool.call", "tools_call"})


def _coerce_server(tools: ToolsArg) -> ToolServer:
    if isinstance(tools, ToolServer):
        return tools
    return ToolServer(tools)


def _error_response(
    code: str, message: str, request_id: Optional[Any] = None
) -> dict[str, Any]:
    response: dict[str, Any] = {
        "ok": False,
        "tool_id": None,
        "error": {"code": code, "message": message, "retryable": False},
        "progress": [],
    }
    if request_id is not None:
        response["id"] = request_id
    return response


async def serve_stdio_async(tools: ToolsArg) -> None:
    """Serve dispatch requests line-by-line until stdin reaches EOF."""
    server = _coerce_server(tools)
    loop = asyncio.get_running_loop()
    print("[agentstore-tool-server] serving stdio (NDJSON)", file=sys.stderr, flush=True)
    while True:
        raw: bytes = await loop.run_in_executor(None, _read_line_capped)
        if not raw:
            break
        if len(raw) > MAX_LINE_BYTES + 1:
            _write(_error_response("payload_too_large", "request line exceeds 1 MiB limit"))
            break
        try:
            line = raw.decode("utf-8")
        except UnicodeDecodeError:
            _write(_error_response("invalid_request", "line is not valid UTF-8"))
            continue
        text = line.strip()
        if not text:
            continue
        response: dict[str, Any]
        request_id: Any = None
        has_id = False
        try:
            parsed_any: Any = json.loads(text)
        except ValueError:
            response = _error_response("invalid_request", "malformed JSON line")
            _write(response)
            continue
        if not isinstance(parsed_any, dict):
            response = _error_response("invalid_request", "request must be a JSON object")
            _write(response)
            continue
        parsed = cast(dict[str, Any], parsed_any)
        if "id" in parsed:
            request_id = parsed["id"]
            has_id = True
        method = parsed.get("method")
        if isinstance(method, str) and method.startswith("notifications/"):
            continue
        if isinstance(method, str) and method not in _CALL_METHODS:
            response = _error_response(
                "invalid_request",
                f"unsupported method {method!r} for stdio dispatch",
                request_id if has_id else None,
            )
            _write(response)
            continue
        dispatch_request: dict[str, Any]
        if isinstance(method, str):
            params_raw = parsed.get("params")
            dispatch_request = (
                cast(dict[str, Any], params_raw) if isinstance(params_raw, dict) else {}
            )
        else:
            dispatch_request = parsed
        response = await server.call(dispatch_request)
        if has_id and "id" not in response:
            response = {**response, "id": request_id}
        _write(response)


def _write(response: dict[str, Any]) -> None:
    try:
        line = json.dumps(response)
    except (TypeError, ValueError):
        fallback: dict[str, Any] = {
            "ok": False,
            "tool_id": response.get("tool_id"),
            "error": {
                "code": "tool_failed",
                "message": "response is not JSON-serializable",
                "retryable": False,
            },
            "progress": [],
        }
        if "id" in response:
            fallback["id"] = response["id"]
        line = json.dumps(fallback)
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


def serve_stdio(tools: ToolsArg) -> None:
    """Serve stdio synchronously (runs ``serve_stdio_async`` via asyncio.run)."""
    asyncio.run(serve_stdio_async(tools))
