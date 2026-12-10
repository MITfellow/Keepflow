"""Tool definitions and the in-memory dispatch server (SDK M5).

Wire shapes (mirrors the TS tool-server semantics):

Request (``ToolServer.call`` argument, a plain dict)::

    {"tool_id": "mail.list",          # or "name" / "toolId"
     "args": {...},                    # or "arguments" / "input"; default {}
     "idempotency_key": "k1",          # optional unless tier requires it
     "deadline_ms": 5000,              # optional relative budget; tool
                                       # timeout_ms also applies (min wins)
     "deadline": 1735689600000,        # optional absolute epoch-ms (or ISO
                                       # string); tightens the budget likewise
     "labels": ["tainted"],            # optional taint labels for this call
     "dry_run": False}                 # optional preview semantics

Success::

    {"ok": True, "tool_id": name, "result": {...}, "dry_run": bool,
     "replayed": bool, "progress": [...]}

Error::

    {"ok": False, "tool_id": name_or_None,
     "error": {"code": ..., "message": ..., "retryable": bool},
     "progress": [...]}

Error codes: ``invalid_request``, ``not_found``, ``validation_error``,
``idempotency_key_required``, ``deadline_exceeded`` (retryable),
``tool_failed``.

Idempotency tiers (05 section 3):

- ``idempotent``: with an idempotency key, a successful result is cached
  in the :class:`IdempotencyStore` and replayed (handler runs once);
  without a key every call executes.
- ``idempotent_with_key``: the key is required (``idempotency_key_required``
  otherwise, handler never runs); same replay behaviour.
- ``non_idempotent``: always executes; the key never caches. Executions
  are counted in :meth:`ToolServer.stats`.

Only successful, non-dry-run results are cached.

Dry-run: a supplied ``dry_run`` handler runs instead of the real handler;
otherwise a ``read``-risk tool executes its real handler (with
``ctx.dry_run`` set); otherwise the simulated stub ``{"dry_run": True}``
is returned and no handler runs. Validation and unknown-tool checks still
apply first. Dry-run calls never read or populate the idempotency store
and are exempt from the ``idempotent_with_key`` key requirement (a
preview has no effect to deduplicate).

Deadlines: the effective budget is the minimum of the tool ``timeout_ms``
and any request ``deadline_ms``. Execution is wrapped in
``asyncio.wait_for``; on expiry the handler task is cancelled and a typed
``deadline_exceeded`` error returns. Synchronous handlers run inline and
cannot be timed out mid-call (use async handlers for timeouts).

Validation is intentionally light: ``args`` must be an object; for a
dataclass ``input`` spec, required fields (no default) must be present;
for a dict-schema ``input`` spec, its ``required`` list is honoured and
``additionalProperties: false`` rejects unknown properties. No type
coercion, no nested-schema walk, no output validation.
"""

from __future__ import annotations

import asyncio
import copy
import dataclasses
import hashlib
import inspect
import json
import time
import typing
from datetime import datetime, timezone
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Iterable, Mapping, Optional, Union

__all__ = [
    "ToolContext",
    "ToolDef",
    "ToolServer",
    "IdempotencyStore",
    "ToolServerError",
    "Handler",
    "define_tool",
]

_IDEMPOTENCY_TIERS = frozenset({"idempotent", "idempotent_with_key", "non_idempotent"})
_RISKS = frozenset({"read", "write_reversible", "write_irreversible", "destructive"})
_RISK_ALIASES = {"write": "write_reversible", "mutating": "write_irreversible"}
_TAINT_LABELS = frozenset({"trusted", "pii", "tainted", "secret"})


def _args_fingerprint(args: dict[str, Any]) -> str:
    """L-6: stable SHA-256 over canonical JSON of validated args."""
    canonical = json.dumps(
        args, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=repr
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


class ToolServerError(Exception):
    """Base error for tool-server authoring mistakes."""


@dataclass
class ToolContext:
    """Per-call context passed to every handler as ``ctx``.

    ``deadline`` is an absolute epoch-milliseconds timestamp (the same
    units as the TS tool-server context) or ``None`` when no budget
    applies; ``deadline_ms`` is an alias property and ``timeout_ms`` is
    the effective relative budget in milliseconds. ``progress(message)``
    appends to the ordered
    progress log (returned in the dispatch envelope) and invokes the
    server's optional ``on_progress(tool_id, message)`` callback;
    callback exceptions are swallowed (observability must not fail a
    handler).
    """

    tool_id: str = ""
    idempotency_key: Optional[str] = None
    deadline: Optional[float] = None
    timeout_ms: Optional[float] = None
    dry_run: bool = False
    labels: list[str] = field(default_factory=list)
    _on_progress: Optional[Callable[[Any], None]] = field(default=None, repr=False)
    _progress_log: list[Any] = field(default_factory=list, repr=False)

    @property
    def name(self) -> str:
        return self.tool_id

    @property
    def deadline_ms(self) -> Optional[float]:
        """Alias of :attr:`deadline` (epoch milliseconds)."""
        return self.deadline

    @property
    def progress_log(self) -> list[Any]:
        return list(self._progress_log)

    @property
    def progress_messages(self) -> list[Any]:
        return list(self._progress_log)

    def progress(self, message: Any) -> None:
        """Record one progress message, preserving call order."""
        try:
            stored = copy.deepcopy(message)
        except Exception:
            stored = message
        self._progress_log.append(stored)
        if self._on_progress is not None:
            try:
                self._on_progress(stored)
            except Exception:
                pass

    def report_progress(self, message: Any) -> None:
        self.progress(message)


# Handlers are async (ctx, args-dict) -> result-dict. A synchronous
# callable returning a dict is also accepted at runtime (runs inline).
Handler = Callable[
    [ToolContext, dict[str, Any]],
    Union[dict[str, Any], Awaitable[dict[str, Any]]],
]


def _annotation_schema(annotation: Any) -> dict[str, Any]:
    if annotation is str or annotation == "str":
        return {"type": "string"}
    if annotation is bool or annotation == "bool":
        return {"type": "boolean"}
    if annotation is int or annotation == "int":
        return {"type": "integer"}
    if annotation is float or annotation == "float":
        return {"type": "number"}
    if annotation is dict or annotation == "dict":
        return {"type": "object"}
    if isinstance(annotation, str) and annotation.startswith("list[") and annotation.endswith("]"):
        return {"type": "array", "items": _annotation_schema(annotation[5:-1].strip())}
    if annotation is typing.Any or annotation is object or annotation is None:
        return {}
    origin = typing.get_origin(annotation)
    if origin is list:
        args = typing.get_args(annotation)
        return {"type": "array", "items": _annotation_schema(args[0]) if args else {}}
    if origin is dict:
        return {"type": "object"}
    if isinstance(annotation, type) and dataclasses.is_dataclass(annotation):
        return _schema_for_spec(annotation)
    return {}


def _dataclass_required(spec_type: type) -> list[str]:
    required: list[str] = []
    for f in dataclasses.fields(spec_type):
        if not f.init:
            continue
        if f.default is dataclasses.MISSING and f.default_factory is dataclasses.MISSING:
            required.append(f.name)
    return required


def _schema_for_spec(spec: Any) -> dict[str, Any]:
    """JSON Schema for a dict-schema, dataclass class, or duck-typed model."""
    if spec is None:
        return {"type": "object", "properties": {}}
    if isinstance(spec, dict):
        return copy.deepcopy(spec)
    model_json_schema = getattr(spec, "model_json_schema", None)
    if callable(model_json_schema):
        try:
            schema = model_json_schema()
        except Exception:
            schema = None
        if isinstance(schema, dict):
            return copy.deepcopy(schema)
    spec_type = spec if isinstance(spec, type) else type(spec)
    if isinstance(spec_type, type) and dataclasses.is_dataclass(spec_type):
        try:
            hints = typing.get_type_hints(spec_type)
        except Exception:
            hints = {}
        properties: dict[str, Any] = {}
        for f in dataclasses.fields(spec_type):
            properties[f.name] = _annotation_schema(hints.get(f.name, f.type))
        out: dict[str, Any] = {"type": "object", "properties": properties}
        required = _dataclass_required(spec_type)
        if required:
            out["required"] = required
        return out
    return {"type": "object", "properties": {}}


def _required_for_spec(spec: Any) -> list[str]:
    if spec is None:
        return []
    if isinstance(spec, dict):
        required_raw = spec.get("required")
        if isinstance(required_raw, list):
            return [item for item in required_raw if isinstance(item, str)]
        return []
    model_json_schema = getattr(spec, "model_json_schema", None)
    if callable(model_json_schema):
        try:
            schema = model_json_schema()
        except Exception:
            schema = None
        if isinstance(schema, dict):
            required_raw = schema.get("required")
            if isinstance(required_raw, list):
                return [item for item in required_raw if isinstance(item, str)]
            return []
    spec_type = spec if isinstance(spec, type) else type(spec)
    if isinstance(spec_type, type) and dataclasses.is_dataclass(spec_type):
        return _dataclass_required(spec_type)
    return []


def _validate_args(tool: "ToolDef", args: dict[str, Any]) -> Optional[str]:
    """Light input validation. Returns an error message or None."""
    missing = [name for name in _required_for_spec(tool.input_spec) if name not in args]
    if missing:
        return f"args missing required field(s): {', '.join(sorted(missing))}"
    spec = tool.input_spec
    if isinstance(spec, dict) and spec.get("additionalProperties") is False:
        properties = spec.get("properties")
        known = set(properties.keys()) if isinstance(properties, dict) else set()
        unknown = sorted(key for key in args.keys() if key not in known)
        if unknown:
            return f"args has unknown field(s): {', '.join(unknown)}"
    return None


@dataclass(frozen=True)
class ToolDef:
    """A registered tool: identity, schemas, declared semantics, handler.

    ``input_spec``/``output_spec`` accept a dataclass class, a JSON-Schema
    dict, a duck-typed ``model_json_schema`` model, or None (plain JSON).
    Handlers always receive the raw args dict.
    """

    name: str
    handler: Optional[Handler] = None
    input_spec: Any = None
    output_spec: Any = None
    risk: str = "write_reversible"
    idempotency: str = "idempotent"
    taint_returns: str = "tainted"
    timeout_ms: Optional[float] = None
    dry_run_handler: Optional[Handler] = None
    description: str = ""

    def __post_init__(self) -> None:
        if not isinstance(self.name, str) or not self.name:
            raise ValueError("tool name must be a non-empty string")
        if self.idempotency not in _IDEMPOTENCY_TIERS:
            raise ValueError(
                f"idempotency must be one of {sorted(_IDEMPOTENCY_TIERS)}, got {self.idempotency!r}"
            )
        object.__setattr__(self, "risk", _RISK_ALIASES.get(self.risk, self.risk))
        if self.risk not in _RISKS:
            raise ValueError(f"risk must be one of {sorted(_RISKS)}, got {self.risk!r}")
        if self.taint_returns not in _TAINT_LABELS:
            raise ValueError(
                f"taint_returns must be one of {sorted(_TAINT_LABELS)}, got {self.taint_returns!r}"
            )
        if self.timeout_ms is not None:
            if isinstance(self.timeout_ms, bool) or not isinstance(self.timeout_ms, (int, float)):
                raise ValueError("timeout_ms must be a number of milliseconds or None")
            if self.timeout_ms < 0:
                raise ValueError("timeout_ms must be >= 0")

    @property
    def tool_id(self) -> str:
        return self.name

    @property
    def input(self) -> Any:
        return self.input_spec

    @property
    def output(self) -> Any:
        return self.output_spec

    def __call__(self, fn: Handler) -> "ToolDef":
        """Decorator form: attach a handler to this definition."""
        return dataclasses.replace(self, handler=fn)

    def input_schema(self) -> dict[str, Any]:
        return _schema_for_spec(self.input_spec)

    def output_schema(self) -> dict[str, Any]:
        return _schema_for_spec(self.output_spec)

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "tool_id": self.name,
            "description": self.description,
            "risk": self.risk,
            "idempotency": self.idempotency,
            "taint_returns": self.taint_returns,
            "timeout_ms": self.timeout_ms,
            "input_schema": self.input_schema(),
            "output_schema": self.output_schema(),
        }


def define_tool(
    _fn: Any = None,
    /,
    *,
    name: Optional[str] = None,
    tool_id: Optional[str] = None,
    input: Any = None,
    output: Any = None,
    input_model: Any = None,
    output_model: Any = None,
    risk: str = "write_reversible",
    idempotency: str = "idempotent",
    taint_returns: str = "tainted",
    timeout_ms: Optional[float] = None,
    dry_run: Optional[Handler] = None,
    handler: Optional[Handler] = None,
    description: str = "",
) -> ToolDef:
    """Define a server tool.

    All of these forms work::

        tool = define_tool(name="echo", input=EchoIn, handler=echo)

        @define_tool(name="echo", input=EchoIn)
        async def echo(ctx, args): ...

        @define_tool
        async def echo(ctx, args): ...   # name from __name__

    ``handler`` is ``async (ctx, input_dict) -> dict`` (sync callables
    returning a dict are tolerated). ``dry_run`` is an optional preview
    handler with the same signature.
    """
    resolved_name = tool_id or name
    resolved_handler = handler
    if isinstance(_fn, str):
        resolved_name = resolved_name or _fn
    elif _fn is not None:
        if resolved_handler is None and callable(_fn):
            resolved_handler = _fn
        resolved_name = resolved_name or getattr(_fn, "__name__", None)
    if not resolved_name:
        raise TypeError("define_tool requires a tool name")
    return ToolDef(
        name=str(resolved_name),
        handler=resolved_handler,
        input_spec=input_model if input_model is not None else input,
        output_spec=output_model if output_model is not None else output,
        risk=risk,
        idempotency=idempotency,
        taint_returns=taint_returns,
        timeout_ms=timeout_ms,
        dry_run_handler=dry_run,
        description=description,
    )


def _coerce_tool(tool: Any) -> ToolDef:
    """Accept a ToolDef or a duck-typed ref (e.g. sdk-py ToolRef)."""
    if isinstance(tool, ToolDef):
        return tool
    name = getattr(tool, "name", None) or getattr(tool, "tool_id", None)
    if not isinstance(name, str) or not name:
        raise TypeError(f"tool {tool!r} has no usable name/tool_id")
    input_spec = getattr(tool, "input_model", None)
    if input_spec is None:
        input_spec = getattr(tool, "input", None)
    output_spec = getattr(tool, "output_model", None)
    if output_spec is None:
        output_spec = getattr(tool, "output", None)
    dry_handler = getattr(tool, "dry_run_handler", None)
    if dry_handler is None:
        candidate = getattr(tool, "dry_run", None)
        dry_handler = candidate if callable(candidate) else None
    return ToolDef(
        name=name,
        handler=getattr(tool, "handler", None),
        input_spec=input_spec,
        output_spec=output_spec,
        risk=getattr(tool, "risk", "write_reversible") or "write_reversible",
        idempotency=getattr(tool, "idempotency", None) or "idempotent",
        taint_returns=getattr(tool, "taint_returns", None) or "tainted",
        timeout_ms=getattr(tool, "timeout_ms", None),
        dry_run_handler=dry_handler,
        description=getattr(tool, "description", "") or "",
    )


class IdempotencyStore:
    """In-memory ``(tool_id, effective_key) -> result`` cache with TTL.

    The server passes an effective key of ``<caller_key>:<args_fingerprint>``
    (L-6), so reusing a key with different arguments never replays another
    call's result; tenant/run scoping remains the caller's responsibility.
    Expiry is judged by the injected ``clock`` (monotonic seconds by
    default). Expired entries are evicted lazily on access. Results are
    deep-copied in and out so callers cannot mutate cached values.
    """

    def __init__(
        self,
        ttl_s: float = 300.0,
        clock: Optional[Callable[[], float]] = None,
    ) -> None:
        self._ttl_s = float(ttl_s)
        self._clock: Callable[[], float] = clock if clock is not None else time.monotonic
        self._entries: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}

    @property
    def ttl_s(self) -> float:
        return self._ttl_s

    def get(self, tool_id: str, key: str) -> Optional[dict[str, Any]]:
        entry = self._entries.get((tool_id, key))
        if entry is None:
            return None
        expires_at, result = entry
        if self._clock() >= expires_at:
            del self._entries[(tool_id, key)]
            return None
        return copy.deepcopy(result)

    def put(self, tool_id: str, key: str, result: dict[str, Any]) -> None:
        self._entries[(tool_id, key)] = (
            self._clock() + self._ttl_s,
            copy.deepcopy(result),
        )

    def __len__(self) -> int:
        return len(self._entries)

    def clear(self) -> None:
        self._entries.clear()


class ToolServer:
    """In-memory dispatch over a set of :class:`ToolDef`\\ s.

    ``on_progress``, when given, is called as ``on_progress(tool_id,
    message)`` for every ``ctx.progress(...)`` in call order.
    """

    def __init__(
        self,
        tools: Iterable[Any] = (),
        *,
        idempotency_store: Optional[IdempotencyStore] = None,
        idempotency_ttl_s: float = 300.0,
        clock: Optional[Callable[[], float]] = None,
        on_progress: Optional[Callable[[str, Any], None]] = None,
    ) -> None:
        self._store = (
            idempotency_store
            if idempotency_store is not None
            else IdempotencyStore(ttl_s=idempotency_ttl_s, clock=clock)
        )
        self._on_progress = on_progress
        self._tools: dict[str, ToolDef] = {}
        self._stats: dict[str, dict[str, int]] = {}
        for tool in tools:
            self.register(tool)

    @property
    def idempotency_store(self) -> IdempotencyStore:
        return self._store

    # -- registration -----------------------------------------------------

    def register(self, tool: Any) -> ToolDef:
        definition = _coerce_tool(tool)
        if definition.name in self._tools:
            raise ValueError(f"duplicate tool name {definition.name!r}")
        self._tools[definition.name] = definition
        self._stats[definition.name] = {
            "calls": 0,
            "executions": 0,
            "replays": 0,
            "errors": 0,
            "dry_runs": 0,
            "deadline_exceeded": 0,
        }
        return definition

    def add_tool(self, tool: Any) -> ToolDef:
        return self.register(tool)

    def get_tool(self, name: str) -> Optional[ToolDef]:
        return self._tools.get(name)

    def list_tools(self) -> list[ToolDef]:
        return list(self._tools.values())

    def tool_defs(self) -> list[dict[str, Any]]:
        return [tool.to_dict() for tool in self._tools.values()]

    def stats(self) -> dict[str, dict[str, int]]:
        return {name: dict(counters) for name, counters in self._stats.items()}

    # -- internals ----------------------------------------------------------

    def _bump(self, tool_id: str, field_name: str) -> None:
        counters = self._stats.get(tool_id)
        if counters is not None:
            counters[field_name] = counters.get(field_name, 0) + 1

    def _error_envelope(
        self,
        tool_id: Optional[str],
        code: str,
        message: str,
        *,
        retryable: bool = False,
        progress: Optional[list[Any]] = None,
        error_type: Optional[str] = None,
    ) -> dict[str, Any]:
        if tool_id is not None:
            self._bump(tool_id, "errors")
        error: dict[str, Any] = {
            "code": code,
            "message": message,
            "retryable": retryable,
        }
        if error_type is not None:
            error["error_type"] = error_type
        return {
            "ok": False,
            "tool_id": tool_id,
            "error": error,
            "progress": copy.deepcopy(progress) if progress else [],
        }

    def _emit_progress(self, tool_id: str, message: Any) -> None:
        if self._on_progress is None:
            return
        try:
            self._on_progress(tool_id, copy.deepcopy(message))
        except Exception:
            pass

    # -- dispatch -----------------------------------------------------------

    async def call(self, request: Mapping[str, Any]) -> dict[str, Any]:
        """Dispatch one tool call. Never raises for tool-level failures."""
        if not isinstance(request, Mapping):
            return self._error_envelope(
                None, "invalid_request", "request must be an object"
            )
        raw_name = request.get("tool_id", request.get("name", request.get("toolId")))
        if not isinstance(raw_name, str) or not raw_name:
            return self._error_envelope(
                None, "invalid_request", "request requires a non-empty tool_id or name"
            )
        tool = self._tools.get(raw_name)
        if tool is None:
            return self._error_envelope(
                raw_name, "not_found", f"unknown tool {raw_name!r}"
            )
        self._bump(tool.name, "calls")

        # Args: must be an object when present (None/missing means {}).
        if "args" in request:
            args_raw = request["args"]
        elif "arguments" in request:
            args_raw = request["arguments"]
        elif "input" in request:
            args_raw = request["input"]
        else:
            args_raw = {}
        if args_raw is None:
            args: dict[str, Any] = {}
        elif not isinstance(args_raw, dict):
            return self._error_envelope(
                tool.name,
                "invalid_argument",
                f"args must be an object, got {type(args_raw).__name__}",
            )
        else:
            args = dict(args_raw)

        # Labels.
        labels_raw = request.get("labels", [])
        if labels_raw is None:
            labels: list[str] = []
        elif isinstance(labels_raw, (list, tuple)) and all(
            isinstance(item, str) for item in labels_raw
        ):
            labels = list(labels_raw)
        else:
            return self._error_envelope(
                tool.name,
                "invalid_argument",
                "labels must be a list of strings",
            )

        # Idempotency key.
        key_raw = request.get("idempotency_key", request.get("idempotencyKey"))
        if key_raw is not None and (not isinstance(key_raw, str) or not key_raw):
            return self._error_envelope(
                tool.name,
                "invalid_argument",
                "idempotency_key must be a non-empty string",
            )
        idempotency_key: Optional[str] = key_raw

        # Effective timeout: minimum of tool timeout and request budget.
        candidates: list[float] = []
        if tool.timeout_ms is not None:
            candidates.append(float(tool.timeout_ms))
        for field_name in ("deadline_ms", "deadlineMs", "timeout_ms", "timeoutMs"):
            if field_name in request:
                raw_budget = request[field_name]
                if (
                    isinstance(raw_budget, bool)
                    or not isinstance(raw_budget, (int, float))
                    or raw_budget < 0
                ):
                    return self._error_envelope(
                        tool.name,
                        "invalid_argument",
                        f"{field_name} must be a non-negative number of milliseconds",
                    )
                candidates.append(float(raw_budget))
        if "deadline" in request:
            raw_deadline = request["deadline"]
            deadline_epoch_ms: Optional[float] = None
            if isinstance(raw_deadline, bool):
                deadline_epoch_ms = None
            elif isinstance(raw_deadline, (int, float)):
                deadline_epoch_ms = float(raw_deadline)
            elif isinstance(raw_deadline, str) and raw_deadline:
                try:
                    parsed_dt = datetime.fromisoformat(
                        raw_deadline.replace("Z", "+00:00")
                    )
                except ValueError:
                    parsed_dt = None
                if parsed_dt is not None:
                    if parsed_dt.tzinfo is None:
                        parsed_dt = parsed_dt.replace(tzinfo=timezone.utc)
                    deadline_epoch_ms = parsed_dt.timestamp() * 1000.0
            if deadline_epoch_ms is None:
                return self._error_envelope(
                    tool.name,
                    "invalid_argument",
                    "deadline must be epoch milliseconds or an ISO timestamp",
                )
            remaining_ms = deadline_epoch_ms - time.time() * 1000.0
            candidates.append(max(0.0, remaining_ms))
        effective_timeout_ms: Optional[float] = min(candidates) if candidates else None

        dry_raw = request.get("dry_run", request.get("dryRun", False))
        dry_run = bool(dry_raw)

        validation_message = _validate_args(tool, args)
        if validation_message is not None:
            return self._error_envelope(
                tool.name, "invalid_argument", validation_message
            )

        if tool.idempotency == "idempotent_with_key" and not idempotency_key and not dry_run:
            return self._error_envelope(
                tool.name,
                "idempotency_key_required",
                f"tool {tool.name!r} is idempotent_with_key and requires an idempotency_key",
            )

        # Idempotent replay (never for dry-run or non_idempotent tools).
        # L-6: effective key mixes in an args fingerprint.
        effective_key: Optional[str] = (
            f"{idempotency_key}:{_args_fingerprint(args)}" if idempotency_key is not None else None
        )
        if (
            effective_key is not None
            and tool.idempotency in ("idempotent", "idempotent_with_key")
            and not dry_run
        ):
            cached = self._store.get(tool.name, effective_key)
            if cached is not None:
                self._bump(tool.name, "replays")
                return {
                    "ok": True,
                    "tool_id": tool.name,
                    "result": cached,
                    "dry_run": False,
                    "replayed": True,
                    "progress": [],
                }

        deadline = (
            time.time() * 1000.0 + effective_timeout_ms
            if effective_timeout_ms is not None
            else None
        )
        def _progress_callback(message: Any, _tool_id: str = tool.name) -> None:
            self._emit_progress(_tool_id, message)

        ctx = ToolContext(
            tool_id=tool.name,
            idempotency_key=idempotency_key,
            deadline=deadline,
            timeout_ms=effective_timeout_ms,
            dry_run=dry_run,
            labels=labels,
            _on_progress=_progress_callback,
        )

        # Handler selection, including dry-run semantics.
        handler_to_run: Optional[Handler] = None
        simulated = False
        if dry_run:
            self._bump(tool.name, "dry_runs")
            if tool.dry_run_handler is not None:
                handler_to_run = tool.dry_run_handler
            elif tool.risk == "read":
                handler_to_run = tool.handler
            else:
                simulated = True
        else:
            handler_to_run = tool.handler

        if simulated:
            return {
                "ok": True,
                "tool_id": tool.name,
                "result": {"dry_run": True},
                "dry_run": True,
                "replayed": False,
                "progress": ctx.progress_log,
            }

        if handler_to_run is None:
            return self._error_envelope(
                tool.name,
                "tool_failed",
                f"tool {tool.name!r} has no handler registered",
                progress=ctx.progress_log,
            )

        self._bump(tool.name, "executions")
        try:
            outcome: Union[dict[str, Any], Awaitable[dict[str, Any]]] = handler_to_run(
                ctx, dict(args)
            )
            if inspect.isawaitable(outcome):
                if effective_timeout_ms is not None:
                    result: dict[str, Any] = await asyncio.wait_for(
                        outcome, effective_timeout_ms / 1000.0
                    )
                else:
                    result = await outcome
            else:
                result = outcome
        except asyncio.CancelledError:
            raise
        except TimeoutError:
            self._bump(tool.name, "deadline_exceeded")
            return self._error_envelope(
                tool.name,
                "deadline_exceeded",
                f"tool {tool.name!r} exceeded its deadline of {effective_timeout_ms} ms",
                retryable=True,
                progress=ctx.progress_log,
            )
        except Exception as exc:
            return self._error_envelope(
                tool.name,
                "tool_failed",
                str(exc) or type(exc).__name__,
                progress=ctx.progress_log,
                error_type=type(exc).__name__,
            )

        if not isinstance(result, dict):
            return self._error_envelope(
                tool.name,
                "tool_failed",
                f"handler for tool {tool.name!r} must return a dict, "
                f"got {type(result).__name__}",
                progress=ctx.progress_log,
            )

        try:
            result_copy = copy.deepcopy(result)
        except Exception as exc:
            return self._error_envelope(
                tool.name,
                "tool_failed",
                f"handler result for tool {tool.name!r} is not copyable: {exc}",
                progress=ctx.progress_log,
                error_type=type(exc).__name__,
            )

        if (
            effective_key is not None
            and tool.idempotency in ("idempotent", "idempotent_with_key")
            and not dry_run
        ):
            self._store.put(tool.name, effective_key, result_copy)

        return {
            "ok": True,
            "tool_id": tool.name,
            "result": result_copy,
            "dry_run": dry_run,
            "replayed": False,
            "progress": ctx.progress_log,
        }

    async def dispatch(self, request: Mapping[str, Any]) -> dict[str, Any]:
        """Alias for :meth:`call`."""
        return await self.call(request)
