"""Minimal MCP (Model Context Protocol) server and client bridge.

Server side: JSON-RPC 2.0 over NDJSON stdio implementing ``initialize``,
``ping``, ``tools/list`` and ``tools/call`` with MCP-shaped payloads.
Protocol details intentionally minimal:

- ``initialize`` echoes the client's ``protocolVersion`` when sent
  (default ``"2024-11-05"``) and advertises ``{"tools": {}}``.
- ``tools/list`` entries are ``{"name", "description", "inputSchema"}``
  from each :class:`~.server.ToolDef`.
- ``tools/call`` params ``{"name", "arguments", "_meta"}`` dispatch into
  the :class:`~.server.ToolServer`; ``_meta`` may carry
  ``idempotency_key`` / ``deadline_ms`` / ``dry_run`` / ``labels``.
  Success returns ``{"content": [{"type": "text", "text": <json>}],
  "structuredContent": <result>, "isError": false}``. Tool execution
  errors return ``isError: true`` with the dispatch error JSON as text.
  An unknown tool name is a JSON-RPC error ``-32602``; unknown methods
  are ``-32601``; notifications never get a response.

Client side: :class:`McpClientBridge` spawns an external MCP server
command and offers ``list_tool_defs`` (bridged names
``mcp.<server_name>.<tool>``, tier ``idempotent_with_key``, taint
``tainted``) plus ``call_tool`` forwarding ``tools/call``.
"""

from __future__ import annotations

import asyncio
import copy
import json
import sys
from typing import Any, Iterable, Mapping, Optional, Sequence, Union, cast

from .server import Handler, ToolDef, ToolServer

__all__ = [
    "McpServer",
    "McpBridgeError",
    "McpToolError",
    "McpClientBridge",
    "handle_mcp_message",
    "serve_mcp_stdio",
    "serve_mcp_stdio_async",
]

_PROTOCOL_VERSION = "2024-11-05"
_SERVER_INFO: dict[str, Any] = {"name": "agentstore-tool-server", "version": "0.1.0"}

ToolsArg = Union[Iterable[Any], ToolServer, "McpServer"]


class McpBridgeError(RuntimeError):
    """Bridge/protocol failure talking to an external MCP server."""


class McpToolError(McpBridgeError):
    """An external MCP tool returned ``isError`` (or a dispatch error)."""

    def __init__(self, message: str, *, code: Optional[str] = None) -> None:
        super().__init__(message)
        self.code = code


def _result_response(request_id: Any, result: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": request_id, "result": result}


def _error_response(request_id: Any, code: int, message: str) -> dict[str, Any]:
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "error": {"code": code, "message": message},
    }


class McpServer:
    """MCP-shaped front end over a :class:`~.server.ToolServer`."""

    def __init__(self, tools: Union[Iterable[Any], ToolServer]) -> None:
        self.server: ToolServer = (
            tools if isinstance(tools, ToolServer) else ToolServer(tools)
        )

    # -- result payloads ----------------------------------------------------

    def initialize_result(self, params: Any) -> dict[str, Any]:
        version = _PROTOCOL_VERSION
        if isinstance(params, dict):
            requested = params.get("protocolVersion")
            if isinstance(requested, str) and requested:
                version = requested
        return {
            "protocolVersion": version,
            "capabilities": {"tools": {}},
            "serverInfo": dict(_SERVER_INFO),
        }

    def tools_list_result(self) -> dict[str, Any]:
        tools: list[dict[str, Any]] = []
        for tool in self.server.list_tools():
            tools.append(
                {
                    "name": tool.name,
                    "description": tool.description or tool.name,
                    "inputSchema": tool.input_schema(),
                }
            )
        return {"tools": tools}

    async def tools_call_result(self, params: Any) -> dict[str, Any]:
        """Dispatch one ``tools/call``. Raises ``KeyError`` for unknown tools
        and ``ValueError`` for malformed params; :meth:`handle` maps those
        to JSON-RPC errors."""
        if not isinstance(params, dict):
            raise ValueError("tools/call params must be an object")
        call_params = cast(dict[str, Any], params)
        name = call_params.get("name")
        if not isinstance(name, str) or not name:
            raise ValueError("tools/call requires a non-empty name")
        arguments_raw = call_params.get("arguments", {})
        if arguments_raw is None:
            arguments: dict[str, Any] = {}
        elif isinstance(arguments_raw, dict):
            arguments = cast(dict[str, Any], arguments_raw)
        else:
            raise ValueError("tools/call arguments must be an object")
        dispatch: dict[str, Any] = {"tool_id": name, "args": dict(arguments)}
        meta_raw = call_params.get("_meta")
        if isinstance(meta_raw, dict):
            meta = cast(dict[str, Any], meta_raw)
            for key in ("idempotency_key", "deadline_ms", "dry_run", "labels"):
                if key in meta:
                    dispatch[key] = meta[key]
        envelope = await self.server.call(dispatch)
        if envelope.get("ok") is True:
            result = envelope.get("result")
            return {
                "content": [{"type": "text", "text": json.dumps(result)}],
                "structuredContent": result,
                "isError": False,
            }
        error_raw = envelope.get("error")
        error = cast(dict[str, Any], error_raw) if isinstance(error_raw, dict) else {}
        if error.get("code") == "not_found":
            raise KeyError(name)
        return {
            "content": [{"type": "text", "text": json.dumps(error)}],
            "isError": True,
        }

    # -- JSON-RPC handling ----------------------------------------------------

    async def handle(self, message: Mapping[str, Any]) -> Optional[dict[str, Any]]:
        """Handle one JSON-RPC message; ``None`` means 'no response'."""
        has_id = "id" in message
        request_id = message.get("id")
        method = message.get("method")
        if not isinstance(method, str) or not method:
            if has_id:
                return _error_response(request_id, -32600, "invalid request: missing method")
            return None
        if method.startswith("notifications/"):
            return None
        params = message.get("params")
        if method == "initialize":
            return _result_response(request_id, self.initialize_result(params))
        if method == "ping":
            return _result_response(request_id, {})
        if method == "tools/list":
            return _result_response(request_id, self.tools_list_result())
        if method == "tools/call":
            try:
                result = await self.tools_call_result(params)
            except KeyError as exc:
                tool_name = exc.args[0] if exc.args else ""
                return _error_response(
                    request_id, -32602, f"unknown tool {tool_name!r}"
                )
            except ValueError as exc:
                return _error_response(request_id, -32602, str(exc))
            return _result_response(request_id, result)
        if has_id:
            return _error_response(request_id, -32601, f"method not found: {method}")
        return None


async def handle_mcp_message(tools: ToolsArg, message: Mapping[str, Any]) -> Optional[dict[str, Any]]:
    """In-memory helper: run one MCP message against tools/a server."""
    server = tools if isinstance(tools, McpServer) else McpServer(tools)
    return await server.handle(message)


async def serve_mcp_stdio_async(tools: Union[Iterable[Any], ToolServer, McpServer]) -> None:
    """Serve MCP JSON-RPC over NDJSON stdio until EOF."""
    mcp_server = tools if isinstance(tools, McpServer) else McpServer(tools)
    loop = asyncio.get_running_loop()
    print("[agentstore-tool-server] serving MCP stdio (NDJSON)", file=sys.stderr, flush=True)
    while True:
        raw: bytes = await loop.run_in_executor(None, lambda: sys.stdin.buffer.readline(1_048_578))
        if not raw:
            break
        if len(raw) > 1_048_577:
            _write(_error_response(None, -32700, "parse error: line exceeds 1 MiB limit"))
            break
        try:
            line = raw.decode("utf-8")
        except UnicodeDecodeError:
            _write(_error_response(None, -32700, "parse error: invalid UTF-8"))
            continue
        text = line.strip()
        if not text:
            continue
        try:
            parsed_any: Any = json.loads(text)
        except ValueError:
            _write(_error_response(None, -32700, "parse error: malformed JSON"))
            continue
        if not isinstance(parsed_any, dict):
            _write(_error_response(None, -32600, "invalid request: must be an object"))
            continue
        response = await mcp_server.handle(cast(dict[str, Any], parsed_any))
        if response is not None:
            _write(response)


def _write(response: dict[str, Any]) -> None:
    try:
        line = json.dumps(response)
    except (TypeError, ValueError):
        line = json.dumps(_error_response(response.get("id"), -32603, "internal error"))
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


def serve_mcp_stdio(tools: Union[Iterable[Any], ToolServer, McpServer]) -> None:
    """Serve MCP stdio synchronously (runs its own event loop)."""
    asyncio.run(serve_mcp_stdio_async(tools))


class McpClientBridge:
    """Spawn and talk to an external MCP server over stdio.

    ``command`` is an argv sequence, e.g.
    ``McpClientBridge([sys.executable, "-m", "some_mcp_server"],
    server_name="fs")``. Bridged tools are named
    ``mcp.<server_name>.<tool>``.
    """

    def __init__(
        self,
        command: Sequence[str],
        *,
        server_name: str = "server",
        timeout_s: float = 30.0,
    ) -> None:
        if not command or not all(isinstance(part, str) and part for part in command):
            raise ValueError("command must be a non-empty sequence of strings")
        if not server_name:
            raise ValueError("server_name must be non-empty")
        self._command: tuple[str, ...] = tuple(command)
        self.server_name = server_name
        self._timeout_s = float(timeout_s)
        self._proc: Optional[asyncio.subprocess.Process] = None
        self._next_id = 1
        self._server_info: dict[str, Any] = {}

    @property
    def started(self) -> bool:
        return self._proc is not None and self._proc.returncode is None

    @property
    def server_info(self) -> dict[str, Any]:
        return copy.deepcopy(self._server_info)

    async def __aenter__(self) -> "McpClientBridge":
        await self.start()
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()

    async def start(self) -> None:
        if self.started:
            return
        proc = await asyncio.create_subprocess_exec(
            *self._command,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
        )
        self._proc = proc
        try:
            result = await self._request(
                "initialize",
                {
                    "protocolVersion": _PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {
                        "name": "agentstore-tool-server-bridge",
                        "version": "0.1.0",
                    },
                },
            )
            if isinstance(result, dict):
                info_raw = result.get("serverInfo")
                if isinstance(info_raw, dict):
                    self._server_info = cast(dict[str, Any], info_raw)
            await self._send(
                {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}
            )
        except BaseException:
            await self.close()
            raise

    async def close(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is None:
            return
        try:
            if proc.stdin is not None:
                proc.stdin.close()
        except Exception:
            pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=5.0)
        except (asyncio.TimeoutError, TimeoutError):
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            try:
                await proc.wait()
            except Exception:
                pass
        except Exception:
            pass

    async def _send(self, payload: dict[str, Any]) -> None:
        proc = self._proc
        if proc is None or proc.stdin is None:
            raise McpBridgeError("MCP bridge is not started")
        try:
            proc.stdin.write((json.dumps(payload) + "\n").encode("utf-8"))
            await proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError) as exc:
            raise McpBridgeError(f"failed to write to MCP server: {exc}") from exc

    async def _read_result(self, want_id: int) -> Any:
        proc = self._proc
        if proc is None or proc.stdout is None:
            raise McpBridgeError("MCP bridge is not started")
        while True:
            try:
                line = await asyncio.wait_for(
                    proc.stdout.readline(), timeout=self._timeout_s
                )
            except (asyncio.TimeoutError, TimeoutError) as exc:
                raise McpBridgeError(
                    f"timed out waiting for MCP response id={want_id}"
                ) from exc
            if not line:
                raise McpBridgeError("MCP server closed stdout")
            try:
                parsed_any: Any = json.loads(line.decode("utf-8"))
            except (ValueError, UnicodeDecodeError) as exc:
                raise McpBridgeError(f"malformed MCP response: {exc}") from exc
            if not isinstance(parsed_any, dict):
                continue
            parsed = cast(dict[str, Any], parsed_any)
            if parsed.get("id") != want_id:
                continue
            error_raw = parsed.get("error")
            if isinstance(error_raw, dict):
                error = cast(dict[str, Any], error_raw)
                raise McpBridgeError(
                    str(error.get("message") or "MCP server returned an error")
                )
            return parsed.get("result")

    async def _request(self, method: str, params: dict[str, Any]) -> Any:
        if not self.started:
            await self.start()
        request_id = self._next_id
        self._next_id += 1
        await self._send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
        return await self._read_result(request_id)

    async def list_tool_defs(self) -> list[ToolDef]:
        """Discover external tools as bridged :class:`ToolDef`\\ s."""
        result = await self._request("tools/list", {})
        if not isinstance(result, dict):
            raise McpBridgeError("tools/list result must be an object")
        tools_raw = cast(dict[str, Any], result).get("tools")
        if not isinstance(tools_raw, list):
            raise McpBridgeError("tools/list result has no tools array")
        defs: list[ToolDef] = []
        for entry_any in tools_raw:
            if not isinstance(entry_any, dict):
                continue
            entry = cast(dict[str, Any], entry_any)
            original_name = entry.get("name")
            if not isinstance(original_name, str) or not original_name:
                continue
            schema_raw = entry.get("inputSchema")
            schema: dict[str, Any] = (
                cast(dict[str, Any], schema_raw) if isinstance(schema_raw, dict) else {}
            )
            description_raw = entry.get("description")
            defs.append(
                ToolDef(
                    name=f"mcp.{self.server_name}.{original_name}",
                    handler=self._make_handler(original_name),
                    input_spec=schema,
                    risk="write",
                    idempotency="idempotent_with_key",
                    taint_returns="tainted",
                    description=description_raw if isinstance(description_raw, str) else "",
                )
            )
        return defs

    async def list_tools(self) -> list[ToolDef]:
        """Alias for :meth:`list_tool_defs`."""
        return await self.list_tool_defs()

    def _make_handler(self, original_name: str) -> Handler:
        async def _handler(ctx: Any, args: dict[str, Any]) -> dict[str, Any]:
            return await self.call_tool(
                original_name, dict(args), idempotency_key=ctx.idempotency_key
            )

        return _handler

    async def call_tool(
        self,
        name: str,
        arguments: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
        deadline_ms: Optional[float] = None,
        dry_run: Optional[bool] = None,
        labels: Optional[Sequence[str]] = None,
    ) -> dict[str, Any]:
        """Call one external tool via ``tools/call``; returns its result dict.

        Raises :class:`McpToolError` when the external tool reports an
        error, and :class:`McpBridgeError` for protocol failures.
        """
        params: dict[str, Any] = {"name": name, "arguments": dict(arguments)}
        meta: dict[str, Any] = {}
        if idempotency_key is not None:
            meta["idempotency_key"] = idempotency_key
        if deadline_ms is not None:
            meta["deadline_ms"] = deadline_ms
        if dry_run is not None:
            meta["dry_run"] = dry_run
        if labels is not None:
            meta["labels"] = list(labels)
        if meta:
            params["_meta"] = meta
        result_any: Any = await self._request("tools/call", params)
        if not isinstance(result_any, dict):
            raise McpBridgeError("tools/call result must be an object")
        result = cast(dict[str, Any], result_any)
        if result.get("isError") is True:
            text = _first_text(result)
            code: Optional[str] = None
            message = text or "external MCP tool failed"
            try:
                parsed_error: Any = json.loads(text) if text else None
            except ValueError:
                parsed_error = None
            if isinstance(parsed_error, dict):
                error_dict = cast(dict[str, Any], parsed_error)
                if isinstance(error_dict.get("message"), str):
                    message = error_dict["message"]
                if isinstance(error_dict.get("code"), str):
                    code = error_dict["code"]
            raise McpToolError(message, code=code)
        structured = result.get("structuredContent")
        if isinstance(structured, dict):
            return copy.deepcopy(cast(dict[str, Any], structured))
        text = _first_text(result)
        if text:
            try:
                parsed_text: Any = json.loads(text)
            except ValueError:
                return {"text": text}
            if isinstance(parsed_text, dict):
                return cast(dict[str, Any], parsed_text)
            return {"value": parsed_text}
        return {}


def _first_text(result: dict[str, Any]) -> str:
    content_raw = result.get("content")
    if isinstance(content_raw, list):
        for item_any in content_raw:
            if isinstance(item_any, dict):
                item = cast(dict[str, Any], item_any)
                if item.get("type") == "text" and isinstance(item.get("text"), str):
                    return cast(str, item["text"])
    return ""
