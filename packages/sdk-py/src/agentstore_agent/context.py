"""AgentContext: the only capability handle passed to ``run(ctx)`` (05).

Stdlib-only shape (ADR-0016, pydantic deferred): ``ctx.input`` is a
plain JSON dict, or a dataclass instance when a dataclass/generated
model class is declared, or the result of a duck-typed
``model_validate``/``validate_python`` when the caller supplies such a
model object. ``ctx.now()`` returns an aware-UTC ``datetime`` anchored
to the run.start anchor (App.C asymmetry vs TS epoch-ms). Randomness
comes only from :mod:`agentstore_agent.prng`.

M3 surfaces (04 §5/§6/§15, 03 R-2 race groups): durable timers
(``sleep``/``sleep_until``, ``delay_ms`` authoritative on the wire),
signal/approval/timeout/child waits with ``group_id`` races and
``wait.cancel`` for losers, approvals with typed deny/expire/timeout
errors, LIFO saga compensations executed as steps, deterministic
``parallel``/``all``/``any``/``race``, ``scope``/``shield`` async
context managers, ``patched`` markers, ``continue_as_new`` segment
rollover, and checkpoint mode (step memoization off). Replay: a
recorded completion in history (timer fired, signal delivered,
approval resolved, patch marker, checkpoint written, …) resolves the
corresponding call without re-issuing the wire command or waiting.
M4 surfaces (04 rows 4-6, 05 section 6, App.C): ``ctx.memory``
(namespaces run/session/user/agent/team get/put/cas/delete/list/query
plus flat helpers and ``export_user``; recorded-command replay like
timers), ``ctx.artifacts`` (put bytes/str/async-iter/JSON/spillover,
get with offset/length, list/delete, spillover ``ref`` helper),
``ctx.ui`` (17 catalogue builders matching agent-ui.schema.json,
``render``/``patch``/``remove`` over ``ui.render``, ``notify_user``),
``ctx.context`` (pinned/evictable segments, wire-or-estimate token
budget labelled by source, recorded ``compact`` with artifact
offload), and handle-only ``ctx.secrets`` (``SecretHandle`` serializes
as ``{"$secret_ref": id}`` only in tool args; exposure in log/ui/model
raises). Children-spawn/request-input remain typed stubs (M5+).
"""

from __future__ import annotations

import asyncio
import base64
import copy
import dataclasses
from collections import deque
import hashlib
import inspect
import json
import re
import sys
import typing
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from enum import Enum
from typing import Any, AsyncIterator, ClassVar, Optional
from uuid import UUID

from .canonical import canonical_bytes, canonicalize, fingerprint_command, sha256_hex
from .errors import (
    AgentStoreError,
    AgentValidationError,
    ApprovalDeniedError,
    ApprovalExpiredError,
    ApprovalTimeoutError,
    ArtifactNotFoundError,
    ArtifactRangeInvalidError,
    ChildAgentFailedError,
    IdempotencyKeyRequiredError,
    InvalidArgumentError,
    MemoryCasConflictError,
    ModelOutputInvalidError,
    ModelTierNotDeclaredError,
    NotFoundError,
    PermissionDeniedError,
    PreconditionFailedError,
    ProtocolError,
    SagaIncompleteError,
    SecretDeniedError,
    SecretExposureError,
    StepFailedError,
    StepTimeoutError,
    TaintViolationError,
    ToolNotDeclaredError,
    UnsupportedError,
    WaitTimeoutError,
    error_body_from_wire,
)
from .prng import DetRandom, create_det_random

__all__ = [
    "AgentContext",
    "RunMeta",
    "ModelResult",
    "ModelChunk",
    "EmbedResult",
    "RankedItem",
    "RerankResult",
    "SignalRef",
    "SignalDef",
    "define_signal",
    "TimeoutSource",
    "ApprovalRef",
    "ApprovalResult",
    "WaitResult",
    "ChildRef",
    "ChildHandle",
    "SagaEntry",
    "ContinueAsNewSignal",
    "extract_m3_history",
    "M3HistoryCache",
    "to_json_value",
    "convert_value",
    "validate_json_schema",
    "schema_for_model",
    "extract_step_cache",
    "extract_anchor",
    "parse_anchor_value",
    "TIER_ALIASES",
    "SecretHandle",
    "ArtifactRef",
    "MemoryEntry",
    "MemoryWriteResult",
    "MemoryListEntry",
    "MemoryListResult",
    "MemoryQueryResult",
    "MemoryExport",
    "ArtifactListResult",
    "ContextEntry",
    "TokenCount",
    "CompactResult",
    "NotifyResult",
    "M4HistoryCache",
    "extract_m4_history",
    "spillover_ref",
]

TIER_ALIASES = {"fast": "fast-small", "reasoning": "deep-reasoning"}


def _unsupported(what: str) -> UnsupportedError:
    return UnsupportedError(
        f"{what} is not implemented in agentstore-agent 0.1.0 "
        "(Python SDK, stdlib-only)"
    )


# ---------------------------------------------------------------------------
# M4 opaque handle types: secrets (ADR-0014) and artifact spillover refs
# (common.schema.json ArtifactRef: exactly {$artifact, sha256, bytes}).
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SecretHandle:
    """Opaque secret reference from ``secret.get`` (App.C: no ``.value``,
    no ``.present``). Serializes only as ``{"$secret_ref": handle_id}``
    in declared tool credential slots; ``repr``/``str`` never reveal it."""

    _handle_id: str = field(repr=False)
    __arp_labels__: ClassVar[tuple[str, ...]] = ("secret",)

    @property
    def handle_id(self) -> str:
        return self._handle_id

    @property
    def id(self) -> str:
        return self._handle_id

    def to_wire(self) -> dict[str, str]:
        return {"$secret_ref": self._handle_id}

    serialize = to_wire

    def __repr__(self) -> str:
        return "SecretHandle(***)"

    __str__ = __repr__


@dataclass
class ArtifactRef:
    """Typed artifact reference. ``to_wire()`` is the exact 3-key
    spillover object receivers verify against fetched content."""

    artifact_id: str = ""
    sha256: str = ""
    bytes: int = 0
    media_type: Optional[str] = None
    filename: Optional[str] = None
    created_at: Optional[str] = None
    labels: list[str] = field(default_factory=list)
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def id(self) -> str:
        return self.artifact_id

    @property
    def size_bytes(self) -> int:
        return self.bytes

    @property
    def size(self) -> int:
        return self.bytes

    @property
    def content_type(self) -> Optional[str]:
        return self.media_type

    @property
    def name(self) -> Optional[str]:
        return self.filename

    def to_wire(self) -> dict[str, Any]:
        if not isinstance(self.artifact_id, str) or not self.artifact_id:
            raise AgentValidationError("artifact ref requires a non-empty artifact_id")
        if not isinstance(self.sha256, str) or not re.fullmatch(r"[a-f0-9]{64}", self.sha256 or ""):
            raise AgentValidationError(
                "artifact ref requires a lowercase hex64 sha256",
                details={"artifact_id": self.artifact_id},
            )
        if not isinstance(self.bytes, int) or isinstance(self.bytes, bool) or self.bytes < 0:
            raise AgentValidationError("artifact ref requires a non-negative integer bytes")
        return {"$artifact": self.artifact_id, "sha256": self.sha256, "bytes": self.bytes}

    as_dict = to_wire
    ref_dict = to_wire

    def __getitem__(self, key: str) -> Any:
        aliases = {
            "$artifact": self.artifact_id,
            "artifact_id": self.artifact_id,
            "id": self.artifact_id,
            "sha256": self.sha256,
            "bytes": self.bytes,
            "media_type": self.media_type,
            "content_type": self.media_type,
            "filename": self.filename,
            "created_at": self.created_at,
            "labels": self.labels,
        }
        if key in aliases:
            return aliases[key]
        if key in self.raw:
            return self.raw[key]
        raise KeyError(key)


def spillover_ref(artifact_id: str, sha256: str, size_bytes: int) -> dict[str, Any]:
    """Build the exact spillover dict ``{"$artifact", "sha256", "bytes"}``."""
    return ArtifactRef(artifact_id=artifact_id, sha256=sha256, bytes=size_bytes).to_wire()


def _is_spillover_ref(value: Any) -> bool:
    return (
        isinstance(value, dict)
        and set(value.keys()) == {"$artifact", "sha256", "bytes"}
        and isinstance(value.get("$artifact"), str)
        and bool(value.get("$artifact"))
    )


# ---------------------------------------------------------------------------
# JSON conversion / schema helpers (stdlib only)
# ---------------------------------------------------------------------------


def to_json_value(value: Any, path: str = "$") -> Any:
    """Convert a Python value to a strict JSON value or raise."""
    if isinstance(value, SecretHandle):
        raise SecretExposureError(
            "secret handles must not be exposed outside declared tool credential slots",
            subcode="secret_exposure",
            details={"surface": "json"},
        )
    if isinstance(value, ArtifactRef):
        return value.to_wire()
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            raise AgentValidationError(f"{path}: non-finite number is not a JSON value")
        return value
    if isinstance(value, Enum):
        return to_json_value(value.value, path)
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for key, item in value.items():
            if not isinstance(key, str):
                raise AgentValidationError(f"{path}: object keys must be strings")
            out[key] = to_json_value(item, f"{path}.{key}")
        return out
    if isinstance(value, (list, tuple)):
        return [to_json_value(item, f"{path}[{i}]") for i, item in enumerate(value)]
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return {
            f.name: to_json_value(getattr(value, f.name), f"{path}.{f.name}")
            for f in dataclasses.fields(value)
            if f.name != "__arp_labels__"
        }
    model_dump = getattr(value, "model_dump", None)
    if callable(model_dump):
        return to_json_value(model_dump(), path)
    raise AgentValidationError(
        f"{path}: {type(value).__name__} is not a JSON value "
        "(use dict/list/primitives or a dataclass)"
    )


_SECURITY_LABELS = frozenset({"secret", "tainted", "pii", "trusted"})


def _branded_labels(value: Any) -> list[str]:
    """Labels carried by a branded value via ``__arp_labels__`` (App.C)."""
    raw: Any = getattr(value, "__arp_labels__", None)
    if raw is None:
        return []
    if isinstance(raw, str):
        return [raw]
    if isinstance(raw, (list, tuple, set, frozenset)):
        out: list[str] = []
        for item in raw:
            if not isinstance(item, str):
                raise AgentValidationError("__arp_labels__ entries must be strings")
            out.append(item)
        return out
    raise AgentValidationError("__arp_labels__ must be a string or iterable of strings")


def _validate_security_labels(labels: list[str]) -> list[str]:
    for label in labels:
        if label not in _SECURITY_LABELS:
            raise InvalidArgumentError(
                f"unknown security label {label!r} (allowed: {sorted(_SECURITY_LABELS)})",
                details={"label": label},
            )
    seen: set[str] = set()
    out: list[str] = []
    for label in labels:
        if label not in seen:
            seen.add(label)
            out.append(label)
    return out


def _split_labels_opt(explicit: Any, branded_source: Any = None) -> tuple[list[str], Optional[dict[str, str]]]:
    """Split a labels opt into (security labels, entry-labels map).

    List/tuple/set form is the wire security-label enum; dict form is
    the 05 entry/query label map. Branded ``__arp_labels__`` on the
    value union into the security list.
    """
    branded = _validate_security_labels(_branded_labels(branded_source)) if branded_source is not None else []
    if explicit is None:
        return branded, None
    if isinstance(explicit, dict):
        entry: dict[str, str] = {}
        for key, item in explicit.items():
            if not isinstance(key, str) or not key or not isinstance(item, str):
                raise InvalidArgumentError("labels map keys and values must be non-empty strings")
            entry[key] = item
        return branded, entry
    if isinstance(explicit, str):
        seq = [explicit]
    elif isinstance(explicit, (list, tuple, set, frozenset)):
        seq = list(explicit)
    else:
        raise InvalidArgumentError("labels must be a list of security labels or a str->str map")
    for item in seq:
        if not isinstance(item, str):
            raise InvalidArgumentError("labels entries must be strings")
    merged = _validate_security_labels([str(i) for i in seq] + branded)
    return merged, None


def _labels_wire_params(explicit: Any, branded_source: Any = None) -> dict[str, Any]:
    """Wire label fields for memory.put/cas and artifact.put params.

    Security labels ride ``labels`` (string[] enum); discovery label
    maps ride ``memory_labels`` (the key the runtime host tolerates and
    the TS SDK sends) — never in ``labels``, which hosts validate as
    the security-label enum.
    """
    security, entry = _split_labels_opt(explicit, branded_source)
    if entry is not None:
        params: dict[str, Any] = {"memory_labels": dict(entry)}
        if security:
            params["labels"] = list(security)
        return params
    if explicit is not None or security:
        return {"labels": list(security)}
    return {}


def _contains_secret(value: Any, _seen: Optional[set[int]] = None) -> bool:
    if isinstance(value, SecretHandle):
        return True
    if isinstance(value, dict) and set(value.keys()) == {"$secret_ref"}:
        return True
    if _seen is None:
        _seen = set()
    ident = id(value)
    if isinstance(value, (dict, list, tuple, set, frozenset)):
        if ident in _seen:
            return False
        _seen.add(ident)
        items: Any = value.values() if isinstance(value, dict) else list(value)
        return any(_contains_secret(item, _seen) for item in items)
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        if ident in _seen:
            return False
        _seen.add(ident)
        return any(_contains_secret(getattr(value, f.name), _seen) for f in dataclasses.fields(value))
    return False


def _assert_no_secret(value: Any, surface: str) -> None:
    """Exposure guard (ADR-0014): secret handles/${secret_ref} objects are
    valid ONLY in declared tool credential slots — never log/ui/model."""
    if _contains_secret(value):
        raise SecretExposureError(
            "secret material must not be exposed outside a declared tool credential slot",
            subcode="secret_exposure",
            details={"surface": surface},
        )


def _wire_json(value: Any, path: str = "$", _seen: Optional[set[int]] = None) -> Any:
    """Convert to a wire JSON value, serializing M4 handles correctly.

    SecretHandle -> {"$secret_ref": id}; ArtifactRef -> spillover dict.
    Raises AgentValidationError (an InvalidArgumentError) on any value
    that is not JSON-representable, including circular structures.
    """
    if isinstance(value, SecretHandle):
        return value.to_wire()
    if isinstance(value, ArtifactRef):
        return value.to_wire()
    if value is None or isinstance(value, (bool, str, int)):
        return value
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            raise AgentValidationError(f"{path}: non-finite number is not a JSON value")
        return value
    if _seen is None:
        _seen = set()
    ident = id(value)
    if isinstance(value, Enum):
        return _wire_json(value.value, path, _seen)
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, dict):
        if ident in _seen:
            raise AgentValidationError(f"{path}: circular structure is not a JSON value")
        _seen.add(ident)
        try:
            out: dict[str, Any] = {}
            for key, item in value.items():
                if not isinstance(key, str):
                    raise AgentValidationError(f"{path}: object keys must be strings")
                out[key] = _wire_json(item, f"{path}.{key}", _seen)
            return out
        finally:
            _seen.discard(ident)
    if isinstance(value, (list, tuple)):
        if ident in _seen:
            raise AgentValidationError(f"{path}: circular structure is not a JSON value")
        _seen.add(ident)
        try:
            return [_wire_json(item, f"{path}[{i}]", _seen) for i, item in enumerate(value)]
        finally:
            _seen.discard(ident)
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        if ident in _seen:
            raise AgentValidationError(f"{path}: circular structure is not a JSON value")
        _seen.add(ident)
        try:
            return {
                f.name: _wire_json(getattr(value, f.name), f"{path}.{f.name}", _seen)
                for f in dataclasses.fields(value)
                if f.name != "__arp_labels__"
            }
        finally:
            _seen.discard(ident)
    model_dump = getattr(value, "model_dump", None)
    if callable(model_dump):
        return _wire_json(model_dump(), path, _seen)
    raise AgentValidationError(
        f"{path}: {type(value).__name__} is not a JSON value "
        "(use dict/list/primitives or a dataclass)"
    )


def _validate_json_value(value: Any, what: str = "value") -> Any:
    """JSON-serializability gate via canonicalize (memory/artifact values).

    Unserializable values raise InvalidArgumentError before any wire
    call; the returned value is the plain wire-JSON form.
    """
    try:
        wire = _wire_json(value)
        canonicalize(wire)
    except AgentValidationError:
        raise
    except (TypeError, ValueError) as exc:
        raise InvalidArgumentError(f"{what} is not JSON-serializable: {exc}") from exc
    return wire


def _json_equal(left: Any, right: Any) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return isinstance(left, bool) and isinstance(right, bool) and bool(left == right)
    return bool(left == right)


def validate_json_schema(value: Any, schema: Any) -> list[str]:
    """Minimal JSON-Schema validator for M2 agent/model schemas.

    Supports the common subset (type/required/properties/items/enum/
    const/bounds/pattern/combinators). ``$ref`` is rejected loudly —
    schemas in the contracts subset must not use it.
    """
    errors: list[str] = []
    _validate_schema(value, schema, "$", errors)
    return errors


def _schema_branch_errors(schema: Any, value: Any, path: str) -> list[str]:
    errors: list[str] = []
    _validate_schema(value, schema, path, errors)
    return errors


def _validate_schema(value: Any, schema: Any, path: str, errors: list[str]) -> None:
    if schema is True:
        return
    if schema is False:
        errors.append(f"{path}: value is not allowed")
        return
    if not isinstance(schema, dict):
        return
    if "$ref" in schema:
        errors.append(f"{path}: $ref schemas are not supported by the M2 validator")
        return
    if "const" in schema and not _json_equal(value, schema["const"]):
        errors.append(f"{path}: expected constant {schema['const']!r}")
    enum_values = schema.get("enum")
    if isinstance(enum_values, list) and not any(_json_equal(value, v) for v in enum_values):
        errors.append(f"{path}: value is not in enum")
    for key in ("anyOf", "oneOf"):
        branches = schema.get(key)
        if isinstance(branches, list) and branches:
            passes = sum(1 for b in branches if not _schema_branch_errors(b, value, path))
            if key == "anyOf" and passes == 0:
                errors.append(f"{path}: does not match any allowed schema")
            if key == "oneOf" and passes != 1:
                errors.append(f"{path}: must match exactly one allowed schema")
    all_of = schema.get("allOf")
    if isinstance(all_of, list):
        for branch in all_of:
            errors.extend(_schema_branch_errors(branch, value, path))
    if "not" in schema and not _schema_branch_errors(schema["not"], value, path):
        errors.append(f"{path}: must not match forbidden schema")

    raw_type = schema.get("type")
    type_names = [raw_type] if isinstance(raw_type, str) else list(raw_type) if isinstance(raw_type, list) else []
    if type_names:
        def _matches(name: str) -> bool:
            if name == "string":
                return isinstance(value, str)
            if name == "integer":
                return (isinstance(value, int) and not isinstance(value, bool)) or (
                    isinstance(value, float) and value.is_integer()
                )
            if name == "number":
                return isinstance(value, (int, float)) and not isinstance(value, bool)
            if name == "boolean":
                return isinstance(value, bool)
            if name == "null":
                return value is None
            if name == "array":
                return isinstance(value, list)
            if name == "object":
                return isinstance(value, dict)
            return False

        if not any(_matches(name) for name in type_names):
            errors.append(f"{path}: expected {' or '.join(str(n) for n in type_names)}")
            return

    if isinstance(value, str):
        if isinstance(schema.get("minLength"), int) and len(value) < schema["minLength"]:
            errors.append(f"{path}: string shorter than minLength {schema['minLength']}")
        if isinstance(schema.get("maxLength"), int) and len(value) > schema["maxLength"]:
            errors.append(f"{path}: string longer than maxLength {schema['maxLength']}")
        pattern = schema.get("pattern")
        if isinstance(pattern, str):
            try:
                if re.search(pattern, value) is None:
                    errors.append(f"{path}: string does not match pattern {pattern!r}")
            except re.error:
                pass
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if isinstance(schema.get("minimum"), (int, float)) and value < schema["minimum"]:
            errors.append(f"{path}: below minimum {schema['minimum']!r}")
        if isinstance(schema.get("maximum"), (int, float)) and value > schema["maximum"]:
            errors.append(f"{path}: above maximum {schema['maximum']!r}")
    if isinstance(value, list):
        if isinstance(schema.get("minItems"), int) and len(value) < schema["minItems"]:
            errors.append(f"{path}: fewer than minItems {schema['minItems']}")
        if isinstance(schema.get("maxItems"), int) and len(value) > schema["maxItems"]:
            errors.append(f"{path}: more than maxItems {schema['maxItems']}")
        items_schema = schema.get("items")
        if isinstance(items_schema, (dict, bool)):
            for i, item in enumerate(value):
                _validate_schema(item, items_schema, f"{path}[{i}]", errors)
    if isinstance(value, dict):
        required = schema.get("required")
        if isinstance(required, list):
            for name in required:
                if isinstance(name, str) and name not in value:
                    errors.append(f"{path}.{name}: missing required property")
        if isinstance(schema.get("minProperties"), int) and len(value) < schema["minProperties"]:
            errors.append(f"{path}: fewer than minProperties")
        if isinstance(schema.get("maxProperties"), int) and len(value) > schema["maxProperties"]:
            errors.append(f"{path}: more than maxProperties")
        properties = schema.get("properties")
        known: set[str] = set()
        if isinstance(properties, dict):
            known = set(properties.keys())
            for name, sub in properties.items():
                if name in value:
                    _validate_schema(value[name], sub, f"{path}.{name}", errors)
        additional = schema.get("additionalProperties", True)
        if additional is False:
            for name in sorted(value.keys()):
                if name not in known:
                    errors.append(f"{path}.{name}: unknown property")
        elif isinstance(additional, dict):
            for name in sorted(value.keys()):
                if name not in known:
                    _validate_schema(value[name], additional, f"{path}.{name}", errors)


def _resolved_hints(cls: type) -> dict[str, Any]:
    try:
        return typing.get_type_hints(cls)
    except Exception:
        return {}


def _annotation_schema(annotation: Any, cls: Optional[type] = None) -> dict[str, Any]:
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
    origin = typing.get_origin(annotation) if not isinstance(annotation, str) else None
    if origin is list or annotation == "list":
        return {"type": "array"}
    if origin is list:
        args = typing.get_args(annotation)
        return {"type": "array", "items": _annotation_schema(args[0], cls) if args else {}}
    if isinstance(annotation, str) and annotation.startswith("list[") and annotation.endswith("]"):
        inner = annotation[5:-1]
        resolved = _resolve_named(inner, cls)
        return {"type": "array", "items": _annotation_schema(resolved, cls)}
    if annotation is typing.Any or annotation is object:
        return {}
    if isinstance(annotation, type) and dataclasses.is_dataclass(annotation):
        return schema_for_model(annotation)
    if isinstance(annotation, str):
        resolved = _resolve_named(annotation, cls)
        if resolved is not None and resolved is not annotation:
            return _annotation_schema(resolved, cls)
    return {}


def _resolve_named(name: str, cls: Optional[type]) -> Any:
    name = name.strip()
    if cls is not None:
        module = sys.modules.get(cls.__module__)
        if module is not None:
            candidate = getattr(module, name, None)
            if candidate is not None:
                return candidate
    return {"str": str, "int": int, "float": float, "bool": bool, "dict": dict, "list": list}.get(name)


def schema_for_model(model: Any) -> dict[str, Any]:
    """Best-effort JSON Schema for a dataclass / model_json_schema model."""
    if isinstance(model, dict):
        return copy.deepcopy(model)
    json_schema = getattr(model, "model_json_schema", None)
    if callable(json_schema):
        try:
            schema = json_schema()
            if isinstance(schema, dict):
                return schema
        except Exception:
            pass
    if isinstance(model, type) and dataclasses.is_dataclass(model):
        hints = _resolved_hints(model)
        properties: dict[str, Any] = {}
        required: list[str] = []
        for f in dataclasses.fields(model):
            annotation = hints.get(f.name, f.type)
            properties[f.name] = _annotation_schema(annotation, model)
            if f.default is dataclasses.MISSING and f.default_factory is dataclasses.MISSING:
                required.append(f.name)
        schema_out: dict[str, Any] = {"type": "object", "properties": properties}
        if required:
            schema_out["required"] = required
        return schema_out
    return {}


def _generated_validator(model: Any) -> Any:
    """Find a generated-py ``validate_<ClassName>`` beside a model class."""
    if not isinstance(model, type):
        return None
    module = sys.modules.get(model.__module__)
    if module is None:
        return None
    fn = getattr(module, f"validate_{model.__name__}", None)
    return fn if callable(fn) else None


def _convert_for_annotation(value: Any, annotation: Any, cls: Optional[type] = None) -> Any:
    if annotation is None or annotation is typing.Any or annotation is object:
        return to_json_value(value)
    if isinstance(annotation, str):
        annotation = _resolve_named(annotation, cls) if _resolve_named(annotation, cls) is not None else annotation
        if isinstance(annotation, str):
            # Unresolved forward reference: accept the JSON value as-is.
            if annotation in ("str", "int", "float", "bool", "dict", "list"):
                annotation = {"str": str, "int": int, "float": float, "bool": bool, "dict": dict, "list": list}[annotation]
            else:
                return to_json_value(value)
    origin = typing.get_origin(annotation)
    if origin is typing.Union:
        args = typing.get_args(annotation)
        if value is None and type(None) in args:
            return None
        for arg in args:
            if arg is type(None):
                continue
            try:
                return _convert_for_annotation(value, arg, cls)
            except AgentValidationError:
                continue
        raise AgentValidationError(f"value {value!r} matches no union member")
    if origin is list or annotation is list:
        if not isinstance(value, list):
            raise AgentValidationError(f"expected array, got {type(value).__name__}")
        item_type = typing.get_args(annotation)[0] if origin is list and typing.get_args(annotation) else None
        if item_type is None:
            return to_json_value(value)
        return [_convert_for_annotation(item, item_type, cls) for item in value]
    if origin is dict or annotation is dict:
        if not isinstance(value, dict):
            raise AgentValidationError(f"expected object, got {type(value).__name__}")
        return to_json_value(value)
    if annotation is bool:
        if not isinstance(value, bool):
            raise AgentValidationError(f"expected boolean, got {type(value).__name__}")
        return value
    if annotation is int:
        if not isinstance(value, int) or isinstance(value, bool):
            raise AgentValidationError(f"expected integer, got {type(value).__name__}")
        return value
    if annotation is float:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise AgentValidationError(f"expected number, got {type(value).__name__}")
        return float(value)
    if annotation is str:
        if not isinstance(value, str):
            raise AgentValidationError(f"expected string, got {type(value).__name__}")
        return value
    if isinstance(annotation, type) and dataclasses.is_dataclass(annotation):
        return _dataclass_from_dict(annotation, value)
    return value


def _dataclass_from_dict(cls: type, value: Any) -> Any:
    if isinstance(value, cls):
        return value
    if not isinstance(value, dict):
        raise AgentValidationError(
            f"expected object for {cls.__name__}, got {type(value).__name__}"
        )
    hints = _resolved_hints(cls)
    values: dict[str, Any] = {}
    missing: list[str] = []
    for f in dataclasses.fields(cls):
        if not f.init:
            continue
        if f.name in value:
            values[f.name] = _convert_for_annotation(value[f.name], hints.get(f.name, f.type), cls)
        elif f.default is dataclasses.MISSING and f.default_factory is dataclasses.MISSING:
            missing.append(f.name)
    if missing:
        raise AgentValidationError(
            f"{cls.__name__}: missing required field(s): {', '.join(missing)}",
            details={"missing": missing},
        )
    return cls(**values)


def convert_value(value: Any, model_spec: Any) -> Any:
    """Validate/convert a JSON value against a declared model spec.

    Specs: None (plain JSON), a JSON-Schema dict, a dataclass class
    (with generated-py ``validate_<Name>`` honored when present beside
    the class), or a duck-typed validator object (``model_validate`` /
    ``validate_python`` / ``validate``).
    """
    if model_spec is None:
        return to_json_value(value)
    if isinstance(model_spec, dict):
        errors = validate_json_schema(value, model_spec)
        if errors:
            raise AgentValidationError(
                "value does not match declared schema: " + "; ".join(errors),
                details={"errors": errors},
            )
        return to_json_value(value)
    validator = _generated_validator(model_spec)
    if validator is not None and isinstance(value, dict):
        try:
            validation_errors = validator(value)
        except Exception:
            validation_errors = None
        if isinstance(validation_errors, list) and validation_errors:
            raise AgentValidationError(
                "value failed generated validator: "
                + "; ".join(str(e) for e in validation_errors),
                details={"errors": [str(e) for e in validation_errors]},
            )
    model_validate = getattr(model_spec, "model_validate", None)
    if callable(model_validate):
        try:
            return model_validate(value)
        except AgentValidationError:
            raise
        except Exception as exc:
            raise AgentValidationError(f"input failed model validation: {exc}") from exc
    validate_python = getattr(model_spec, "validate_python", None)
    if callable(validate_python):
        try:
            return validate_python(value)
        except AgentValidationError:
            raise
        except Exception as exc:
            raise AgentValidationError(f"input failed model validation: {exc}") from exc
    if isinstance(model_spec, type):
        if isinstance(value, model_spec):
            return value
        if dataclasses.is_dataclass(model_spec):
            return _dataclass_from_dict(model_spec, value)
        if isinstance(value, dict):
            try:
                return model_spec(**value)
            except TypeError as exc:
                raise AgentValidationError(
                    f"value does not match model {model_spec.__name__}: {exc}"
                ) from exc
        raise AgentValidationError(
            f"value does not match model {model_spec.__name__} "
            f"(got {type(value).__name__})"
        )
    validate = getattr(model_spec, "validate", None)
    if callable(validate):
        try:
            result = validate(value)
        except AgentValidationError:
            raise
        except Exception as exc:
            raise AgentValidationError(f"input failed model validation: {exc}") from exc
        if isinstance(result, list) and result:
            raise AgentValidationError(
                "value failed validation: " + "; ".join(str(e) for e in result),
                details={"errors": [str(e) for e in result]},
            )
        return result
    raise AgentValidationError(f"unsupported model spec {type(model_spec).__name__}")


# ---------------------------------------------------------------------------
# Anchor / history extraction
# ---------------------------------------------------------------------------

_ANCHOR_KEYS = (
    "started_at", "event_time", "run_started_at", "anchored_at", "anchor_time",
    "now", "timestamp", "epoch_ms", "now_ms", "started_at_ms",
)


def parse_anchor_value(value: Any) -> Optional[datetime]:
    """Parse an RFC3339 string or epoch number (ms if > 1e11, else seconds)."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        seconds = value / 1000.0 if abs(value) > 1e11 else float(value)
        try:
            return datetime.fromtimestamp(seconds, tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return None
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            return parse_anchor_value(float(text))
        except ValueError:
            pass
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return None
        return parsed.astimezone(timezone.utc) if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    return None


def extract_anchor(
    params: Optional[dict[str, Any]] = None,
    run_context: Optional[dict[str, Any]] = None,
    events: Optional[list[Any]] = None,
) -> Optional[datetime]:
    """Find the history anchor: run.start params win, then run_context,
    then the first history event's recorded/started time."""
    for source in (params, run_context):
        if isinstance(source, dict):
            for key in _ANCHOR_KEYS:
                parsed = parse_anchor_value(source.get(key))
                if parsed is not None:
                    return parsed
            replay_info = source.get("replay_info")
            if isinstance(replay_info, dict):
                for key in ("started_at", "event_time", "run_started_at"):
                    parsed = parse_anchor_value(replay_info.get(key))
                    if parsed is not None:
                        return parsed
    for event in events or []:
        if not isinstance(event, dict):
            continue
        for key in ("recorded_at", "event_time", "started_at", "time", "timestamp"):
            parsed = parse_anchor_value(event.get(key))
            if parsed is not None:
                return parsed
        payload = event.get("payload")
        if isinstance(payload, dict):
            for key in _ANCHOR_KEYS + ("recorded_at",):
                parsed = parse_anchor_value(payload.get(key))
                if parsed is not None:
                    return parsed
    return None


def extract_step_cache(
    events: Optional[list[Any]] = None,
    direct_cache: Optional[dict[str, Any]] = None,
) -> tuple[dict[str, Any], dict[str, Optional[datetime]]]:
    """Build the resume step cache: {step_path: result} (+ event times).

    Accepts history events of shape
    ``{kind: "step.completed", step_path, payload: {result}}`` (and
    tolerant variants: top-level ``result``/``output``/``value``), plus a
    direct ``{step_path: result}`` mapping (values may be bare results
    or ``{"result": ..., "recorded_at": ...}`` wrappers).
    """
    cache: dict[str, Any] = {}
    times: dict[str, Optional[datetime]] = {}

    def _record(step_path: Any, result: Any, recorded_at: Any) -> None:
        if isinstance(step_path, str) and step_path:
            cache[step_path] = copy.deepcopy(result)
            parsed = parse_anchor_value(recorded_at)
            if parsed is not None:
                times[step_path] = parsed

    if isinstance(direct_cache, dict):
        for cache_path, entry in direct_cache.items():
            if isinstance(entry, dict) and "result" in entry and set(entry.keys()) <= {"result", "recorded_at", "value", "output"}:
                _record(cache_path, entry.get("result", entry.get("value", entry.get("output"))), entry.get("recorded_at"))
            else:
                _record(cache_path, entry, None)

    for event in events or []:
        if not isinstance(event, dict):
            continue
        kind = str(event.get("kind") or event.get("type") or "")
        raw_payload = event.get("payload")
        payload: dict[str, Any] = dict(raw_payload) if isinstance(raw_payload, dict) else {}
        step_path: Any = (
            event.get("step_path") or event.get("stepPath")
            or payload.get("step_path") or payload.get("stepPath")
        )
        if not isinstance(step_path, str) or not step_path:
            continue
        # command.scheduled events record commands, not completions.
        if "scheduled" in kind and "completed" not in kind:
            continue
        result: Any = _MISSING_RESULT
        for source in (event, payload):
            for key in ("result", "value", "output"):
                if key in source:
                    result = source[key]
                    break
            if result is not _MISSING_RESULT:
                break
        if result is _MISSING_RESULT:
            continue
        if kind and "completed" not in kind and "result" not in event and "result" not in payload:
            # Unknown kind without a completion marker: still accept an
            # explicit result field (tolerant resume shapes), recorded above.
            pass
        _record(step_path, result, event.get("recorded_at") or payload.get("recorded_at"))
    return cache, times


_MISSING_RESULT: Any = object()


# ---------------------------------------------------------------------------
# M3 history extraction (timers / signals / approvals / children / patches /
# checkpoints / saga registrations / segment close), tolerant of the wire
# shapes in 03 §6.5.6/§6.14 and command.scheduled result envelopes.
# ---------------------------------------------------------------------------


@dataclass
class M3HistoryCache:
    """Recorded M3 completions extracted from a history prefix."""

    timers_by_id: dict[str, dict[str, Any]] = field(default_factory=dict)
    timers_by_path: dict[str, dict[str, Any]] = field(default_factory=dict)
    timers_list: list[dict[str, Any]] = field(default_factory=list)
    signals_by_name: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    approvals_by_id: dict[str, dict[str, Any]] = field(default_factory=dict)
    approvals_list: list[dict[str, Any]] = field(default_factory=list)
    children_by_id: dict[str, dict[str, Any]] = field(default_factory=dict)
    patches: dict[str, bool] = field(default_factory=dict)
    checkpoints_list: list[dict[str, Any]] = field(default_factory=list)
    checkpoints_by_path: dict[str, dict[str, Any]] = field(default_factory=dict)
    continues_list: list[dict[str, Any]] = field(default_factory=list)
    saga_registrations: list[dict[str, Any]] = field(default_factory=list)
    cancelled_waits: set[str] = field(default_factory=set)


def _event_kind(event: dict[str, Any]) -> str:
    return str(event.get("kind") or event.get("type") or "")


def _event_merge(event: dict[str, Any]) -> dict[str, Any]:
    """payload fields overlaid by explicit top-level fields (top wins)."""
    merged: dict[str, Any] = {}
    payload = event.get("payload")
    if isinstance(payload, dict):
        merged.update(payload)
    for key, value in event.items():
        if key not in ("payload", "kind", "type"):
            merged[key] = value
    result = merged.get("result")
    if isinstance(result, dict):
        for key, value in result.items():
            merged.setdefault(key, value)
    return merged


def _step_path_of(event: dict[str, Any], merged: dict[str, Any]) -> str:
    for source in (merged, event):
        value = source.get("step_path") or source.get("stepPath")
        if isinstance(value, str) and value:
            return value
    return ""


def extract_m3_history(events: Optional[list[Any]]) -> M3HistoryCache:
    """Extract recorded M3 completions from history events (replay caches)."""
    cache = M3HistoryCache()
    for event in events or []:
        if not isinstance(event, dict):
            continue
        kind = _event_kind(event)
        merged = _event_merge(event)
        path = _step_path_of(event, merged)
        cmd_type = str(merged.get("command_type") or merged.get("command") or "")
        # command.scheduled envelopes carry the semantic type in payload.
        payload_raw: Any = event.get("payload")
        payload: dict[str, Any] = payload_raw if isinstance(payload_raw, dict) else {}
        if "scheduled" in kind:
            cmd_type = cmd_type or str(payload.get("type") or "")
        low = kind.lower()

        def _record_timer(entry: dict[str, Any]) -> None:
            cache.timers_list.append(entry)
            timer_id = entry.get("timer_id") or entry.get("id")
            if isinstance(timer_id, str) and timer_id:
                cache.timers_by_id[timer_id] = entry
            if path:
                cache.timers_by_path[path] = entry

        if "timer.fired" in low or "timer_fired" in low or (cmd_type == "timer.start" and ("fired" in low or "completed" in low)):
            _record_timer(dict(merged))
        elif cmd_type == "timer.start" and "completed" in low:
            _record_timer(dict(merged))
        if "signal.deliver" in low or "signal.received" in low or "signal_deliver" in low:
            name = merged.get("signal_name") or merged.get("name")
            if isinstance(name, str) and name:
                cache.signals_by_name.setdefault(name, []).append(dict(merged))
        if "approval.resolved" in low or "approval.decided" in low or "approval_resolved" in low:
            cache.approvals_list.append(dict(merged))
            for key in ("approval_id", "key", "id"):
                value = merged.get(key)
                if isinstance(value, str) and value:
                    cache.approvals_by_id[value] = dict(merged)
        if "child.completed" in low or "child_completed" in low:
            child_id = merged.get("child_run_id") or merged.get("run_id")
            if isinstance(child_id, str) and child_id:
                cache.children_by_id[child_id] = dict(merged)
        if "patch.marker" in low or "patch_marker" in low or "patched" in low or cmd_type == "patch.marker":
            patch_id = merged.get("patch_id") or merged.get("marker_id") or merged.get("id")
            flag: Any = merged.get("patched", merged.get("value", merged.get("result")))
            if isinstance(patch_id, str) and patch_id:
                if isinstance(flag, bool):
                    cache.patches[patch_id] = flag
                else:
                    cache.patches[patch_id] = cache.patches.get(patch_id, False)
        if "checkpoint" in low and ("writ" in low or "saved" in low or "save" in low or "stored" in low):
            entry = dict(merged)
            cache.checkpoints_list.append(entry)
            if path:
                cache.checkpoints_by_path[path] = entry
        if cmd_type == "checkpoint.save" and "completed" in low:
            entry = dict(merged)
            cache.checkpoints_list.append(entry)
            if path:
                cache.checkpoints_by_path[path] = entry
        if "continue_as_new" in low or "continued_as_new" in low or cmd_type == "run.continue_as_new":
            cache.continues_list.append(dict(merged))
        if "saga.register" in low or "saga_register" in low or cmd_type == "saga.register":
            cache.saga_registrations.append(dict(merged))
        if "wait.cancelled" in low or "wait_cancelled" in low:
            for key in ("wait_id", "group_id"):
                value = merged.get(key)
                if isinstance(value, str) and value:
                    cache.cancelled_waits.add(value)
        # Generic completed commands addressed by step_path: reuse as timer/
        # approval/checkpoint completions when their path names suggest it.
        if "completed" in low and path:
            head = path.split("/")[0]
            if head.startswith("timer"):
                _record_timer(dict(merged))
            elif head.startswith("checkpoint"):
                entry = dict(merged)
                if entry not in cache.checkpoints_list:
                    cache.checkpoints_list.append(entry)
                cache.checkpoints_by_path[path] = entry
    return cache


# ---------------------------------------------------------------------------
# M4 history extraction (memory/artifact recorded commands, tolerant of
# wire shapes: steps keyed by our allocated paths memory.*#n / artifact.*#n,
# "{kind: memory.put.completed, step_path, payload|result}", and
# command.scheduled envelopes with semantic type in payload).
# ---------------------------------------------------------------------------


@dataclass
class M4HistoryCache:
    """Recorded M4 completions extracted from a history prefix."""

    memory_by_path: dict[str, dict[str, Any]] = field(default_factory=dict)
    memory_by_op: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    artifacts_by_path: dict[str, dict[str, Any]] = field(default_factory=dict)
    artifacts_by_op: dict[str, list[dict[str, Any]]] = field(default_factory=dict)


def extract_m4_history(events: Optional[list[Any]]) -> M4HistoryCache:
    """Extract recorded memory/artifact completions from history events."""
    cache = M4HistoryCache()
    for event in events or []:
        if not isinstance(event, dict):
            continue
        kind = _event_kind(event)
        low = kind.lower()
        if "scheduled" in low and "completed" not in low:
            continue
        merged = _event_merge(event)
        path = _step_path_of(event, merged)
        cmd_type = str(merged.get("command_type") or merged.get("command") or "")
        payload_raw: Any = event.get("payload")
        payload: dict[str, Any] = payload_raw if isinstance(payload_raw, dict) else {}
        if "scheduled" in kind:
            cmd_type = cmd_type or str(payload.get("type") or "")
        op = ""
        for candidate in (cmd_type, str(payload.get("type") or "")):
            if candidate.startswith("memory.") or candidate.startswith("artifact."):
                op = candidate
                break
        if not op and path:
            for element in path.split("/"):
                if element.startswith("memory.") or element.startswith("artifact."):
                    op = re.sub(r"#\d+$", "", element)
                    break
        if not op:
            for needle, prefix in (("memory", "memory."), ("artifact", "artifact.")):
                if needle in low:
                    op = prefix + "get"
                    break
        if not op.startswith(("memory.", "artifact.")):
            continue
        if "completed" not in low and "result" not in merged and "error" not in merged:
            # Tolerant resume shapes: an explicit result/error field with a
            # memory/artifact path is accepted (step-cache extractor rule).
            if not path:
                continue
        entry = dict(merged)
        if path:
            entry.setdefault("step_path", path)
        by_path = cache.memory_by_path if op.startswith("memory.") else cache.artifacts_by_path
        by_op = cache.memory_by_op if op.startswith("memory.") else cache.artifacts_by_op
        by_op.setdefault(op, []).append(entry)
        if path:
            by_path[path] = entry
    return cache


# ---------------------------------------------------------------------------
# M3 public value types
# ---------------------------------------------------------------------------


class ContinueAsNewSignal(Exception):
    """Control-flow signal raised by ``ctx.continue_as_new`` (never returns).

    ``serve()`` catches this and does not emit run.complete/run.fail: the
    ``run.continue_as_new`` wire request already closed the segment.
    """

    def __init__(
        self,
        state: Any = None,
        *,
        new_run_id: Optional[str] = None,
        carry_memory: bool = False,
        carry_budget: bool = False,
        raw: Optional[dict[str, Any]] = None,
    ) -> None:
        self.state = state
        self.new_run_id = new_run_id
        self.carry_memory = carry_memory
        self.carry_budget = carry_budget
        self.raw: dict[str, Any] = dict(raw) if raw else {}
        super().__init__("continue_as_new: segment closed, successor created")


@dataclass(frozen=True)
class SignalRef:
    """A declared signal type (05 P-34, minimal M3 shape).

    ``validator`` is either a callable ``(payload) -> validated`` (checked
    at send/wait boundaries; returning False or a list of errors, or
    raising, fails validation) or a model/JSON-Schema spec understood by
    :func:`convert_value`. ``schema`` is an alias slot for the same spec.
    """

    name: str
    validator: Any = None
    schema: Any = None

    @property
    def signal_name(self) -> str:
        return self.name

    def validate(self, payload: Any) -> Any:
        spec = self.schema if self.schema is not None else self.validator
        if spec is None:
            return to_json_value(payload) if payload is not None else None
        if callable(spec) and not isinstance(spec, type) and not hasattr(spec, "model_validate"):
            result = spec(payload)
            if result is False:
                raise AgentValidationError(
                    f"signal {self.name!r} payload failed validator",
                    details={"signal_name": self.name},
                )
            if isinstance(result, list) and result and all(isinstance(e, str) for e in result):
                raise AgentValidationError(
                    f"signal {self.name!r} payload failed validator: " + "; ".join(result),
                    details={"signal_name": self.name, "errors": list(result)},
                )
            return payload if result is None or result is True else result
        return convert_value(payload, spec)


SignalDef = SignalRef


def define_signal(
    name_or_def: Any = None,
    schema: Any = None,
    *,
    name: Optional[str] = None,
    payload: Any = None,
    validator: Any = None,
) -> SignalRef:
    """Declare a signal: ``define_signal("invoice.paid", schema=...)``.

    Also accepts ``define_signal({"name": ..., "payload": ...})`` and the
    keyword forms ``name=``/``payload=``/``validator=`` (05 §5.3).
    """
    resolved_name = name
    resolved_schema = schema
    resolved_validator = validator
    if isinstance(name_or_def, dict):
        resolved_name = resolved_name or name_or_def.get("name") or name_or_def.get("signal_name")
        resolved_schema = (
            resolved_schema
            if resolved_schema is not None
            else name_or_def.get("payload", name_or_def.get("schema"))
        )
        resolved_validator = resolved_validator if resolved_validator is not None else name_or_def.get("validator")
    elif isinstance(name_or_def, str):
        resolved_name = resolved_name or name_or_def
    elif name_or_def is not None:
        raise AgentValidationError("define_signal: name must be a non-empty string")
    if payload is not None and resolved_schema is None and resolved_validator is None:
        resolved_schema = payload
    if not isinstance(resolved_name, str) or not resolved_name:
        raise AgentValidationError("define_signal requires a non-empty name")
    return SignalRef(name=resolved_name, validator=resolved_validator, schema=resolved_schema)


@dataclass(frozen=True)
class TimeoutSource:
    """A timeout wait source: ``ctx.timeout(ms)`` / a duration in wait_for."""

    delay_ms: int


@dataclass(frozen=True)
class ApprovalRef:
    """Reference to an approval already requested with this id/key."""

    approval_id: str

    @property
    def id(self) -> str:
        return self.approval_id

    @property
    def key(self) -> str:
        return self.approval_id


@dataclass
class ApprovalResult:
    decision: str = ""
    approval_id: str = ""
    key: str = ""
    action_id: Optional[str] = None
    actions: list[Any] = field(default_factory=list)
    edited_input: Any = None
    decided_by: Optional[str] = None
    decided_at_ms: Optional[int] = None
    raw: dict[str, Any] = field(default_factory=dict)

    def __getitem__(self, key: str) -> Any:
        if key in ("decision", "approval_id", "id", "key", "action_id", "actions", "edited_input", "decided_by", "decided_at_ms"):
            value = self.approval_id if key == "id" else getattr(self, "edited_input" if key == "edited_input" else key, None)
            return value
        if key in self.raw:
            return self.raw[key]
        raise KeyError(key)


@dataclass
class WaitResult:
    """Structured race result (04 §6.2): first completion wins."""

    source_kind: str
    source_id: str
    value: Any = None
    group_id: Optional[str] = None
    wait_id: Optional[str] = None
    timer_id: Optional[str] = None
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def kind(self) -> str:
        return self.source_kind

    @property
    def id(self) -> str:
        return self.source_id

    def __getitem__(self, key: str) -> Any:
        if key in ("source_kind", "source_id", "value", "group_id", "wait_id", "timer_id"):
            return getattr(self, key)
        if key == "kind":
            return self.source_kind
        if key == "id":
            return self.source_id
        if key in self.raw:
            return self.raw[key]
        raise KeyError(key)


@dataclass
class SagaEntry:
    """One registered saga compensation (see _SagaHandle.add)."""

    name: str
    compensate: Any = None
    result: Any = None
    step_path: str = ""


class ChildRef:
    """Handle to a spawned child run; awaiting it uses ``run.await`` (03 R-2).

    Spawning itself (``ctx.spawn_child``/``ctx.call_agent``) remains an M4
    surface; M3 implements the await side so recorded/live child
    completions resolve deterministically. Construct via ``ctx.child(id)``
    or directly with the child run id from the host.
    """

    def __init__(self, ctx: Optional["AgentContext"], child_run_id: str) -> None:
        if not isinstance(child_run_id, str) or not child_run_id:
            raise AgentValidationError("ChildRef requires a non-empty child_run_id")
        self._ctx = ctx
        self.child_run_id = child_run_id

    @property
    def run_id(self) -> str:
        return self.child_run_id

    @property
    def id(self) -> str:
        return self.child_run_id

    async def result(self) -> Any:
        """Await terminal child outcome; returns its output value."""
        if self._ctx is None:
            raise _unsupported("ChildRef.result without a context")
        params = await self._ctx._await_child(self.child_run_id)
        return self._ctx._child_output_value(params, self.child_run_id)

    async def wait(self) -> dict[str, Any]:
        """Await terminal child outcome; returns the full outcome params."""
        if self._ctx is None:
            raise _unsupported("ChildRef.wait without a context")
        return await self._ctx._await_child(self.child_run_id)

    def __await__(self) -> Any:
        return self.result().__await__()


ChildHandle = ChildRef


# ---------------------------------------------------------------------------
# Meta
# ---------------------------------------------------------------------------


@dataclass
class RunMeta:
    """ctx.meta snapshot, parsed from the host run_context (03 6.4.5)."""

    run_id: str = ""
    attempt: int = 1
    agent_id: str = ""
    agent_version: str = ""
    source: str = ""
    tenant_kind: Optional[str] = None
    tenant_id: Optional[str] = None
    session_id: Optional[str] = None
    team_id: Optional[str] = None
    parent_run_id: Optional[str] = None
    root_run_id: Optional[str] = None
    chain_id: Optional[str] = None
    segment_seq: Optional[int] = None
    predecessor_run_id: Optional[str] = None
    execution_mode: str = "durable"
    dry_run: bool = False
    locale: Optional[str] = None
    timezone: Optional[str] = None
    granted_scopes: list[str] = field(default_factory=list)
    budget_snapshot: dict[str, Any] = field(default_factory=dict)
    patched_set: list[str] = field(default_factory=list)
    replay_info: dict[str, Any] = field(default_factory=dict)
    trigger_event: Any = None
    raw: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_run_context(cls, run_context: Optional[dict[str, Any]]) -> "RunMeta":
        rc = dict(run_context) if isinstance(run_context, dict) else {}

        def _str(key: str, default: str = "") -> str:
            value = rc.get(key)
            return value if isinstance(value, str) else default

        def _opt_str(key: str) -> Optional[str]:
            value = rc.get(key)
            return value if isinstance(value, str) else None

        attempt = rc.get("attempt")
        segment_seq = rc.get("segment_seq")
        scopes = rc.get("granted_scopes")
        patched = rc.get("patched_set")
        replay_info = rc.get("replay_info")
        budget = rc.get("budget_snapshot")
        return cls(
            run_id=_str("run_id"),
            attempt=attempt if isinstance(attempt, int) and not isinstance(attempt, bool) else 1,
            agent_id=_str("agent_id"),
            agent_version=_str("agent_version"),
            source=_str("source"),
            tenant_kind=_opt_str("tenant_kind"),
            tenant_id=_opt_str("tenant_id"),
            session_id=_opt_str("session_id"),
            team_id=_opt_str("team_id"),
            parent_run_id=_opt_str("parent_run_id"),
            root_run_id=_opt_str("root_run_id"),
            chain_id=_opt_str("chain_id"),
            segment_seq=segment_seq if isinstance(segment_seq, int) and not isinstance(segment_seq, bool) else None,
            predecessor_run_id=_opt_str("predecessor_run_id"),
            execution_mode=_str("execution_mode", "durable") or "durable",
            dry_run=bool(rc.get("dry_run", False)),
            locale=_opt_str("locale"),
            timezone=_opt_str("timezone"),
            granted_scopes=[s for s in scopes if isinstance(s, str)] if isinstance(scopes, list) else [],
            budget_snapshot=dict(budget) if isinstance(budget, dict) else {},
            patched_set=[s for s in patched if isinstance(s, str)] if isinstance(patched, list) else [],
            replay_info=dict(replay_info) if isinstance(replay_info, dict) else {},
            trigger_event=rc.get("trigger_event"),
            raw=rc,
        )

    def get(self, key: str, default: Any = None) -> Any:
        if key in self.raw:
            return self.raw[key]
        return getattr(self, key, default)


# ---------------------------------------------------------------------------
# Small result wrappers
# ---------------------------------------------------------------------------


@dataclass
class ModelResult:
    text: str = ""
    content: Any = None
    finish_reason: Optional[str] = None
    usage: Optional[dict[str, Any]] = None
    model_ref: Optional[str] = None
    raw: dict[str, Any] = field(default_factory=dict)

    def __getitem__(self, key: str) -> Any:
        if key == "text":
            return self.text
        if key == "content":
            return self.content
        if key == "usage":
            return self.usage
        if key in self.raw:
            return self.raw[key]
        raise KeyError(key)


@dataclass
class ModelChunk:
    delta_text: str = ""
    done: bool = False

    @property
    def text(self) -> str:
        return self.delta_text

    def __getitem__(self, key: str) -> Any:
        if key in ("delta_text", "deltaText", "text"):
            return self.delta_text
        if key == "done":
            return self.done
        raise KeyError(key)


@dataclass
class EmbedResult:
    vectors: list[list[float]] = field(default_factory=list)
    usage: Optional[dict[str, Any]] = None
    raw: dict[str, Any] = field(default_factory=dict)

    def __getitem__(self, key: str) -> Any:
        if key == "vectors":
            return self.vectors
        if key == "usage":
            return self.usage
        raise KeyError(key)


@dataclass
class RankedItem:
    index: int = 0
    score: float = 0.0

    def __getitem__(self, key: str) -> Any:
        if key == "index":
            return self.index
        if key == "score":
            return self.score
        raise KeyError(key)


@dataclass
class RerankResult:
    results: list[RankedItem] = field(default_factory=list)
    raw: dict[str, Any] = field(default_factory=dict)

    def __getitem__(self, key: str) -> Any:
        if key == "results":
            return self.results
        raise KeyError(key)


# ---------------------------------------------------------------------------
# M4 public value types (memory / artifacts / context / ui notify)
# ---------------------------------------------------------------------------


@dataclass
class MemoryEntry:
    """One memory entry; ``etag`` is the wire CAS token (``version``)."""

    key: str = ""
    value: Any = None
    etag: str = ""
    namespace: str = ""
    labels: list[str] = field(default_factory=list)
    provenance: dict[str, Any] = field(default_factory=dict)
    score: Optional[float] = None
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def version(self) -> str:
        return self.etag

    def __getitem__(self, key: str) -> Any:
        if key in ("key", "value", "etag", "version", "namespace", "labels", "provenance", "score"):
            return self.etag if key == "version" else getattr(self, key)
        if key in self.raw:
            return self.raw[key]
        raise KeyError(key)


@dataclass
class MemoryWriteResult:
    key: str = ""
    etag: str = ""
    namespace: str = ""
    labels: list[str] = field(default_factory=list)
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def version(self) -> str:
        return self.etag

    def __getitem__(self, key: str) -> Any:
        if key in ("key", "etag", "version", "namespace", "labels"):
            return self.etag if key == "version" else getattr(self, key)
        if key in self.raw:
            return self.raw[key]
        raise KeyError(key)


@dataclass
class MemoryListEntry:
    key: str = ""
    etag: str = ""
    namespace: str = ""
    labels: list[str] = field(default_factory=list)
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def version(self) -> str:
        return self.etag

    def __getitem__(self, key: str) -> Any:
        if key in ("key", "etag", "version", "namespace", "labels"):
            return self.etag if key == "version" else getattr(self, key)
        if key in self.raw:
            return self.raw[key]
        raise KeyError(key)


@dataclass
class MemoryListResult:
    entries: list[MemoryListEntry] = field(default_factory=list)
    next_cursor: Optional[str] = None
    namespace: str = ""
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def items(self) -> list[MemoryListEntry]:
        return self.entries

    def __iter__(self) -> Any:
        return iter(self.entries)

    def __len__(self) -> int:
        return len(self.entries)

    def __getitem__(self, key: Any) -> Any:
        if isinstance(key, str):
            if key in ("entries", "items"):
                return self.entries
            if key in ("next_cursor", "nextCursor"):
                return self.next_cursor
            if key == "namespace":
                return self.namespace
            if key in self.raw:
                return self.raw[key]
            raise KeyError(key)
        return self.entries[key]


@dataclass
class MemoryQueryResult:
    """Deterministic recorded query snapshot (05 section 6.2)."""

    hits: list[MemoryEntry] = field(default_factory=list)
    next_cursor: Optional[str] = None
    namespace: str = ""
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def items(self) -> list[MemoryEntry]:
        return self.hits

    @property
    def entries(self) -> list[MemoryEntry]:
        return self.hits

    def __iter__(self) -> Any:
        return iter(self.hits)

    def __len__(self) -> int:
        return len(self.hits)

    def __getitem__(self, key: Any) -> Any:
        if isinstance(key, str):
            if key in ("hits", "items", "entries"):
                return self.hits
            if key in ("next_cursor", "nextCursor"):
                return self.next_cursor
            if key == "namespace":
                return self.namespace
            if key in self.raw:
                return self.raw[key]
            raise KeyError(key)
        return self.hits[key]


@dataclass
class MemoryExport:
    export_id: str = ""
    namespace: str = ""
    artifact_ref: Optional[dict[str, Any]] = None
    items: list[MemoryEntry] = field(default_factory=list)
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def artifact(self) -> Optional[dict[str, Any]]:
        return self.artifact_ref

    def __getitem__(self, key: str) -> Any:
        if key in ("export_id", "namespace", "artifact_ref", "artifact", "items"):
            return self.artifact_ref if key == "artifact" else getattr(self, key)
        if key in self.raw:
            return self.raw[key]
        raise KeyError(key)


@dataclass
class ArtifactListResult:
    items: list[ArtifactRef] = field(default_factory=list)
    next_cursor: Optional[str] = None
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def entries(self) -> list[ArtifactRef]:
        return self.items

    def __iter__(self) -> Any:
        return iter(self.items)

    def __len__(self) -> int:
        return len(self.items)

    def __getitem__(self, key: Any) -> Any:
        if isinstance(key, str):
            if key in ("items", "entries"):
                return self.items
            if key in ("next_cursor", "nextCursor"):
                return self.next_cursor
            if key in self.raw:
                return self.raw[key]
            raise KeyError(key)
        return self.items[key]


@dataclass
class ContextEntry:
    """One ``ctx.context`` segment (pinned entries are never evicted)."""

    id: str = ""
    role: str = "user"
    content: str = ""
    pinned: bool = False
    label: Optional[str] = None
    tokens: Optional[int] = None
    token_source: Optional[str] = None
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def name(self) -> Optional[str]:
        return self.label

    @property
    def estimate(self) -> bool:
        return self.token_source == "estimate"

    def __getitem__(self, key: str) -> Any:
        if key in ("id", "role", "content", "pinned", "label", "name", "tokens", "token_source"):
            return self.label if key == "name" else getattr(self, key)
        if key in self.raw:
            return self.raw[key]
        raise KeyError(key)

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"role": self.role, "content": self.content, "pinned": self.pinned}
        if self.id:
            out["id"] = self.id
        if self.label is not None:
            out["label"] = self.label
        return out


@dataclass
class TokenCount:
    """Token count with its source labelled — never silent estimates."""

    tokens: int = 0
    source: str = "estimate"
    estimate: bool = True
    raw: dict[str, Any] = field(default_factory=dict)

    def __int__(self) -> int:
        return self.tokens

    def __getitem__(self, key: str) -> Any:
        if key in ("tokens", "source", "estimate", "token_source"):
            return self.source if key == "token_source" else getattr(self, key)
        if key in self.raw:
            return self.raw[key]
        raise KeyError(key)


@dataclass
class CompactResult:
    before_tokens: int = 0
    after_tokens: int = 0
    artifact_ref: Optional[dict[str, Any]] = None
    evicted_segment_ids: list[str] = field(default_factory=list)
    summary: Optional[str] = None
    policy: str = ""
    estimate: bool = False
    source: str = "wire"
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def artifact(self) -> Optional[dict[str, Any]]:
        return self.artifact_ref

    @property
    def evicted(self) -> list[str]:
        return self.evicted_segment_ids

    def __getitem__(self, key: str) -> Any:
        aliases = {
            "before_tokens": self.before_tokens,
            "beforeTokens": self.before_tokens,
            "after_tokens": self.after_tokens,
            "afterTokens": self.after_tokens,
            "artifact_ref": self.artifact_ref,
            "artifactRef": self.artifact_ref,
            "artifact": self.artifact_ref,
            "evicted_segment_ids": self.evicted_segment_ids,
            "summary": self.summary,
            "policy": self.policy,
            "estimate": self.estimate,
            "source": self.source,
        }
        if key in aliases:
            return aliases[key]
        if key in self.raw:
            return self.raw[key]
        raise KeyError(key)


@dataclass
class NotifyResult:
    notification_id: str = ""
    message: str = ""
    severity: str = "info"
    raw: dict[str, Any] = field(default_factory=dict)

    def __getitem__(self, key: str) -> Any:
        if key in ("notification_id", "message", "severity"):
            return getattr(self, key)
        if key in self.raw:
            return self.raw[key]
        raise KeyError(key)


# ---------------------------------------------------------------------------
# Duration handling: timedelta at edges, numeric = milliseconds (App.C).
# ---------------------------------------------------------------------------


def _duration_ms(value: Any) -> Optional[int]:
    if value is None:
        return None
    if isinstance(value, timedelta):
        return int(value.total_seconds() * 1000)
    if isinstance(value, bool):
        raise AgentValidationError("duration must be timedelta or integer milliseconds")
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value)
    raise AgentValidationError(
        f"duration must be timedelta or integer milliseconds, got {type(value).__name__}"
    )


def _duration_seconds(value: Any) -> Optional[float]:
    ms = _duration_ms(value)
    return None if ms is None else ms / 1000.0


def _is_awaitable(value: Any) -> bool:
    return inspect.isawaitable(value)


async def _call_maybe_async(fn: Any, ctx: Any) -> Any:
    """Call fn() or fn(ctx) by arity; await the result if awaitable."""
    try:
        sig = inspect.signature(fn)
        params = [
            p for p in sig.parameters.values()
            if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD, p.VAR_POSITIONAL)
        ]
        takes_arg = len(params) >= 1
    except (TypeError, ValueError):
        takes_arg = False
    result = fn(ctx) if takes_arg else fn()
    if _is_awaitable(result):
        result = await result
    return result


async def _call_with_timeout(coro_factory: Any, timeout_seconds: Optional[float]) -> Any:
    awaitable = coro_factory()
    if timeout_seconds is None:
        if _is_awaitable(awaitable):
            return await awaitable
        return awaitable
    if _is_awaitable(awaitable):
        return await asyncio.wait_for(awaitable, timeout_seconds)
    return awaitable


# ---------------------------------------------------------------------------
# Handles
# ---------------------------------------------------------------------------


class _ToolsHandle:
    def __init__(self, ctx: "AgentContext") -> None:
        self._ctx = ctx

    async def call(
        self,
        ref_or_name: Any,
        args: Any = None,
        *,
        input: Any = None,
        idempotency_key: Optional[str] = None,
        timeout: Any = None,
        timeout_ms: Any = None,
        **_extra: Any,
    ) -> Any:
        ctx = self._ctx
        name: Optional[str] = None
        tier = "idempotent"
        output_model: Any = None
        handler = None
        if isinstance(ref_or_name, str):
            name = ref_or_name
            declared = ctx._declared_tool(ref_or_name) if ctx._declared_tool_names is not None else None
            if isinstance(declared, dict):
                tier = str(declared.get("idempotency") or tier)
                output_model = declared.get("output_model")
                handler = declared.get("handler")
        elif isinstance(ref_or_name, dict):
            name = ref_or_name.get("tool_id") or ref_or_name.get("name")
            tier = str(ref_or_name.get("idempotency") or tier)
            output_model = ref_or_ref_output(ref_or_name)
            handler = ref_or_name.get("handler")
        else:
            name = getattr(ref_or_name, "tool_id", None) or getattr(ref_or_name, "name", None)
            tier = str(getattr(ref_or_name, "idempotency", None) or tier)
            output_model = getattr(ref_or_name, "output_model", None) or getattr(ref_or_name, "output", None)
            handler = getattr(ref_or_name, "handler", None)
        if not isinstance(name, str) or not name:
            raise AgentValidationError("tools.call: tool name/ref must identify a tool_id")
        if ctx._declared_tool_names is not None and name not in ctx._declared_tool_names:
            raise ToolNotDeclaredError(
                f"tool {name!r} is not declared by this agent definition",
                details={"tool_id": name},
            )
        payload = args if args is not None else input
        if payload is None:
            payload = {}
        # Declared credential slots are the one place SecretHandle may
        # appear ({"$secret_ref": id}); ArtifactRef spills to its dict.
        payload_json = _wire_json(payload)
        if tier == "idempotent_with_key" and not idempotency_key:
            raise IdempotencyKeyRequiredError(
                f"tool {name!r} is idempotent_with_key and requires idempotency_key",
                details={"tool_id": name},
            )
        step_path = ctx.current_step_path()
        target: dict[str, Any] = {"tool_id": name, "args": payload_json}
        if idempotency_key:
            target["caller_key"] = idempotency_key
        wire_key = fingerprint_command("tool.call", step_path, target)
        params: dict[str, Any] = {"tool_id": name, "args": payload_json}
        timeout_value = timeout_ms if timeout_ms is not None else timeout
        timeout_value_ms = _duration_ms(timeout_value)
        if timeout_value_ms is not None:
            params["timeout_ms"] = timeout_value_ms

        if ctx._client is None:
            if handler is not None:
                # Test-double handler only (production refs carry none).
                result_value = await _call_maybe_async(handler, payload_json)
                return convert_value(result_value, output_model) if output_model is not None else result_value
            raise _unsupported("tools.call without a connected host client")

        await ctx._flush_patch_markers()
        tool_labels = _validate_security_labels(_branded_labels(payload))
        request_kwargs: dict[str, Any] = {}
        if tool_labels:
            request_kwargs["labels"] = tool_labels
        result = await ctx._client.request(
            "tool.call",
            params,
            idempotency_key=wire_key,
            step_path=step_path,
            **request_kwargs,
        )
        value: Any
        if isinstance(result, dict) and result.get("streaming") and result.get("stream_id"):
            chunks = await ctx._client.collect_stream(str(result["stream_id"]))
            value = chunks
        elif isinstance(result, dict) and "result" in result:
            value = result["result"]
        else:
            value = result
        if output_model is not None:
            return convert_value(value, output_model)
        return value


def ref_or_ref_output(ref: dict[str, Any]) -> Any:
    return ref.get("output_model") or ref.get("output")


class _ModelHandle:
    def __init__(self, ctx: "AgentContext") -> None:
        self._ctx = ctx

    def _check_tier(self, tier: str) -> None:
        declared = self._ctx._declared_tiers
        if not declared:
            return
        wanted = TIER_ALIASES.get(tier, tier)
        allowed = {TIER_ALIASES.get(t, t) for t in declared} | set(declared)
        if wanted not in allowed and tier not in allowed:
            raise ModelTierNotDeclaredError(
                f"model tier {tier!r} is not declared by this agent definition",
                details={"tier": tier, "declared_tiers": list(declared)},
            )

    @staticmethod
    def _messages(prompt: Any, messages: Any) -> list[dict[str, Any]]:
        _assert_no_secret(prompt, "model")
        _assert_no_secret(messages, "model")
        out: list[dict[str, Any]] = []
        if messages is not None:
            for item in messages:
                if isinstance(item, str):
                    out.append({"role": "user", "content": item})
                elif isinstance(item, dict):
                    out.append({"role": str(item.get("role") or "user"), "content": item.get("content", "")})
                elif hasattr(item, "role") and hasattr(item, "content"):
                    out.append({"role": str(getattr(item, "role")), "content": getattr(item, "content")})
                else:
                    out.append({"role": "user", "content": str(item)})
            return out
        if prompt is not None:
            content_prompt = getattr(prompt, "content", prompt) if not isinstance(prompt, str) else prompt
            return [{"role": "user", "content": content_prompt}]
        return []

    async def _wire_generate(
        self, *, tier: str, model: Optional[str], msgs: list[dict[str, Any]],
        extra: Optional[dict[str, Any]] = None,
    ) -> Any:
        _assert_no_secret(msgs, "model")
        ctx = self._ctx
        if ctx._client is None:
            raise _unsupported("model calls without a connected host client")
        params: dict[str, Any] = {"messages": msgs, "model": model or tier}
        if extra:
            params.update(extra)
        step_path = ctx.current_step_path()
        key = fingerprint_command(
            "model.generate", step_path,
            {"model": params["model"], "messages": msgs, **(extra or {})},
        )
        await ctx._flush_patch_markers()
        return await ctx._client.request(
            "model.generate", params, idempotency_key=key, step_path=step_path
        )

    async def generate(
        self,
        *,
        tier: str = "balanced",
        prompt: Any = None,
        messages: Any = None,
        model: Optional[str] = None,
        timeout_ms: Any = None,
        timeout: Any = None,
        **kwargs: Any,
    ) -> ModelResult:
        self._check_tier(tier)
        msgs = self._messages(prompt, messages)
        extra: dict[str, Any] = {}
        if "max_output_tokens" in kwargs:
            extra["max_output_tokens"] = kwargs["max_output_tokens"]
        if "max_tokens" in kwargs:
            extra["max_output_tokens"] = kwargs["max_tokens"]
        result = await self._wire_generate(tier=tier, model=model, msgs=msgs, extra=extra or None)
        return await self._result_from_wire(result)

    async def _result_from_wire(self, result: Any) -> ModelResult:
        if isinstance(result, dict) and result.get("streaming") and result.get("stream_id"):
            chunks = await self._ctx._client.collect_stream(str(result["stream_id"]))
            text = "".join(c if isinstance(c, str) else json.dumps(c) for c in chunks)
            return ModelResult(text=text, content=text, raw={"stream_id": result["stream_id"], "chunks": chunks})
        if isinstance(result, dict):
            content = result.get("content")
            text = content if isinstance(content, str) else ""
            usage = result.get("usage") if isinstance(result.get("usage"), dict) else None
            return ModelResult(
                text=text,
                content=content,
                finish_reason=result.get("finish_reason") if isinstance(result.get("finish_reason"), str) else None,
                usage=usage,
                model_ref=result.get("model_ref") if isinstance(result.get("model_ref"), str) else None,
                raw=result,
            )
        return ModelResult(text="", content=result, raw={})

    async def object(
        self,
        *,
        tier: str = "balanced",
        schema: Any = None,
        prompt: Any = None,
        messages: Any = None,
        max_repair_attempts: int = 2,
        timeout_ms: Any = None,
        timeout: Any = None,
        model: Optional[str] = None,
        **kwargs: Any,
    ) -> Any:
        self._check_tier(tier)
        if not isinstance(max_repair_attempts, int) or isinstance(max_repair_attempts, bool) or max_repair_attempts < 0:
            raise AgentValidationError("max_repair_attempts must be a non-negative integer")
        schema_model: Any = None
        if isinstance(schema, dict):
            schema_dict = copy.deepcopy(schema)
        elif schema is None:
            schema_dict = {}
        else:
            schema_model = schema
            schema_dict = schema_for_model(schema)
        msgs = self._messages(prompt, messages)
        last_errors: list[str] = []
        last_content: Any = None
        for attempt in range(max_repair_attempts + 1):
            result = await self._wire_generate(
                tier=tier, model=model, msgs=msgs,
                extra={"response_schema": schema_dict},
            )
            if isinstance(result, dict) and result.get("streaming") and result.get("stream_id"):
                chunks = await self._ctx._client.collect_stream(str(result["stream_id"]))
                content: Any = "".join(c if isinstance(c, str) else json.dumps(c) for c in chunks)
            elif isinstance(result, dict):
                content = result.get("content")
            else:
                content = result
            last_content = content
            errors: list[str] = []
            parsed: Any = None
            if isinstance(content, str):
                try:
                    parsed = json.loads(content)
                except json.JSONDecodeError:
                    errors = ["$: model output is not valid JSON"]
            elif isinstance(content, (dict, list)):
                parsed = content
            elif content is None:
                errors = ["$: model output missing content"]
            else:
                errors = [f"$: model output has unsupported content type {type(content).__name__}"]
            if not errors:
                if schema_dict:
                    errors = validate_json_schema(parsed, schema_dict)
                if not errors and schema_model is not None:
                    try:
                        return convert_value(parsed, schema_model)
                    except AgentValidationError as exc:
                        errors = [str(exc)]
                elif not errors:
                    return parsed
            last_errors = errors or ["$: model output did not match schema"]
            if attempt < max_repair_attempts:
                assistant_content = content if isinstance(content, str) else canonicalize(parsed) if parsed is not None else ""
                msgs = msgs + [
                    {"role": "assistant", "content": assistant_content},
                    {
                        "role": "user",
                        "content": (
                            "Your previous output did not match the required schema. "
                            f"Validation errors: {'; '.join(last_errors)}. "
                            "Return only JSON matching the schema."
                        ),
                    },
                ]
        paths = sorted({e.split(":", 1)[0] for e in last_errors})
        error = ModelOutputInvalidError(
            "model output invalid after repair attempts: " + "; ".join(last_errors),
            details={"errors": last_errors, "paths": paths},
        )
        error.paths = paths  # type: ignore[attr-defined]
        error.errors = last_errors  # type: ignore[attr-defined]
        raise error

    async def embed(self, *, tier: str = "balanced", inputs: Any = None, input: Any = None, model: Optional[str] = None, **kwargs: Any) -> EmbedResult:
        self._check_tier(tier)
        _assert_no_secret(inputs if inputs is not None else input, "model")
        values = inputs if inputs is not None else input
        if isinstance(values, str):
            values = [values]
        if not isinstance(values, list):
            raise AgentValidationError("model.embed requires inputs: list[str]")
        ctx = self._ctx
        if ctx._client is None:
            raise _unsupported("model.embed without a connected host client")
        result = await ctx._client.request(
            "model.embed", {"inputs": values, "model": model or tier},
            idempotency_key=fingerprint_command("model.embed", ctx.current_step_path(), {"inputs": values, "model": model or tier}),
            step_path=ctx.current_step_path(),
        )
        if isinstance(result, dict):
            usage = result.get("usage") if isinstance(result.get("usage"), dict) else None
            return EmbedResult(vectors=list(result.get("vectors") or []), usage=usage, raw=result)
        return EmbedResult(vectors=[], raw={})

    async def rerank(self, *, tier: str = "balanced", query: Any = None, documents: Any = None, model: Optional[str] = None, **kwargs: Any) -> RerankResult:
        self._check_tier(tier)
        _assert_no_secret(query, "model")
        _assert_no_secret(documents, "model")
        ctx = self._ctx
        if ctx._client is None:
            raise _unsupported("model.rerank without a connected host client")
        params = {"query": query, "documents": list(documents or []), "model": model or tier}
        result = await ctx._client.request(
            "model.rerank", params,
            idempotency_key=fingerprint_command("model.rerank", ctx.current_step_path(), params),
            step_path=ctx.current_step_path(),
        )
        ranked = result.get("ranked") if isinstance(result, dict) else []
        return RerankResult(
            results=[
                RankedItem(index=int(r.get("index", 0)), score=float(r.get("score", 0.0)))
                for r in (ranked or []) if isinstance(r, dict)
            ],
            raw=result if isinstance(result, dict) else {},
        )

    async def count_tokens(self, *, tier: str = "balanced", text: Any = None, messages: Any = None, model: Optional[str] = None, **kwargs: Any) -> int:
        self._check_tier(tier)
        _assert_no_secret(text, "model")
        _assert_no_secret(messages, "model")
        ctx = self._ctx
        if ctx._client is None:
            raise _unsupported("model.count_tokens without a connected host client")
        wire_input: Any = text if text is not None else self._messages(None, messages)
        result = await ctx._client.request(
            "model.count_tokens", {"input": wire_input, "model": model or tier},
            step_path=ctx.current_step_path(),
        )
        if isinstance(result, dict) and isinstance(result.get("tokens"), int):
            return int(result["tokens"])
        raise ProtocolError("model.count_tokens result missing integer tokens")

    async def stream(self, *, tier: str = "balanced", prompt: Any = None, messages: Any = None, model: Optional[str] = None, **kwargs: Any) -> AsyncIterator[ModelChunk]:
        self._check_tier(tier)
        msgs = self._messages(prompt, messages)
        result = await self._wire_generate(
            tier=tier, model=model, msgs=msgs,
            extra={"stream": True, "initial_stream_credits": {"chunks": 16, "bytes": 65536}},
        )
        if isinstance(result, dict) and result.get("streaming") and result.get("stream_id"):
            receiver = self._ctx._client.consume_stream(str(result["stream_id"]))
            async for chunk in receiver:
                text = chunk if isinstance(chunk, str) else json.dumps(chunk)
                yield ModelChunk(delta_text=text, done=False)
            yield ModelChunk(delta_text="", done=True)
            return
        rendered = await self._result_from_wire(result)
        yield ModelChunk(delta_text=rendered.text, done=True)


class _StubAsync:
    """Async stub methods raising UnsupportedError (honest M3+ surface)."""

    _what = "surface"

    async def _stub(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported(self._what)


def _normalize_on_timeout(raw: Any) -> str:
    """Map on_timeout vocabularies to "reject" | "return_timeout".

    Task/App.C vocabulary is reject|return_timeout; legacy 05 spellings
    throw->reject and deny->return_timeout are accepted at the edge.
    """
    if raw is None:
        return "reject"
    value = str(raw).lower()
    if value in ("reject", "throw", "raise"):
        return "reject"
    if value in ("return_timeout", "deny", "return", "resolve_timeout"):
        return "return_timeout"
    raise AgentValidationError(
        f"on_timeout must be 'reject' or 'return_timeout', got {raw!r}"
    )


class _ApprovalHandle:
    """ctx.approval: request(...) plus ref construction via ``ctx.approval(id)``."""

    def __init__(self, ctx: "AgentContext") -> None:
        self._ctx = ctx

    def __call__(self, approval_id: str) -> ApprovalRef:
        return ApprovalRef(approval_id=approval_id)

    def ref(self, approval_id: str) -> ApprovalRef:
        return ApprovalRef(approval_id=approval_id)

    async def request(self, *args: Any, **kwargs: Any) -> ApprovalResult:
        """Request human approval (05 P-30, App.C task vocabulary).

        Options (kwargs or a single dict): ``key`` (required, dedupe/replay
        key), ``title``/``prompt``, ``description``, ``risk``,
        ``affected_resources``, ``preview``, ``actions`` (passed through to
        the wire and back on the result), ``timeout``/``timeout_ms``
        (timedelta or ms int), ``on_timeout`` in ``reject|return_timeout``
        (legacy ``throw|deny`` accepted), ``on_deny``/``throw_on_deny``.

        Denied raises :class:`ApprovalDeniedError` by default
        (``on_deny="return"`` returns the denied result instead); expired
        raises :class:`ApprovalExpiredError`; a timeout decision raises
        :class:`ApprovalTimeoutError` under ``reject`` and returns
        ``ApprovalResult(decision="timed_out")`` under ``return_timeout``.
        """
        return await self._ctx._approval_request(args, kwargs)


class _SignalHandle:
    """ctx.signal: ``ctx.signal(name)`` ref, send, and single-signal wait."""

    def __init__(self, ctx: "AgentContext") -> None:
        self._ctx = ctx

    def __call__(self, ref_or_name: Any = None, **kwargs: Any) -> SignalRef:
        if isinstance(ref_or_name, SignalRef):
            return ref_or_name
        if isinstance(ref_or_name, str):
            return SignalRef(name=ref_or_name, validator=kwargs.get("validator"), schema=kwargs.get("schema") or kwargs.get("payload"))
        if isinstance(ref_or_name, dict):
            return define_signal(ref_or_name, **kwargs)
        if ref_or_name is None and "name" in kwargs:
            return SignalRef(name=str(kwargs["name"]), validator=kwargs.get("validator"), schema=kwargs.get("schema"))
        raise AgentValidationError("ctx.signal(...) requires a signal name or SignalRef")

    async def send(self, ref_or_name: Any, payload: Any = None, **kwargs: Any) -> Any:
        """Record a signal (wire ``signal.send``); payload validated locally."""
        ref = self(ref_or_name) if not isinstance(ref_or_name, SignalRef) else ref_or_name
        value = payload if payload is not None else kwargs.get("value", kwargs.get("data"))
        validated = ref.validate(value)
        return await self._ctx._signal_send(ref, validated)

    async def wait_for(
        self,
        ref_or_name: Any,
        *,
        timeout: Any = None,
        timeout_ms: Any = None,
        **kwargs: Any,
    ) -> Any:
        """Wait for the next unconsumed payload of one signal (FIFO).

        Raises :class:`WaitTimeoutError` when the timeout source wins.
        """
        ref = self(ref_or_name) if not isinstance(ref_or_name, SignalRef) else ref_or_name
        effective_timeout = timeout_ms if timeout_ms is not None else (timeout if timeout is not None else kwargs.get("timeoutMs"))
        result = await self._ctx.wait_for(ref, timeout=effective_timeout)
        if result.source_kind == "timeout":
            raise WaitTimeoutError(
                f"timed out waiting for signal {ref.name!r}",
                details={"subcode": "wait_timeout", "signal_name": ref.name, "group_id": result.group_id},
            )
        return result.value

    waitFor = wait_for


async def _call_compensation(entry: SagaEntry, ctx: "AgentContext") -> Any:
    """Call a compensation: fn(), fn(ctx), or fn(result) when a result was
    supplied at registration and the parameter is not named ctx/context."""
    fn = entry.compensate
    try:
        sig = inspect.signature(fn)
        params = [
            p for p in sig.parameters.values()
            if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD, p.VAR_POSITIONAL)
        ]
    except (TypeError, ValueError):
        params = []
    if not params:
        result = fn()
    elif len(params) == 1 and params[0].name not in ("ctx", "context"):
        result = fn(entry.result if entry.result is not None else ctx)
    else:
        result = fn(ctx)
    if _is_awaitable(result):
        result = await result
    return result


class _SagaHandle:
    """ctx.saga (05 P-08): registration-order compensation stack (04 §4.5).

    Primary M3 shape is explicit registration::

        ctx.saga.add("reserve", compensate_release)   # wire saga.register
        ...
        await ctx.saga.run_compensations()            # LIFO, as steps

    ``async with ctx.saga.scope():`` runs the compensations registered
    inside the block (only) when the block raises/cancels; on success the
    registrations stay on the outer stack. The legacy call form
    ``await ctx.saga(name, fn, compensate=...)`` is also accepted.
    Registration without a connected client is local-only (standalone
    mode); with a client, ``saga.register`` is sent before the entry is
    stacked. Compensation failures never stop the stack: all entries are
    attempted, then :class:`SagaIncompleteError` is raised.
    """

    def __init__(self, ctx: "AgentContext") -> None:
        self._ctx = ctx
        self._stack: list[SagaEntry] = []

    def __len__(self) -> int:
        return len(self._stack)

    @property
    def entries(self) -> list[SagaEntry]:
        return list(self._stack)

    async def add(
        self,
        name: str,
        compensate: Any = None,
        *,
        result: Any = None,
        fn: Any = None,
    ) -> SagaEntry:
        compensate_fn = compensate if compensate is not None else fn
        if not isinstance(name, str) or not name:
            raise AgentValidationError("saga.add requires a non-empty name")
        if not callable(compensate_fn):
            raise AgentValidationError(f"saga {name!r}: compensation must be callable")
        ctx = self._ctx
        path = ctx._next_path(f"~{name}")
        if ctx._client is not None:
            params: dict[str, Any] = {"name": name, "step_path": path}
            await ctx._wire_request(
                "saga.register", params,
                idempotency_key=fingerprint_command("saga.register", path, {"name": name}),
                step_path=path,
            )
        entry = SagaEntry(name=name, compensate=compensate_fn, result=result, step_path=path)
        self._stack.append(entry)
        return entry

    register = add

    async def __call__(self, name: str, fn: Any, *, compensate: Any = None, **_opts: Any) -> Any:
        """Legacy P-08 form: run fn as a step, then register compensate."""
        result = await self._ctx.step(name, fn)
        if compensate is not None:
            await self.add(name, compensate, result=result)
        return result

    async def run_compensations(self, entries: Optional[list[SagaEntry]] = None) -> None:
        """Run compensations LIFO, each as its own recorded step, shielded
        from cancellation (04 §4.5). All are attempted; failures raise
        :class:`SagaIncompleteError` (subcode ``saga_incomplete``)."""
        ctx = self._ctx
        if entries is None:
            batch = list(reversed(self._stack))
            self._stack = []
        else:
            batch = list(reversed(entries))
        failures: list[dict[str, Any]] = []
        first_error: Optional[BaseException] = None
        for entry in batch:
            entry_snapshot = entry

            async def _run() -> Any:
                return await _call_compensation(entry_snapshot, ctx)

            try:
                await ctx._await_shielded(ctx.step(f"~{entry.name}", _run))
            except asyncio.CancelledError as exc:
                if first_error is None:
                    first_error = exc
                failures.append({"name": entry.name, "code": "cancelled", "message": "compensation cancelled"})
            except BaseException as exc:  # best-effort: keep unwinding the stack
                if first_error is None:
                    first_error = exc
                failures.append({
                    "name": entry.name,
                    "code": getattr(exc, "code", type(exc).__name__),
                    "message": str(getattr(exc, "message", exc))[:200],
                })
        if failures:
            cause = first_error if isinstance(first_error, AgentStoreError) else None
            error = SagaIncompleteError(
                "saga compensations incomplete: "
                + ", ".join(str(f["name"]) for f in failures),
                details={
                    "subcode": "saga_incomplete",
                    "failed": [f["name"] for f in failures],
                    "failures": failures,
                },
                cause=cause,
            )
            if first_error is not None and cause is None:
                error.__cause__ = first_error
            raise error

    # Internal alias used by serve()/scope cleanup.
    _run_compensations = run_compensations

    def scope(self) -> "_SagaScopeCM":
        return _SagaScopeCM(self)


class _SagaScopeCM:
    """async with ctx.saga.scope(): compensate this block's registrations
    (only) on failure/cancel; success keeps them on the outer stack."""

    def __init__(self, saga: _SagaHandle) -> None:
        self._saga = saga
        self._start = 0

    async def __aenter__(self) -> _SagaHandle:
        self._start = len(self._saga._stack)
        return self._saga

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
        if exc_type is None:
            return False
        added = self._saga._stack[self._start:]
        del self._saga._stack[self._start:]
        if not added:
            return False
        try:
            await self._saga.run_compensations(added)
        except SagaIncompleteError as comp_error:
            comp_error.__cause__ = exc if isinstance(exc, BaseException) else comp_error.__cause__
            raise comp_error
        return False


class _ScopeState:
    """Handle returned by ``async with ctx.scope(...)``."""

    def __init__(self, ctx: "AgentContext", *, timeout_seconds: Optional[float], budget_minor: Optional[int]) -> None:
        self._ctx = ctx
        self.timeout_seconds = timeout_seconds
        self.budget_minor = budget_minor
        self.timed_out = False
        self.step_path = ""

    @property
    def cancel_requested(self) -> bool:
        return self.timed_out or self._ctx._cancel_requested


class _ScopeCM:
    """async with ctx.scope(timeout=..., budget=...): no-orphan boundary.

    Uses ``asyncio.timeout`` for the deadline and cancels/joins every
    task tracked inside the scope (via ctx.parallel branches, ctx.spawn,
    or _track_task) on every exit path. Timeout expiry surfaces as
    :class:`StepTimeoutError`. Budget is recorded for the host boundary;
    local enforcement is the host's spend metering (int minor units).
    """

    def __init__(
        self,
        ctx: "AgentContext",
        *,
        timeout_seconds: Optional[float],
        budget_minor: Optional[int],
    ) -> None:
        self._ctx = ctx
        self._timeout_seconds = timeout_seconds
        self.state = _ScopeState(ctx, timeout_seconds=timeout_seconds, budget_minor=budget_minor)
        self._timeout_cm: Any = None
        self._tasks: set[asyncio.Task[Any]] = set()
        self._path = ""

    async def __aenter__(self) -> _ScopeState:
        ctx = self._ctx
        self._path = ctx._next_path("scope")
        self.state.step_path = self._path
        ctx._step_stack.append(self._path)
        ctx._scope_stack.append(self._tasks)
        if self._timeout_seconds is not None:
            self._timeout_cm = asyncio.timeout(self._timeout_seconds)
            await self._timeout_cm.__aenter__()
        return self.state

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
        ctx = self._ctx
        expired = False
        if self._timeout_cm is not None:
            try:
                suppressed = await self._timeout_cm.__aexit__(exc_type, exc, tb)
                expired = bool(suppressed)
            except (TimeoutError, asyncio.TimeoutError):
                # Python 3.11 asyncio.timeout converts the expiry
                # cancellation to TimeoutError instead of suppressing it.
                expired = True
            expired_fn = getattr(self._timeout_cm, "expired", None)
            if callable(expired_fn):
                try:
                    expired = expired or bool(expired_fn())
                except Exception:
                    pass
        self.state.timed_out = expired
        # Cancel + join tracked children (shielded cleanup join).
        pending = [t for t in self._tasks if not t.done() and t is not asyncio.current_task()]
        for task in pending:
            task.cancel()
        if pending:
            async def _join() -> None:
                await asyncio.gather(*pending, return_exceptions=True)

            await ctx._await_shielded(_join())
        if ctx._scope_stack and ctx._scope_stack[-1] is self._tasks:
            ctx._scope_stack.pop()
        elif self._tasks in ctx._scope_stack:
            ctx._scope_stack.remove(self._tasks)
        if ctx._step_stack and ctx._step_stack[-1] == self._path:
            ctx._step_stack.pop()
        elif self._path in ctx._step_stack:
            ctx._step_stack.remove(self._path)
        if expired and (exc_type is None or exc_type is asyncio.CancelledError or exc_type in (TimeoutError, asyncio.TimeoutError)):
            raise StepTimeoutError(
                f"scope at {self._path!r} timed out", step_path=self._path
            ) from (exc if isinstance(exc, BaseException) else None)
        return False


class _ShieldCM:
    """ctx.shield: bounded cancellation-exempt region (04 §7.3).

    Two forms:

    - ``async with ctx.shield(timeout=...):`` increments the context
      shield depth; ctx primitives (steps, sleeps, waits, saga
      compensations) await their inner work under ``asyncio.shield``
      with done-tracking, so an outer cancellation is delivered only
      after the shielded primitive completes. Raw ``asyncio`` awaits
      written directly in the block are not intercepted (the anyio
      checkpoint limitation) — use ctx primitives inside the block.
    - ``await ctx.shield(fn)``: runs ``fn`` as a tracked task awaited
      via ``asyncio.shield`` retry loops; cancellation arriving during
      the run is recorded and re-delivered after ``fn`` completes.
    """

    def __init__(
        self,
        ctx: "AgentContext",
        *,
        fn: Any = None,
        timeout_seconds: Optional[float] = None,
    ) -> None:
        self._ctx = ctx
        self._fn = fn
        self._timeout_seconds = timeout_seconds
        self._timeout_cm: Any = None
        self._tasks: set[asyncio.Task[Any]] = set()
        self.cancel_pending = False

    async def __aenter__(self) -> "_ShieldCM":
        ctx = self._ctx
        ctx._shield_depth += 1
        task = asyncio.current_task()
        if task is not None and task.cancelling() > 0:
            task.uncancel()
            self.cancel_pending = True
        if self._timeout_seconds is not None:
            self._timeout_cm = asyncio.timeout(self._timeout_seconds)
            await self._timeout_cm.__aenter__()
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
        ctx = self._ctx
        expired = False
        if self._timeout_cm is not None:
            try:
                suppressed = await self._timeout_cm.__aexit__(exc_type, exc, tb)
                expired = bool(suppressed)
            except (TimeoutError, asyncio.TimeoutError):
                expired = True
            expired_fn = getattr(self._timeout_cm, "expired", None)
            if callable(expired_fn):
                try:
                    expired = expired or bool(expired_fn())
                except Exception:
                    pass
        pending = [t for t in self._tasks if not t.done()]
        for tracked in pending:
            tracked.add_done_callback(lambda _t: None)
        if pending:
            async def _join() -> None:
                await asyncio.gather(*pending, return_exceptions=True)

            await ctx._await_shielded(_join())
        ctx._shield_depth = max(0, ctx._shield_depth - 1)
        if exc_type is asyncio.CancelledError:
            task = asyncio.current_task()
            if task is not None and task.cancelling() > 0:
                task.uncancel()
            self.cancel_pending = True
        if expired and (exc_type is None or exc_type is asyncio.CancelledError or exc_type in (TimeoutError, asyncio.TimeoutError)):
            raise StepTimeoutError("shield timed out") from (exc if isinstance(exc, BaseException) else None)
        if exc_type is None and ctx._shield_cancel_pending > 0:
            ctx._shield_cancel_pending -= 1
            raise asyncio.CancelledError()
        return False

    def __await__(self) -> Any:
        return self._run_fn().__await__()

    async def _run_fn(self) -> Any:
        ctx = self._ctx
        result_coro = _invoke_to_coro(self._fn, ctx) if self._fn is not None else None
        if result_coro is None:
            raise AgentValidationError("ctx.shield(fn) requires a callable")
        task: asyncio.Task[Any] = asyncio.ensure_future(result_coro)
        ctx._track_task(task)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        loop = asyncio.get_running_loop()
        deadline = None if self._timeout_seconds is None else loop.time() + self._timeout_seconds
        got_cancel = False
        while not task.done():
            wait_timeout: Optional[float] = None
            if deadline is not None:
                wait_timeout = deadline - loop.time()
                if wait_timeout <= 0:
                    task.cancel()
                    try:
                        await asyncio.gather(task, return_exceptions=True)
                    except asyncio.CancelledError:
                        pass
                    raise StepTimeoutError("shield timed out")
            try:
                if wait_timeout is None:
                    await asyncio.shield(task)
                else:
                    await asyncio.wait_for(asyncio.shield(task), wait_timeout)
                break
            except asyncio.TimeoutError:
                task.cancel()
                try:
                    await asyncio.gather(task, return_exceptions=True)
                except asyncio.CancelledError:
                    pass
                raise StepTimeoutError("shield timed out")
            except asyncio.CancelledError:
                if task.done():
                    break
                got_cancel = True
                current = asyncio.current_task()
                if current is not None and current.cancelling() > 0:
                    current.uncancel()
                continue
        if got_cancel:
            current = asyncio.current_task()
            if current is not None and current.cancelling() > 0:
                current.uncancel()
            raise asyncio.CancelledError()
        return task.result()


def _invoke_to_coro(fn: Any, ctx: Any) -> Any:
    """Call fn() or fn(ctx) by arity; wrap non-awaitables in a coroutine."""
    try:
        sig = inspect.signature(fn)
        params = [
            p for p in sig.parameters.values()
            if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD, p.VAR_POSITIONAL)
        ]
        takes_arg = len(params) >= 1
    except (TypeError, ValueError):
        takes_arg = False
    result = fn(ctx) if takes_arg else fn()
    if _is_awaitable(result):
        return result

    async def _wrap(value: Any = result) -> Any:
        return value

    return _wrap()


# ---------------------------------------------------------------------------
# M4 shared helpers (memory / artifacts)
# ---------------------------------------------------------------------------

_MEMORY_NAMESPACES = frozenset({"run", "session", "user", "agent", "team"})


def _validate_memory_key(key: Any, what: str = "memory key") -> str:
    if not isinstance(key, str) or not key:
        raise InvalidArgumentError(f"{what} must be a non-empty string")
    return key


def _resolve_ttl_ms(ttl: Any, ttl_ms: Any, kwargs: dict[str, Any]) -> Optional[int]:
    if ttl_ms is None and "ttlMs" in kwargs:
        ttl_ms = kwargs.pop("ttlMs")
    value = ttl_ms if ttl_ms is not None else ttl
    if value is None:
        return None
    ms = _duration_ms(value)
    if ms is None or ms < 0:
        raise InvalidArgumentError("ttl must be a non-negative timedelta or integer milliseconds")
    return ms


def _validate_limit(limit: Any) -> Optional[int]:
    if limit is None:
        return None
    if not isinstance(limit, int) or isinstance(limit, bool) or not (1 <= limit <= 1000):
        raise InvalidArgumentError("limit must be an integer in [1, 1000]")
    return limit


def _memory_provenance(namespace: str, item: dict[str, Any], key: str, version: str, labels: list[str]) -> dict[str, Any]:
    provenance: dict[str, Any] = {}
    raw_prov = item.get("provenance")
    if isinstance(raw_prov, dict):
        provenance.update(copy.deepcopy(raw_prov))
    provenance.setdefault("namespace", namespace)
    provenance.setdefault("key", key)
    provenance.setdefault("version", version)
    provenance.setdefault("labels", list(labels))
    return provenance


def _parse_memory_entry(namespace: str, item: dict[str, Any]) -> MemoryEntry:
    key = str(item.get("key") or "")
    version = str(item.get("version") or item.get("etag") or "")
    labels_raw = item.get("labels") or []
    labels = [str(x) for x in labels_raw] if isinstance(labels_raw, list) else []
    score_raw = item.get("score")
    score = float(score_raw) if isinstance(score_raw, (int, float)) and not isinstance(score_raw, bool) else None
    return MemoryEntry(
        key=key,
        value=item.get("value"),
        etag=version,
        namespace=namespace,
        labels=labels,
        provenance=_memory_provenance(namespace, item, key, version, labels),
        score=score,
        raw=copy.deepcopy(item),
    )


def _is_cas_conflict(exc: BaseException) -> bool:
    if not isinstance(exc, AgentStoreError):
        return False
    if exc.subcode in ("cas_conflict", "memory_cas_conflict"):
        return True
    if exc.code == "precondition_failed":
        return True
    return str((exc.details or {}).get("subcode") or "") in ("cas_conflict", "memory_cas_conflict")


def _raise_cas_conflict(exc: AgentStoreError, namespace: str, key: str, expected: Any) -> MemoryCasConflictError:
    details: dict[str, Any] = {"namespace": namespace, "key": key, "expected_version": str(expected)}
    for dkey, dvalue in (exc.details or {}).items():
        if dkey != "subcode":
            details.setdefault(dkey, dvalue)
    return MemoryCasConflictError(
        str(exc) or "memory cas conflict",
        subcode="cas_conflict",
        details=details,
        cause=exc,
        step_path=exc.step_path,
    )


def _unwrap_result(value: Any) -> Any:
    if isinstance(value, dict) and isinstance(value.get("result"), dict):
        inner = value["result"]
        # A memory.get payload carries its own key/value at top level; only
        # unwrap when the envelope adds nothing of its own.
        if not any(k in value for k in ("key", "value", "version", "artifact_id", "items", "hits")):
            return inner
    return value


def _artifact_id_of(ref: Any) -> str:
    if isinstance(ref, ArtifactRef):
        return ref.artifact_id
    if isinstance(ref, str):
        return ref
    if isinstance(ref, dict):
        aid = ref.get("$artifact") or ref.get("artifact_id") or ref.get("id")
        if isinstance(aid, str):
            return aid
    raise InvalidArgumentError("artifact reference must be an id string, ArtifactRef, or spillover dict")


def _parse_artifact_ref(item: Any) -> ArtifactRef:
    if isinstance(item, ArtifactRef):
        return item
    if isinstance(item, str):
        return ArtifactRef(artifact_id=item)
    if isinstance(item, dict):
        data = _unwrap_result(item)
        if not isinstance(data, dict):
            return ArtifactRef(raw={"value": data})
        size_raw = data.get("bytes")
        if not isinstance(size_raw, int) or isinstance(size_raw, bool):
            size_raw = data.get("size_bytes", data.get("size", 0))
        labels_raw = data.get("labels") or []
        return ArtifactRef(
            artifact_id=str(data.get("$artifact") or data.get("artifact_id") or data.get("id") or ""),
            sha256=str(data.get("sha256") or ""),
            bytes=int(size_raw) if isinstance(size_raw, int) and not isinstance(size_raw, bool) else 0,
            media_type=str(data["media_type"]) if isinstance(data.get("media_type"), str) else (
                str(data["content_type"]) if isinstance(data.get("content_type"), str) else None
            ),
            filename=str(data["filename"]) if isinstance(data.get("filename"), str) else (
                str(data["name"]) if isinstance(data.get("name"), str) else None
            ),
            created_at=str(data["created_at"]) if isinstance(data.get("created_at"), str) else None,
            labels=[str(x) for x in labels_raw] if isinstance(labels_raw, list) else [],
            raw=copy.deepcopy(data),
        )
    return ArtifactRef(raw={"value": item})


def _decode_artifact_content(content: Any, result: dict[str, Any], expected_sha256: str) -> bytes:
    if isinstance(content, (bytes, bytearray, memoryview)):
        return bytes(content)
    if isinstance(content, dict) and set(content.keys()) == {"$bytes_base64"} and isinstance(content.get("$bytes_base64"), str):
        try:
            return base64.b64decode(str(content["$bytes_base64"]).encode("ascii"), validate=False)
        except Exception as exc:
            raise ProtocolError("artifact content $bytes_base64 envelope is invalid") from exc
    if (
        isinstance(content, list) and content
        and all(isinstance(el, dict) and set(el.keys()) == {"$bytes_base64"} and isinstance(el.get("$bytes_base64"), str) for el in content)
    ):
        parts: list[bytes] = []
        for element in content:
            parts.append(base64.b64decode(str(element["$bytes_base64"]).encode("ascii"), validate=False))
        return b"".join(parts)
    if isinstance(content, str):
        # Runtime-host signal: content_base64 carries the (possibly
        # range-sliced) bytes while content mirrors it as a string.
        host_b64 = result.get("content_base64") or result.get("data_base64")
        if isinstance(host_b64, str) and host_b64:
            try:
                return base64.b64decode(host_b64.encode("ascii"), validate=False)
            except Exception:
                pass
        encoding = str(result.get("content_encoding") or result.get("encoding") or "")
        if encoding == "base64":
            try:
                return base64.b64decode(content.encode("ascii"), validate=False)
            except Exception as exc:
                raise ProtocolError("artifact.get content is not valid base64") from exc
        utf8 = content.encode("utf-8")
        if expected_sha256 and hashlib.sha256(utf8).hexdigest() == expected_sha256:
            return utf8
        try:
            decoded = base64.b64decode(content.encode("ascii"), validate=True)
        except Exception:
            return utf8
        if expected_sha256 and hashlib.sha256(decoded).hexdigest() == expected_sha256:
            return decoded
        return utf8
    if isinstance(content, list) and all(isinstance(x, int) and not isinstance(x, bool) for x in content):
        try:
            return bytes(content)
        except ValueError as exc:
            raise ProtocolError("artifact.get content byte values out of range") from exc
    try:
        return canonical_bytes(content)
    except (TypeError, ValueError) as exc:
        raise ProtocolError(f"artifact.get content has unsupported type {type(content).__name__}") from exc


class _MemoryNamespaceHandle:
    """``ctx.memory.<namespace>`` — recorded commands (04 row 4).

    Each op allocates a deterministic path (``memory.put#0`` … under the
    enclosing step), resolves from the recorded history/step cache in
    durable mode without re-issuing the wire call, else issues the wire
    method with a fingerprint idempotency key (the tools/timer pattern).
    """

    def __init__(self, ctx: "AgentContext", namespace: str) -> None:
        self._ctx = ctx
        self.namespace = namespace

    @staticmethod
    def _recorded_usable(op: str, recorded: Any) -> bool:
        """Host ``memory.*.completed`` payloads are metadata-only for
        reads (no values/items); those cannot reconstruct a result, so
        the op falls through to a live fetch instead of returning an
        empty entry. Result-bearing shapes (step-cache pattern) hit."""
        if not isinstance(recorded, dict):
            return True
        if "result" in recorded:
            return True
        if op == "get":
            return "value" in recorded
        if op in ("query", "list"):
            return any(k in recorded for k in ("items", "hits", "entries", "results"))
        if op == "export":
            return "export_id" in recorded or "id" in recorded
        return True

    async def _call(self, op: str, params: dict[str, Any]) -> Any:
        ctx = self._ctx
        method = f"memory.{op}"
        path = ctx._next_path(method)
        recorded = ctx._m4_lookup("memory", method, path)
        if recorded is not None and self._recorded_usable(op, recorded):
            return recorded
        wire_labels = params.get("labels") if isinstance(params.get("labels"), list) else []
        result = await ctx._wire_request(
            method,
            params,
            idempotency_key=fingerprint_command(method, path, params),
            step_path=path,
            labels=wire_labels,
        )
        ctx._m4_store("memory", path, result)
        return result

    def _value_params(self, value: Any, labels: Any) -> dict[str, Any]:
        _assert_no_secret(value, "memory.put")
        security, _entry = _split_labels_opt(labels, value)
        if "secret" in security:
            raise SecretExposureError(
                "secret-labelled values must not be written to memory",
                subcode="secret_exposure",
                details={"surface": "memory.put"},
            )
        wire_value = _validate_json_value(value, "memory value")
        params = _labels_wire_params(labels, value)
        params["value"] = wire_value
        return params

    async def get(self, key: Any = None, **kwargs: Any) -> Optional[MemoryEntry]:
        if key is None:
            key = kwargs.pop("key", None)
        key = _validate_memory_key(key)
        params: dict[str, Any] = {"key": key, "namespace": self.namespace}
        try:
            result = await self._call("get", params)
        except NotFoundError:
            return None
        result = _unwrap_result(result)
        if result is None:
            return None
        if isinstance(result, dict):
            if not result:
                return None
            merged = dict(result)
            merged.setdefault("key", key)
            return _parse_memory_entry(self.namespace, merged)
        return MemoryEntry(
            key=key, value=result, namespace=self.namespace,
            provenance={"namespace": self.namespace, "key": key, "version": "", "labels": []},
        )

    async def put(
        self, key: Any = None, value: Any = None, *,
        ttl: Any = None, ttl_ms: Any = None, labels: Any = None,
        expected_version: Any = None, create_only: Any = None, **kwargs: Any,
    ) -> MemoryWriteResult:
        if key is None:
            key = kwargs.pop("key", None)
        if value is None and "value" in kwargs:
            value = kwargs.pop("value")
        key = _validate_memory_key(key)
        params: dict[str, Any] = {"key": key, "namespace": self.namespace}
        params.update(self._value_params(value, labels if labels is not None else kwargs.pop("labels", None)))
        resolved_ttl = _resolve_ttl_ms(ttl, ttl_ms, kwargs)
        if resolved_ttl is not None:
            params["ttl_ms"] = resolved_ttl
        if expected_version is None:
            expected_version = kwargs.pop("expected_version", None)
        if expected_version is not None:
            params["expected_version"] = str(expected_version)
        if create_only is None:
            create_only = kwargs.pop("create_only", None)
        if create_only is not None:
            params["create_only"] = bool(create_only)
        result = _unwrap_result(await self._call("put", params))
        return self._parse_write_result(result, key)

    def _parse_write_result(self, result: Any, key: str) -> MemoryWriteResult:
        if isinstance(result, dict):
            labels_raw = result.get("labels") or []
            return MemoryWriteResult(
                key=str(result.get("key") or key),
                etag=str(result.get("version") or result.get("etag") or ""),
                namespace=self.namespace,
                labels=[str(x) for x in labels_raw] if isinstance(labels_raw, list) else [],
                raw=copy.deepcopy(result),
            )
        return MemoryWriteResult(key=key, namespace=self.namespace)

    async def cas(
        self, key: Any = None, expected: Any = None, value: Any = None, *,
        expected_etag: Any = None, expected_version: Any = None, etag: Any = None,
        ttl: Any = None, ttl_ms: Any = None, labels: Any = None, **kwargs: Any,
    ) -> MemoryWriteResult:
        if key is None:
            key = kwargs.pop("key", None)
        if expected is None:
            expected = expected_etag if expected_etag is not None else (
                expected_version if expected_version is not None else etag)
        if expected is None:
            expected = kwargs.pop("expected_version", kwargs.pop("expected_etag", kwargs.pop("etag", None)))
        if value is None and "value" in kwargs:
            value = kwargs.pop("value")
        key = _validate_memory_key(key)
        if expected is None:
            raise InvalidArgumentError(
                "memory.cas requires the expected etag/version "
                "(pass '' when the key is known to be absent, per 05 EX-16)"
            )
        params: dict[str, Any] = {
            "key": key, "namespace": self.namespace,
            "expected_version": str(expected),
        }
        params.update(self._value_params(value, labels if labels is not None else kwargs.pop("labels", None)))
        resolved_ttl = _resolve_ttl_ms(ttl, ttl_ms, kwargs)
        if resolved_ttl is not None:
            params["ttl_ms"] = resolved_ttl
        try:
            result = await self._call("cas", params)
        except AgentStoreError as exc:
            if _is_cas_conflict(exc):
                raise _raise_cas_conflict(exc, self.namespace, key, expected) from exc
            raise
        return self._parse_write_result(_unwrap_result(result), key)

    async def delete(
        self, key: Any = None, *, expected_version: Any = None,
        expected_etag: Any = None, **kwargs: Any,
    ) -> bool:
        if key is None:
            key = kwargs.pop("key", None)
        key = _validate_memory_key(key)
        params: dict[str, Any] = {"key": key, "namespace": self.namespace}
        expected = expected_version if expected_version is not None else expected_etag
        if expected is None:
            expected = kwargs.pop("expected_version", kwargs.pop("expected_etag", None))
        if expected is not None:
            params["expected_version"] = str(expected)
        result = _unwrap_result(await self._call("delete", params))
        if isinstance(result, dict) and isinstance(result.get("deleted"), bool):
            return bool(result["deleted"])
        return bool(result)

    async def list(
        self, opts: Any = None, *, prefix: Any = None, limit: Any = None,
        cursor: Any = None, labels: Any = None, **kwargs: Any,
    ) -> MemoryListResult:
        if isinstance(opts, dict):
            merged = dict(opts)
            merged.update(kwargs)
            kwargs = merged
        prefix = prefix if prefix is not None else kwargs.pop("prefix", None)
        limit = _validate_limit(limit if limit is not None else kwargs.pop("limit", None))
        cursor = cursor if cursor is not None else kwargs.pop("cursor", None)
        labels = labels if labels is not None else kwargs.pop("labels", None)
        params: dict[str, Any] = {"namespace": self.namespace}
        if prefix is not None:
            if not isinstance(prefix, str):
                raise InvalidArgumentError("memory.list prefix must be a string")
            params["prefix"] = prefix
        if limit is not None:
            params["limit"] = limit
        if cursor is not None:
            params["cursor"] = str(cursor)
        if labels is not None:
            params.update(_labels_wire_params(labels))
        result = _unwrap_result(await self._call("list", params))
        entries: list[MemoryListEntry] = []
        next_cursor: Optional[str] = None
        raw: dict[str, Any] = {}
        if isinstance(result, dict):
            raw = result
            items = result.get("items") or result.get("entries") or []
            if isinstance(items, list):
                for item in items:
                    if isinstance(item, dict):
                        labels_raw = item.get("labels") or []
                        entries.append(MemoryListEntry(
                            key=str(item.get("key") or ""),
                            etag=str(item.get("version") or item.get("etag") or ""),
                            namespace=self.namespace,
                            labels=[str(x) for x in labels_raw] if isinstance(labels_raw, list) else [],
                            raw=copy.deepcopy(item),
                        ))
                    elif isinstance(item, str):
                        entries.append(MemoryListEntry(key=item, namespace=self.namespace))
            cursor_raw = result.get("next_cursor", result.get("nextCursor"))
            next_cursor = str(cursor_raw) if isinstance(cursor_raw, str) else None
        return MemoryListResult(entries=entries, next_cursor=next_cursor, namespace=self.namespace, raw=raw)

    async def query(
        self, opts: Any = None, *, labels: Any = None, prefix: Any = None,
        text: Any = None, limit: Any = None, cursor: Any = None,
        predicate: Any = None, **kwargs: Any,
    ) -> MemoryQueryResult:
        if isinstance(opts, dict):
            merged = dict(opts)
            for key in list(merged.keys()):
                if key not in kwargs:
                    kwargs[key] = merged[key]
        labels = labels if labels is not None else kwargs.pop("labels", None)
        prefix = prefix if prefix is not None else kwargs.pop("prefix", None)
        text = text if text is not None else kwargs.pop("text", None)
        limit = _validate_limit(limit if limit is not None else kwargs.pop("limit", None))
        cursor = cursor if cursor is not None else kwargs.pop("cursor", None)
        predicate = predicate if predicate is not None else kwargs.pop("predicate", None)
        _assert_no_secret(predicate, "memory.query")
        wire_predicate = self._build_predicate(predicate, labels, prefix, text)
        params: dict[str, Any] = {"namespace": self.namespace, "predicate": wire_predicate}
        if labels is not None:
            params.update(_labels_wire_params(labels))
        if limit is not None:
            params["limit"] = limit
        if cursor is not None:
            params["cursor"] = str(cursor)
        result = _unwrap_result(await self._call("query", params))
        hits: list[MemoryEntry] = []
        next_cursor: Optional[str] = None
        raw: dict[str, Any] = {}
        if isinstance(result, dict):
            raw = result
            items = result.get("items") or result.get("hits") or result.get("results") or []
            if isinstance(items, list):
                for item in items:
                    if isinstance(item, dict):
                        hits.append(_parse_memory_entry(self.namespace, item))
            cursor_raw = result.get("next_cursor", result.get("nextCursor"))
            next_cursor = str(cursor_raw) if isinstance(cursor_raw, str) else None
        return MemoryQueryResult(hits=hits, next_cursor=next_cursor, namespace=self.namespace, raw=raw)

    @staticmethod
    def _build_predicate(predicate: Any, labels: Any, prefix: Any, text: Any) -> dict[str, Any]:
        if predicate is not None:
            wire = _validate_json_value(predicate, "memory query predicate")
            if not isinstance(wire, dict) or wire.get("op") not in ("eq", "prefix", "contains", "and", "or", "not"):
                raise InvalidArgumentError("memory query predicate must be a MemoryPredicate {op, ...}")
            return wire
        args: list[dict[str, Any]] = []
        if prefix is not None:
            if not isinstance(prefix, str) or not prefix:
                raise InvalidArgumentError("memory.query prefix must be a non-empty string")
            args.append({"op": "prefix", "field": "key", "value": prefix})
        if text is not None:
            if not isinstance(text, str) or not text:
                raise InvalidArgumentError("memory.query text must be a non-empty string")
            args.append({"op": "contains", "value": text})
        if labels is not None:
            security, entry_map = _split_labels_opt(labels)
            if entry_map is not None:
                for map_key in sorted(entry_map.keys()):
                    args.append({"op": "eq", "field": f"labels.{map_key}", "value": entry_map[map_key]})
            for security_label in security:
                args.append({"op": "eq", "field": "labels", "value": security_label})
        if not args:
            return {"op": "and", "args": []}
        if len(args) == 1:
            return args[0]
        return {"op": "and", "args": args}

    async def export(self, *, format: Any = None, cursor: Any = None, **kwargs: Any) -> MemoryExport:
        params: dict[str, Any] = {"namespace": self.namespace}
        export_format = format if format is not None else kwargs.pop("format", None)
        if export_format is not None:
            params["format"] = str(export_format)
        export_cursor = cursor if cursor is not None else kwargs.pop("cursor", None)
        if export_cursor is not None:
            params["cursor"] = str(export_cursor)
        result = _unwrap_result(await self._call("export", params))
        export_id = ""
        artifact_ref: Optional[dict[str, Any]] = None
        items: list[MemoryEntry] = []
        raw: dict[str, Any] = {}
        if isinstance(result, dict):
            raw = result
            export_id = str(result.get("export_id") or result.get("id") or "")
            artifact_raw = result.get("artifact") or result.get("artifact_ref")
            if artifact_raw is not None:
                parsed = _parse_artifact_ref(artifact_raw)
                try:
                    artifact_ref = parsed.to_wire()
                except AgentValidationError:
                    artifact_ref = parsed.raw or None
            items_raw = result.get("items") or []
            if isinstance(items_raw, list):
                for item in items_raw:
                    if isinstance(item, dict):
                        items.append(_parse_memory_entry(self.namespace, item))
        return MemoryExport(
            export_id=export_id, namespace=self.namespace,
            artifact_ref=artifact_ref, items=items, raw=raw,
        )

    async def export_user(self, **kwargs: Any) -> MemoryExport:
        """Export the ``user`` namespace bundle (memory.export wire)."""
        if self.namespace == "user":
            return await self.export(**kwargs)
        return await self._ctx.memory.user.export(**kwargs)

    exportUser = export_user


class _MemoryHandle:
    """Namespace handles plus flat helpers (namespace as kw or first arg)."""

    def __init__(self, ctx: "AgentContext") -> None:
        self._ctx = ctx
        self.run = _MemoryNamespaceHandle(ctx, "run")
        self.session = _MemoryNamespaceHandle(ctx, "session")
        self.user = _MemoryNamespaceHandle(ctx, "user")
        self.agent = _MemoryNamespaceHandle(ctx, "agent")
        self.team = _MemoryNamespaceHandle(ctx, "team")

    def _handle(self, namespace: Any) -> _MemoryNamespaceHandle:
        if not isinstance(namespace, str) or namespace not in _MEMORY_NAMESPACES:
            raise InvalidArgumentError(
                f"memory namespace must be one of {sorted(_MEMORY_NAMESPACES)}, got {namespace!r}"
            )
        handle = getattr(self, namespace)
        assert isinstance(handle, _MemoryNamespaceHandle)
        return handle

    @staticmethod
    def _flat_ns_key(args: tuple[Any, ...], kwargs: dict[str, Any], default: str = "run") -> tuple[str, Any]:
        namespace = kwargs.pop("namespace", None) or kwargs.pop("ns", None)
        if len(args) >= 2 and isinstance(args[0], str) and args[0] in _MEMORY_NAMESPACES and namespace is None:
            return str(args[0]), args[1]
        if len(args) >= 1:
            return (str(namespace) if namespace is not None else default), args[0]
        raise InvalidArgumentError("memory flat helper requires a key (and namespace=... or (namespace, key))")

    async def get(self, *args: Any, **kwargs: Any) -> Optional[MemoryEntry]:
        namespace, key = self._flat_ns_key(args, kwargs)
        return await self._handle(namespace).get(key, **kwargs)

    async def put(self, *args: Any, **kwargs: Any) -> MemoryWriteResult:
        namespace = kwargs.pop("namespace", None) or kwargs.pop("ns", None)
        if len(args) >= 3 and isinstance(args[0], str) and args[0] in _MEMORY_NAMESPACES and namespace is None:
            namespace, key, value = args[0], args[1], args[2]
        elif len(args) >= 2:
            key, value = args[0], args[1]
            if namespace is None:
                raise InvalidArgumentError("flat memory.put requires namespace=... or (namespace, key, value)")
        else:
            raise InvalidArgumentError("flat memory.put requires (namespace, key, value) or (key, value, namespace=...)")
        return await self._handle(namespace).put(key, value, **kwargs)

    async def cas(self, *args: Any, **kwargs: Any) -> MemoryWriteResult:
        namespace = kwargs.pop("namespace", None) or kwargs.pop("ns", None)
        if len(args) >= 4 and isinstance(args[0], str) and args[0] in _MEMORY_NAMESPACES and namespace is None:
            namespace, key, expected, value = args[0], args[1], args[2], args[3]
        elif len(args) >= 3:
            key, expected, value = args[0], args[1], args[2]
            if namespace is None:
                raise InvalidArgumentError("flat memory.cas requires namespace=... or (namespace, key, expected, value)")
        else:
            raise InvalidArgumentError("flat memory.cas requires (namespace, key, expected, value) or (key, expected, value, namespace=...)")
        return await self._handle(namespace).cas(key, expected, value, **kwargs)

    async def delete(self, *args: Any, **kwargs: Any) -> bool:
        namespace, key = self._flat_ns_key(args, kwargs)
        return await self._handle(namespace).delete(key, **kwargs)

    async def list(self, *args: Any, **kwargs: Any) -> MemoryListResult:
        namespace = kwargs.pop("namespace", None) or kwargs.pop("ns", None)
        if args and isinstance(args[0], str) and args[0] in _MEMORY_NAMESPACES and namespace is None:
            namespace = args[0]
        if namespace is None:
            raise InvalidArgumentError("flat memory.list requires a namespace (positional or namespace=...)")
        return await self._handle(namespace).list(**kwargs)

    async def query(self, *args: Any, **kwargs: Any) -> MemoryQueryResult:
        namespace = kwargs.pop("namespace", None) or kwargs.pop("ns", None)
        if args and isinstance(args[0], str) and args[0] in _MEMORY_NAMESPACES and namespace is None:
            namespace = args[0]
        if namespace is None:
            raise InvalidArgumentError("flat memory.query requires a namespace (positional or namespace=...)")
        return await self._handle(namespace).query(**kwargs)

    async def export(self, namespace: Any = "user", **kwargs: Any) -> MemoryExport:
        return await self._handle(namespace).export(**kwargs)

    async def export_user(self, **kwargs: Any) -> MemoryExport:
        """User-data export bundle (memory.export, namespace=user)."""
        return await self.user.export(**kwargs)

    exportUser = export_user


class _ArtifactsHandle:
    """``ctx.artifacts`` — content-addressed blobs (04 row 5, 05 2.8/6.4).

    Wire shape (messages.schema.json): ``artifact.put {content,
    media_type?, filename?, labels?}`` -> ``{artifact_id, sha256,
    bytes}``; ``artifact.get {artifact_id}`` (offset/length ride as
    additional range fields) -> ``{content, sha256, bytes, ...}``.
    Binary content travels dual-encoded for host compat (JSON-only
    wire, 03 6.10.1): ``content={"$bytes_base64": ...}`` (TS hosts,
    digest over canonical envelope) plus ``content_base64=...``
    (runtime host, digest over raw bytes); either digest is accepted
    on return. String content travels inline as itself; generic JSON
    content travels as the JSON value. Spillover refs pass through.
    Reads accept string/envelope/content_base64 content forms.
    """

    def __init__(self, ctx: "AgentContext") -> None:
        self._ctx = ctx

    async def put(
        self, content: Any = None, content_type: Any = None, *,
        sha256: Any = None, filename: Any = None, name: Any = None,
        labels: Any = None, media_type: Any = None, **kwargs: Any,
    ) -> ArtifactRef:
        ctx = self._ctx
        # Dict/kwargs argument forms (05 put({bytes, contentType, ...})).
        if isinstance(content, dict) and any(k in content for k in ("content", "bytes", "data")) and not _is_spillover_ref(content):
            arg_dict = dict(content)
            content = arg_dict.pop("content", arg_dict.pop("bytes", arg_dict.pop("data", None)))
            content_type = content_type or arg_dict.pop("content_type", arg_dict.pop("contentType", arg_dict.pop("media_type", None)))
            filename = filename or arg_dict.pop("filename", arg_dict.pop("name", None))
            labels = labels if labels is not None else arg_dict.pop("labels", None)
            sha256 = sha256 if sha256 is not None else arg_dict.pop("sha256", None)
        if content is None:
            for alias in ("content", "bytes", "data"):
                if alias in kwargs:
                    content = kwargs.pop(alias)
                    break
        media_type_resolved = media_type or content_type or kwargs.pop("contentType", None)
        if filename is None:
            filename = name or kwargs.pop("filename", None)
        # Recorded replay first: never consume an async iterator on replay.
        path = ctx._next_path("artifact.put")
        recorded = ctx._m4_lookup("artifacts", "artifact.put", path)
        if recorded is not None:
            return _parse_artifact_ref(_unwrap_result(recorded))
        _assert_no_secret(content, "artifact.put")
        branded_source = content
        is_base64 = False
        if isinstance(content, ArtifactRef) or _is_spillover_ref(content):
            ref = _parse_artifact_ref(content)
            wire_ref = ref.to_wire()
            wire_content: Any = wire_ref
            raw: Optional[bytes] = None
            computed_sha = ref.sha256
            media_resolved = media_type_resolved
        else:
            raw, wire_content, default_media, is_base64 = await self._materialize(content)
            computed_sha = hashlib.sha256(raw).hexdigest()
            media_resolved = media_type_resolved or default_media
        if sha256 is not None:
            expected = str(sha256).lower()
            if not re.fullmatch(r"[a-f0-9]{64}", expected):
                raise InvalidArgumentError("artifact.put sha256 must be lowercase hex64")
            if expected != computed_sha:
                raise InvalidArgumentError(
                    "artifact.put sha256 does not match the content digest",
                    details={"expected_sha256": expected, "computed_sha256": computed_sha},
                )
        if media_resolved is not None and (not isinstance(media_resolved, str) or not media_resolved):
            raise InvalidArgumentError("artifact content_type/media_type must be a non-empty string")
        params: dict[str, Any] = {"content": wire_content}
        if media_resolved is not None:
            params["media_type"] = media_resolved
        if filename is not None:
            if not isinstance(filename, str) or not filename:
                raise InvalidArgumentError("artifact filename must be a non-empty string")
            params["filename"] = filename
        if raw is not None:
            params["bytes"] = len(raw)
            params["sha256"] = computed_sha
            if is_base64:
                # Dual encoding for host compat: TS hosts read the
                # {"$bytes_base64": ...} content envelope (sha over its
                # canonical bytes); the runtime host reads
                # content_base64 first (sha over the raw bytes). Both
                # ride along; receivers verify against either digest.
                params["content_encoding"] = "base64"
                if isinstance(wire_content, dict) and isinstance(wire_content.get("$bytes_base64"), str):
                    params["content_base64"] = wire_content["$bytes_base64"]
        security_labels, _entry_labels = _split_labels_opt(labels, branded_source)
        if "secret" in security_labels:
            raise SecretExposureError(
                "secret-labelled content must not be written as an artifact",
                subcode="secret_exposure",
                details={"surface": "artifact.put"},
            )
        label_params = _labels_wire_params(labels, branded_source)
        params.update(label_params)
        result = await ctx._wire_request(
            "artifact.put", params,
            idempotency_key=fingerprint_command("artifact.put", path, params),
            step_path=path,
            labels=security_labels,
        )
        ctx._m4_store("artifacts", path, result)
        data = _unwrap_result(result)
        if isinstance(data, dict) and data.get("streaming") and data.get("stream_id") and not (
            data.get("artifact_id") or data.get("$artifact")
        ):
            raise ProtocolError(
                "artifact.put streaming accepted without an artifact_id; "
                "the streaming-initiation result carries no final ref (protocol gap)"
            )
        ref = _parse_artifact_ref(data)
        if raw is not None and ref.sha256 and ref.sha256 != computed_sha:
            # Hosts disagree on the stored byte form (raw bytes vs the
            # canonical $bytes_base64 envelope vs the base64 string);
            # accept any of the digests of the forms actually sent.
            candidates = {computed_sha}
            try:
                candidates.add(sha256_hex(canonical_bytes(wire_content)))
            except (TypeError, ValueError):
                pass
            if isinstance(wire_content, dict) and isinstance(wire_content.get("$bytes_base64"), str):
                b64_text = str(wire_content["$bytes_base64"])
                candidates.add(hashlib.sha256(b64_text.encode("utf-8")).hexdigest())
                try:
                    candidates.add(sha256_hex(canonical_bytes(b64_text)))
                except (TypeError, ValueError):
                    pass
            if ref.sha256 not in candidates:
                raise ProtocolError(
                    "artifact.put result sha256 does not match the sent content digest",
                    details={"artifact_id": ref.artifact_id, "expected_sha256": computed_sha, "actual_sha256": ref.sha256},
                )
        return ref

    async def _materialize(self, content: Any) -> tuple[bytes, Any, Optional[str], bool]:
        if isinstance(content, (bytes, bytearray, memoryview)):
            raw = bytes(content)
            return raw, {"$bytes_base64": base64.b64encode(raw).decode("ascii")}, "application/octet-stream", True
        if isinstance(content, str):
            raw = content.encode("utf-8")
            return raw, content, "text/plain; charset=utf-8", False
        if hasattr(content, "__aiter__"):
            str_parts: list[str] = []
            byte_parts: list[bytes] = []
            saw_bytes = False
            saw_str = False
            async for chunk in content:
                if isinstance(chunk, str):
                    saw_str = True
                    str_parts.append(chunk)
                    byte_parts.append(chunk.encode("utf-8"))
                elif isinstance(chunk, (bytes, bytearray, memoryview)):
                    saw_bytes = True
                    byte_parts.append(bytes(chunk))
                else:
                    raise InvalidArgumentError("artifact.put async iterator chunks must be bytes or str")
            if saw_str and not saw_bytes:
                joined = "".join(str_parts)
                return joined.encode("utf-8"), joined, "text/plain; charset=utf-8", False
            raw = b"".join(byte_parts)
            return raw, {"$bytes_base64": base64.b64encode(raw).decode("ascii")}, "application/octet-stream", True
        if isinstance(content, (list, tuple)) and content and all(
            isinstance(c, (bytes, bytearray, memoryview, str)) for c in content
        ):
            if all(isinstance(c, str) for c in content):
                joined = "".join(content)
                return joined.encode("utf-8"), joined, "text/plain; charset=utf-8", False
            raw = b"".join(c.encode("utf-8") if isinstance(c, str) else bytes(c) for c in content)
            return raw, {"$bytes_base64": base64.b64encode(raw).decode("ascii")}, "application/octet-stream", True
        if isinstance(content, (list, tuple)) and all(
            isinstance(c, int) and not isinstance(c, bool) for c in content
        ):
            try:
                raw = bytes(content)
            except ValueError as exc:
                raise InvalidArgumentError("artifact.put byte values out of range") from exc
            return raw, {"$bytes_base64": base64.b64encode(raw).decode("ascii")}, "application/octet-stream", True
        wire = _validate_json_value(content, "artifact content")
        return canonical_bytes(wire), wire, "application/json", False

    @staticmethod
    def _range_params(offset: Any, length: Any) -> tuple[Optional[int], Optional[int]]:
        if offset is not None and (not isinstance(offset, int) or isinstance(offset, bool) or offset < 0):
            raise ArtifactRangeInvalidError("artifact range offset must be a non-negative integer")
        if length is not None and (not isinstance(length, int) or isinstance(length, bool) or length < 0):
            raise ArtifactRangeInvalidError("artifact range length must be a non-negative integer")
        return offset, length

    async def get(
        self, ref: Any = None, offset: Any = None, length: Any = None, *,
        start: Any = None, end: Any = None, range: Any = None, _depth: int = 0, **kwargs: Any,
    ) -> bytes:
        ctx = self._ctx
        if ref is None:
            ref = kwargs.pop("artifact_id", kwargs.pop("id", None))
        aid = _artifact_id_of(ref)
        ref_sha = ref.sha256 if isinstance(ref, ArtifactRef) else (
            str(ref.get("sha256") or "") if isinstance(ref, dict) else "")
        ref_bytes = ref.bytes if isinstance(ref, ArtifactRef) else (
            ref.get("bytes") if isinstance(ref, dict) and isinstance(ref.get("bytes"), int) else None)
        off, length_val = self._normalize_range(offset, length, start, end, range, kwargs)
        path = ctx._next_path("artifact.get")
        recorded = ctx._m4_lookup("artifacts", "artifact.get", path)
        if recorded is not None:
            recorded_data = _unwrap_result(recorded)
            # Host artifact.get.completed payloads carry metadata only
            # (no content); those fall through to a live fetch.
            if not isinstance(recorded_data, dict) or "content" in recorded_data:
                return self._decode_get_result(recorded_data, ref_sha, ref_bytes, off, length_val)
        if off is not None and isinstance(ref_bytes, int) and ref_bytes >= 0 and off > ref_bytes:
            raise ArtifactRangeInvalidError(
                "artifact range offset is beyond the artifact size",
                details={"artifact_id": aid, "offset": off, "bytes": ref_bytes},
            )
        params: dict[str, Any] = {"artifact_id": aid}
        if off is not None or length_val is not None:
            range_obj: dict[str, Any] = {}
            if off is not None:
                params["offset"] = off
                range_obj["start"] = off
            if length_val is not None:
                params["length"] = length_val
                if off is not None:
                    range_obj["end_exclusive"] = off + length_val
            if range_obj:
                params["range"] = range_obj
        result = await ctx._wire_request(
            "artifact.get", params,
            idempotency_key=fingerprint_command("artifact.get", path, params),
            step_path=path,
        )
        ctx._m4_store("artifacts", path, result)
        data = _unwrap_result(result)
        content = data.get("content") if isinstance(data, dict) else data
        if isinstance(content, ArtifactRef) or _is_spillover_ref(content):
            if _depth >= 2:
                raise ProtocolError("artifact.get spillover chain too deep", details={"artifact_id": aid})
            nested = _parse_artifact_ref(content)
            if nested.artifact_id == aid:
                raise ProtocolError(
                    "artifact.get returned a spillover ref for the same artifact",
                    details={"artifact_id": aid},
                )
            full = await self.get(nested, _depth=_depth + 1)
            if nested.sha256 and hashlib.sha256(full).hexdigest() != nested.sha256:
                raise ProtocolError(
                    "artifact content sha256 does not match its spillover ref",
                    details={"artifact_id": nested.artifact_id},
                )
            if isinstance(nested.bytes, int) and nested.bytes != len(full):
                raise ProtocolError(
                    "artifact content size does not match its spillover ref",
                    details={"artifact_id": nested.artifact_id, "expected_bytes": nested.bytes, "actual_bytes": len(full)},
                )
            return self._slice_range(full, off, length_val, len(full))
        return self._decode_get_result(data, ref_sha, ref_bytes, off, length_val)

    def _normalize_range(
        self, offset: Any, length: Any, start: Any, end: Any, range_value: Any, kwargs: dict[str, Any],
    ) -> tuple[Optional[int], Optional[int]]:
        if isinstance(range_value, dict):
            r_offset = range_value.get("start", range_value.get("offset"))
            r_end = range_value.get("end_exclusive", range_value.get("end"))
            r_length = range_value.get("length")
            if offset is None:
                offset = r_offset
            if length is None and r_length is not None:
                length = r_length
            if length is None and r_end is not None and offset is not None and isinstance(r_end, int) and isinstance(offset, int):
                length = r_end - offset
        elif isinstance(range_value, (list, tuple)) and len(range_value) == 2:
            if offset is None:
                offset = range_value[0]
            if length is None and isinstance(range_value[0], int) and isinstance(range_value[1], int):
                length = range_value[1] - range_value[0]
        if offset is None:
            offset = start if start is not None else kwargs.pop("offset", None)
        if length is None:
            length = kwargs.pop("length", None)
        if end is not None and length is None and isinstance(end, int) and isinstance(offset, int):
            length = end - offset
        off, len_val = self._range_params(offset, length)
        if len_val is not None and len_val < 0:
            raise ArtifactRangeInvalidError("artifact range end is before its start")
        return off, len_val

    def _decode_get_result(
        self, data: Any, ref_sha: str, ref_bytes: Optional[int],
        offset: Optional[int], length: Optional[int],
    ) -> bytes:
        if isinstance(data, dict):
            content = data.get("content", data)
            result_meta = data
        else:
            content = data
            result_meta = {}
        if _is_spillover_ref(content) or isinstance(content, ArtifactRef):
            # Recorded replay of a followed spillover cannot re-fetch here;
            # surface the metadata-backed failure rather than looping.
            raise ProtocolError("artifact.get recorded a spillover ref instead of content")
        expected_sha = str(result_meta.get("sha256") or ref_sha or "")
        total_raw = result_meta.get("bytes")
        total: Optional[int] = total_raw if isinstance(total_raw, int) and not isinstance(total_raw, bool) else ref_bytes
        raw = _decode_artifact_content(content, result_meta, expected_sha)
        if offset is None and length is None:
            if expected_sha and hashlib.sha256(raw).hexdigest() != expected_sha:
                # TS hosts digest canonicalBytes(content) (the stored
                # JsonValue form); accept that digest too.
                canonical_ok = False
                try:
                    canonical_ok = sha256_hex(canonical_bytes(content)) == expected_sha
                except (TypeError, ValueError):
                    canonical_ok = False
                if not canonical_ok:
                    raise ProtocolError(
                        "artifact.get content sha256 does not match the returned digest",
                        details={"expected_sha256": expected_sha},
                    )
            return raw
        return self._slice_range(raw, offset, length, total)

    @staticmethod
    def _slice_range(raw: bytes, offset: Optional[int], length: Optional[int], total: Optional[int]) -> bytes:
        if offset is None and length is None:
            return raw
        start = offset or 0
        if total is not None and total >= 0 and len(raw) >= total:
            # Host returned the full content (or the artifact is empty).
            return raw[start:(start + length) if length is not None else None]
        if start == 0:
            return raw[:length] if length is not None else raw
        if length is not None and len(raw) <= length:
            return raw  # host already sliced
        return raw[start:(start + length) if length is not None else None]

    async def get_range(self, ref: Any = None, range_or_start: Any = None, end_exclusive: Any = None, **kwargs: Any) -> bytes:
        if isinstance(range_or_start, dict):
            return await self.get(ref, range=range_or_start, **kwargs)
        if isinstance(range_or_start, (list, tuple)) and len(range_or_start) == 2 and end_exclusive is None:
            return await self.get(ref, range=range_or_start, **kwargs)
        return await self.get(ref, offset=range_or_start, end=end_exclusive, **kwargs)

    getRange = get_range

    async def get_stream(
        self, ref: Any = None, range: Any = None, *,
        offset: Any = None, length: Any = None, **kwargs: Any,
    ) -> AsyncIterator[bytes]:
        data = await self.get(ref, offset=offset, length=length, range=range, **kwargs)
        index = 0
        while index < len(data):
            yield data[index:index + 65536]
            index += 65536

    getStream = get_stream

    async def get_text(self, ref: Any = None, **kwargs: Any) -> str:
        return (await self.get(ref, **kwargs)).decode("utf-8")

    async def list(
        self, opts: Any = None, *, prefix: Any = None, limit: Any = None,
        cursor: Any = None, labels: Any = None, **kwargs: Any,
    ) -> ArtifactListResult:
        ctx = self._ctx
        if isinstance(opts, dict):
            merged = dict(opts)
            merged.update(kwargs)
            kwargs = merged
        prefix = prefix if prefix is not None else kwargs.pop("prefix", None)
        limit = _validate_limit(limit if limit is not None else kwargs.pop("limit", None))
        cursor = cursor if cursor is not None else kwargs.pop("cursor", None)
        labels = labels if labels is not None else kwargs.pop("labels", None)
        params: dict[str, Any] = {}
        if prefix is not None:
            if not isinstance(prefix, str):
                raise InvalidArgumentError("artifact.list prefix must be a string")
            params["prefix"] = prefix
        if limit is not None:
            params["limit"] = limit
        if cursor is not None:
            params["cursor"] = str(cursor)
        if labels is not None:
            params.update(_labels_wire_params(labels))
        path = ctx._next_path("artifact.list")
        recorded = ctx._m4_lookup("artifacts", "artifact.list", path)
        recorded_usable = recorded is not None and (
            not isinstance(_unwrap_result(recorded), dict)
            or any(k in _unwrap_result(recorded) for k in ("items", "entries"))
        )
        if recorded is not None and recorded_usable:
            result = _unwrap_result(recorded)
        else:
            result = _unwrap_result(await ctx._wire_request(
                "artifact.list", params,
                idempotency_key=fingerprint_command("artifact.list", path, params),
                step_path=path,
            ))
            ctx._m4_store("artifacts", path, result)
        items: list[ArtifactRef] = []
        next_cursor: Optional[str] = None
        raw: dict[str, Any] = {}
        if isinstance(result, dict):
            raw = result
            raw_items = result.get("items") or []
            if isinstance(raw_items, list):
                items = [_parse_artifact_ref(item) for item in raw_items]
            cursor_raw = result.get("next_cursor", result.get("nextCursor"))
            next_cursor = str(cursor_raw) if isinstance(cursor_raw, str) else None
        return ArtifactListResult(items=items, next_cursor=next_cursor, raw=raw)

    async def delete(self, ref: Any = None, **kwargs: Any) -> bool:
        ctx = self._ctx
        if ref is None:
            ref = kwargs.pop("artifact_id", kwargs.pop("id", None))
        aid = _artifact_id_of(ref)
        path = ctx._next_path("artifact.delete")
        recorded = ctx._m4_lookup("artifacts", "artifact.delete", path)
        if recorded is not None:
            result = _unwrap_result(recorded)
        else:
            params = {"artifact_id": aid}
            result = _unwrap_result(await ctx._wire_request(
                "artifact.delete", params,
                idempotency_key=fingerprint_command("artifact.delete", path, params),
                step_path=path,
            ))
            ctx._m4_store("artifacts", path, result)
        if isinstance(result, dict) and isinstance(result.get("deleted"), bool):
            return bool(result["deleted"])
        return bool(result)

    def make_ref(self, artifact_id: Any, sha256: Any = "", size_bytes: Any = 0) -> dict[str, Any]:
        """Sync spillover-dict helper (no wire call)."""
        return ArtifactRef(
            artifact_id=str(artifact_id), sha256=str(sha256),
            bytes=int(size_bytes) if isinstance(size_bytes, int) else 0,
        ).to_wire()

    async def ref(
        self, ref_or_id: Any = None, *, sha256: Any = None, bytes: Any = None,
        size_bytes: Any = None, **kwargs: Any,
    ) -> dict[str, Any]:
        """Resolve to the exact spillover dict {"$artifact", "sha256", "bytes"}.

        Complete refs (ArtifactRef / spillover dict / id+sha256+size)
        resolve locally with no wire call; a bare id resolves via
        ``artifact.list`` metadata (the catalog has no resolve verb).
        """
        if isinstance(ref_or_id, ArtifactRef):
            return ref_or_id.to_wire()
        if _is_spillover_ref(ref_or_id):
            return _parse_artifact_ref(ref_or_id).to_wire()
        size_value = bytes if bytes is not None else size_bytes
        if size_value is None:
            size_value = kwargs.pop("size", None)
        if sha256 is None and isinstance(ref_or_id, dict):
            sha256 = ref_or_id.get("sha256")
        if size_value is None and isinstance(ref_or_id, dict):
            size_value = ref_or_id.get("bytes", ref_or_id.get("size_bytes"))
        aid = _artifact_id_of(ref_or_id)
        if sha256 is not None and size_value is not None:
            return ArtifactRef(
                artifact_id=aid, sha256=str(sha256),
                bytes=int(size_value) if isinstance(size_value, int) and not isinstance(size_value, bool) else -1,
            ).to_wire()
        listing = await self.list(limit=1000)
        for item in listing.items:
            if item.artifact_id == aid:
                return item.to_wire()
        raise ArtifactNotFoundError(f"artifact {aid!r} not found", details={"artifact_id": aid})


class _SecretsHandle:
    """``ctx.secrets`` — handle-only (ADR-0014, App.C)."""

    def __init__(self, ctx: "AgentContext") -> None:
        self._ctx = ctx

    async def get(
        self, name: Any = None, *, required: bool = True,
        purpose: Any = None, **kwargs: Any,
    ) -> Optional[SecretHandle]:
        if name is None:
            name = kwargs.pop("secret_name", kwargs.pop("name", None))
        if "required" in kwargs:
            required = bool(kwargs.pop("required"))
        if not isinstance(name, str) or not name:
            raise InvalidArgumentError("secrets.get requires a non-empty secret name")
        params: dict[str, Any] = {"secret_name": name}
        purpose_value = purpose if purpose is not None else kwargs.pop("purpose", None)
        if purpose_value is not None:
            if not isinstance(purpose_value, str):
                raise InvalidArgumentError("secrets.get purpose must be a string")
            params["purpose"] = purpose_value
        try:
            result = await self._ctx._wire_request("secret.get", params, step_path=self._ctx.current_step_path())
        except PermissionDeniedError as exc:
            if not required:
                return None
            raise SecretDeniedError(
                str(exc) or "secret access denied",
                subcode=exc.subcode or "secret_denied",
                details=dict(exc.details or {}),
                cause=exc,
            ) from exc
        data = _unwrap_result(result)
        if not isinstance(data, dict):
            raise ProtocolError("secret.get result is not an object")
        handle_id = data.get("handle_id") or data.get("id") or data.get("$secret_ref")
        if not isinstance(handle_id, str) or not handle_id:
            # A bare value (pre-ADR-0014 shape) is never exposed or echoed.
            raise ProtocolError("secret.get result missing handle_id (bare secret values are never returned)")
        return SecretHandle(handle_id)


class _BudgetHandle:
    """``ctx.budget`` — wire-backed budget surface (M5): reserve/release/
    query/split over budget.* methods; remaining() reads a fresh snapshot."""

    def __init__(self, ctx: Optional["AgentContext"] = None) -> None:
        self._ctx = ctx

    async def _call(self, method: str, params: dict[str, Any]) -> Any:
        ctx = self._ctx
        if ctx is None:
            raise _unsupported(f"{method} without a context")
        step_path = ctx.current_step_path()
        labels = _validate_security_labels(_branded_labels(params))
        key = fingerprint_command(method, step_path, params)
        return await ctx._wire_request(method, params, idempotency_key=key, step_path=step_path, labels=labels)

    @staticmethod
    def _amount(amount: Any, kwargs: dict[str, Any]) -> int:
        value = kwargs.get("amount_minor", kwargs.get("amountMinor", amount))
        if isinstance(value, dict):
            value = value.get("amountMinor", value.get("amount_minor"))
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            raise AgentValidationError("budget amount must be a non-negative integer (minor units)")
        return value

    async def reserve(self, amount: Any = None, label: str = "", **kwargs: Any) -> Any:
        amt = self._amount(amount, kwargs)
        currency = str(kwargs.get("currency") or "USD")
        params: dict[str, Any] = {"amount_minor": amt, "currency": currency}
        if label:
            params["label"] = label
        res = await self._call("budget.reserve", params)
        out: dict[str, Any] = dict(res) if isinstance(res, dict) else {"result": res}
        rid = out.get("reservation_id")

        async def _release() -> Any:
            return await self.release(rid)

        out["release"] = _release
        return out

    async def release(self, reservation: Any = None, **kwargs: Any) -> Any:
        rid = reservation.get("reservation_id") if isinstance(reservation, dict) else reservation
        rid = rid or kwargs.get("reservation_id")
        if not isinstance(rid, str) or not rid:
            raise AgentValidationError("budget.release requires a reservation_id")
        return await self._call("budget.release", {"reservation_id": rid})

    async def query(self) -> Any:
        res = await self._call("budget.query", {})
        if isinstance(res, dict) and isinstance(res.get("budget_snapshot"), dict):
            return res["budget_snapshot"]
        return res

    async def split(self, child_run_id: Any = None, amount: Any = None, **kwargs: Any) -> Any:
        if isinstance(child_run_id, dict) and amount is None:
            data = child_run_id
            child_id = data.get("child_run_id") or data.get("childRunId")
            amount = data.get("amount_minor", data.get("amountMinor", data.get("amount")))
        else:
            child_id = child_run_id
        amt = self._amount(amount, kwargs)
        if not isinstance(child_id, str) or not child_id:
            raise AgentValidationError("budget.split requires child_run_id")
        return await self._call(
            "budget.split",
            {"child_run_id": child_id, "amount_minor": amt, "currency": str(kwargs.get("currency") or "USD")},
        )

    async def remaining(self) -> Any:
        snap = await self.query()
        if isinstance(snap, dict):
            if "remaining_minor" in snap:
                return snap["remaining_minor"]
            if "remainingMinor" in snap:
                return snap["remainingMinor"]
        return None


_CALLTONE = ("info", "success", "warning", "error")
_BADGE_TONES = ("info", "success", "warning", "error", "neutral")
_STEP_STATUSES = ("pending", "running", "completed", "failed", "cancelled")
_CHART_TYPES = ("bar", "line", "pie")
_ACTION_STYLES = ("primary", "secondary", "danger")
_FORM_FIELD_TYPES = ("text", "number", "boolean", "textarea")
_NOTIFY_SEVERITIES = ("info", "success", "warning", "error")


def _ui_scalar(value: Any, what: str) -> Any:
    _assert_no_secret(value, "ui")
    if value is None or isinstance(value, (str, int, float, bool)):
        if isinstance(value, float) and (value != value or value in (float("inf"), float("-inf"))):
            raise InvalidArgumentError(f"{what} must be finite")
        return value
    raise InvalidArgumentError(f"{what} must be a string, number, boolean, or null")


def _ui_str(value: Any, what: str) -> str:
    _assert_no_secret(value, "ui")
    if not isinstance(value, str):
        raise InvalidArgumentError(f"{what} must be a string")
    return value


class _UiHandle:
    """``ctx.ui`` — catalogue builders (agent-ui.schema.json, closed 17)
    plus ``ui.render`` render/patch/remove and ``notify.user``."""

    def __init__(self, ctx: "AgentContext") -> None:
        self._ctx = ctx
        self._components: dict[str, dict[str, Any]] = {}

    # -- builder plumbing ---------------------------------------------------
    def _component(self, type_name: str, fields: dict[str, Any], component_id: Any = None) -> dict[str, Any]:
        _assert_no_secret(fields, "ui")
        out: dict[str, Any] = {}
        if component_id is not None:
            if not isinstance(component_id, str) or not component_id:
                raise InvalidArgumentError("ui component id must be a non-empty string")
            out["id"] = component_id
        out["type"] = type_name
        out.update(fields)
        return out

    def markdown(self, text: Any = None, *, id: Any = None, **kwargs: Any) -> dict[str, Any]:
        if text is None:
            text = kwargs.pop("content", kwargs.pop("body", None))
        return self._component("Markdown", {"text": _ui_str(text, "markdown text")}, id)

    def code_block(self, code: Any = None, language: Any = None, *, id: Any = None, **kwargs: Any) -> dict[str, Any]:
        if code is None:
            code = kwargs.pop("source", kwargs.pop("text", None))
        if language is None:
            language = kwargs.pop("language", None)
        fields: dict[str, Any] = {"code": _ui_str(code, "code_block code")}
        if language is not None:
            fields["language"] = _ui_str(language, "code_block language")
        return self._component("CodeBlock", fields, id)

    def code_diff(self, diff: Any = None, language: Any = None, *, id: Any = None, **kwargs: Any) -> dict[str, Any]:
        if diff is None:
            diff = kwargs.pop("text", kwargs.pop("code", None))
        if language is None:
            language = kwargs.pop("language", None)
        fields: dict[str, Any] = {"diff": _ui_str(diff, "code_diff diff")}
        if language is not None:
            fields["language"] = _ui_str(language, "code_diff language")
        return self._component("CodeDiff", fields, id)

    def callout(self, text: Any = None, tone: Any = None, *, id: Any = None, **kwargs: Any) -> dict[str, Any]:
        if text is None:
            text = kwargs.pop("message", kwargs.pop("content", None))
        if tone is None:
            tone = kwargs.pop("tone", None)
        fields: dict[str, Any] = {"text": _ui_str(text, "callout text")}
        if tone is not None:
            if tone not in _CALLTONE:
                raise InvalidArgumentError(f"callout tone must be one of {list(_CALLTONE)}")
            fields["tone"] = tone
        return self._component("Callout", fields, id)

    def citation_list(self, items: Any = None, *, id: Any = None, **kwargs: Any) -> dict[str, Any]:
        if items is None:
            items = kwargs.pop("citations", None)
        if not isinstance(items, (list, tuple)) or not items:
            raise InvalidArgumentError("citation_list requires a non-empty items list")
        parsed: list[dict[str, Any]] = []
        for item in items:
            if isinstance(item, str):
                if not item:
                    raise InvalidArgumentError("citation label must be non-empty")
                parsed.append({"label": item})
            elif isinstance(item, (list, tuple)) and item:
                label = _ui_str(item[0], "citation label")
                if not label:
                    raise InvalidArgumentError("citation label must be non-empty")
                entry: dict[str, Any] = {"label": label}
                if len(item) > 1 and item[1] is not None:
                    url = _ui_str(item[1], "citation url")
                    if "://" not in url:
                        raise InvalidArgumentError("citation url must be a URI")
                    entry["url"] = url
                parsed.append(entry)
            elif isinstance(item, dict):
                citation_label = item.get("label")
                if not isinstance(citation_label, str) or not citation_label:
                    raise InvalidArgumentError("citation label must be a non-empty string")
                entry = {"label": citation_label}
                citation_url = item.get("url")
                if citation_url is not None:
                    citation_url = _ui_str(citation_url, "citation url")
                    if "://" not in citation_url:
                        raise InvalidArgumentError("citation url must be a URI")
                    entry["url"] = citation_url
                parsed.append(entry)
            else:
                raise InvalidArgumentError("citation items must be strings, (label, url) pairs, or dicts")
        return self._component("CitationList", {"items": parsed}, id)

    def metric_card(self, label: Any = None, value: Any = None, unit: Any = None, *, id: Any = None, **kwargs: Any) -> dict[str, Any]:
        if label is None:
            label = kwargs.pop("label", None)
        if value is None:
            value = kwargs.pop("value", None)
        if unit is None:
            unit = kwargs.pop("unit", None)
        label = _ui_str(label, "metric_card label")
        if not label:
            raise InvalidArgumentError("metric_card label must be non-empty")
        _assert_no_secret(value, "ui")
        if value is None or isinstance(value, bool) or not isinstance(value, (str, int, float)):
            raise InvalidArgumentError("metric_card value must be a string or number")
        if isinstance(value, float) and (value != value or value in (float("inf"), float("-inf"))):
            raise InvalidArgumentError("metric_card value must be finite")
        fields: dict[str, Any] = {"label": label, "value": value}
        if unit is not None:
            fields["unit"] = _ui_str(unit, "metric_card unit")
        return self._component("MetricCard", fields, id)

    def data_table(self, columns: Any = None, rows: Any = None, *, id: Any = None, **kwargs: Any) -> dict[str, Any]:
        if columns is None:
            columns = kwargs.pop("columns", None)
        if rows is None:
            rows = kwargs.pop("rows", None)
        if not isinstance(columns, (list, tuple)) or not columns or not all(isinstance(c, str) for c in columns):
            raise InvalidArgumentError("data_table columns must be a non-empty list of strings")
        if not isinstance(rows, (list, tuple)):
            raise InvalidArgumentError("data_table rows must be a list of rows")
        parsed_rows: list[list[Any]] = []
        for row in rows:
            if isinstance(row, dict):
                cells = [row.get(str(col)) for col in columns]
            elif isinstance(row, (list, tuple)):
                cells = list(row)
            else:
                raise InvalidArgumentError("data_table rows must be lists or dicts keyed by column")
            parsed_rows.append([_ui_scalar(cell, "data_table cell") for cell in cells])
        return self._component("DataTable", {"columns": [str(c) for c in columns], "rows": parsed_rows}, id)

    def chart(self, chart_type: Any = "bar", data: Any = None, *, title: Any = None, id: Any = None, **kwargs: Any) -> dict[str, Any]:
        if isinstance(chart_type, dict) and data is None:
            merged = dict(chart_type)
            data = merged.pop("data", None)
            title = title if title is not None else merged.pop("title", None)
            chart_type = merged.pop("chart_type", merged.pop("chartType", merged.pop("type", "bar")))
        if data is None:
            for alias in ("points", "series", "values", "items"):
                if alias in kwargs:
                    data = {alias: kwargs.pop(alias)}
                    break
        if chart_type not in _CHART_TYPES:
            raise InvalidArgumentError(f"chart_type must be one of {list(_CHART_TYPES)}")
        if data is None:
            data = kwargs.pop("data", None)
        if not isinstance(data, dict):
            raise InvalidArgumentError("chart data must be an object")
        fields: dict[str, Any] = {"chart_type": chart_type, "data": _wire_json(data)}
        if title is not None:
            fields["title"] = _ui_str(title, "chart title")
        return self._component("Chart", fields, id)

    def key_value_list(self, items: Any = None, *, id: Any = None, **kwargs: Any) -> dict[str, Any]:
        if items is None:
            items = kwargs.pop("pairs", kwargs.pop("entries", None))
        pairs: list[tuple[Any, Any]] = []
        if isinstance(items, dict):
            pairs = list(items.items())
        elif isinstance(items, (list, tuple)):
            for item in items:
                if isinstance(item, dict):
                    if "key" not in item or "value" not in item:
                        raise InvalidArgumentError("key_value_list items require key and value")
                    pairs.append((item["key"], item["value"]))
                elif isinstance(item, (list, tuple)) and len(item) == 2:
                    pairs.append((item[0], item[1]))
                else:
                    raise InvalidArgumentError("key_value_list items must be dicts or (key, value) pairs")
        else:
            raise InvalidArgumentError("key_value_list requires a mapping or list of pairs")
        if not pairs:
            raise InvalidArgumentError("key_value_list requires at least one item")
        parsed: list[dict[str, Any]] = []
        for key, value in pairs:
            key = _ui_str(key, "key_value_list key")
            if not key:
                raise InvalidArgumentError("key_value_list key must be non-empty")
            if isinstance(value, bool):
                wire_value: Any = str(value).lower()
            elif isinstance(value, (str, int, float)):
                if isinstance(value, float) and (value != value or value in (float("inf"), float("-inf"))):
                    raise InvalidArgumentError("key_value_list value must be finite")
                wire_value = value
            elif value is None:
                wire_value = ""
            else:
                raise InvalidArgumentError("key_value_list value must be a string or number")
            parsed.append({"key": key, "value": wire_value})
        return self._component("KeyValueList", {"items": parsed}, id)

    def status_badge(self, label: Any = None, tone: Any = None, *, id: Any = None, **kwargs: Any) -> dict[str, Any]:
        if label is None:
            label = kwargs.pop("label", kwargs.pop("text", None))
        if tone is None:
            tone = kwargs.pop("tone", None)
        label = _ui_str(label, "status_badge label")
        if not label:
            raise InvalidArgumentError("status_badge label must be non-empty")
        fields: dict[str, Any] = {"label": label}
        if tone is not None:
            if tone not in _BADGE_TONES:
                raise InvalidArgumentError(f"status_badge tone must be one of {list(_BADGE_TONES)}")
            fields["tone"] = tone
        return self._component("StatusBadge", fields, id)

    def step_timeline(self, steps: Any = None, *, id: Any = None, **kwargs: Any) -> dict[str, Any]:
        if steps is None:
            steps = kwargs.pop("steps", None)
        if not isinstance(steps, (list, tuple)) or not steps:
            raise InvalidArgumentError("step_timeline requires a non-empty steps list")
        parsed: list[dict[str, Any]] = []
        for step in steps:
            if isinstance(step, str):
                if not step:
                    raise InvalidArgumentError("step_timeline label must be non-empty")
                parsed.append({"label": step, "status": "pending"})
            elif isinstance(step, (list, tuple)) and step:
                label = _ui_str(step[0], "step_timeline label")
                status = str(step[1]) if len(step) > 1 else "pending"
                if status not in _STEP_STATUSES:
                    raise InvalidArgumentError(f"step_timeline status must be one of {list(_STEP_STATUSES)}")
                entry: dict[str, Any] = {"label": label, "status": status}
                if len(step) > 2 and step[2] is not None:
                    entry["detail"] = _ui_str(step[2], "step_timeline detail")
                parsed.append(entry)
            elif isinstance(step, dict):
                timeline_label = step.get("label")
                if not isinstance(timeline_label, str) or not timeline_label:
                    raise InvalidArgumentError("step_timeline label must be a non-empty string")
                status = str(step.get("status") or "pending")
                if status not in _STEP_STATUSES:
                    raise InvalidArgumentError(f"step_timeline status must be one of {list(_STEP_STATUSES)}")
                entry = {"label": timeline_label, "status": status}
                if step.get("detail") is not None:
                    entry["detail"] = _ui_str(step["detail"], "step_timeline detail")
                parsed.append(entry)
            else:
                raise InvalidArgumentError("step_timeline steps must be strings, pairs, or dicts")
        return self._component("StepTimeline", {"steps": parsed}, id)

    def progress_bar(self, value: Any = None, label: Any = None, *, id: Any = None, **kwargs: Any) -> dict[str, Any]:
        if value is None:
            value = kwargs.pop("value", kwargs.pop("percent", None))
            if value is None and "fraction" in kwargs:
                frac = kwargs.pop("fraction")
                if not isinstance(frac, (int, float)) or isinstance(frac, bool) or not (0 <= frac <= 1):
                    raise InvalidArgumentError("progress_bar fraction must be in [0, 1]")
                value = frac * 100
        if label is None:
            label = kwargs.pop("label", None)
        if not isinstance(value, (int, float)) or isinstance(value, bool) or not (0 <= value <= 100):
            raise InvalidArgumentError("progress_bar value must be a number in [0, 100]")
        fields: dict[str, Any] = {"value": value}
        if label is not None:
            fields["label"] = _ui_str(label, "progress_bar label")
        return self._component("ProgressBar", fields, id)

    def artifact_preview(
        self, ref: Any = None, media_type: Any = None, name: Any = None, *, id: Any = None, **kwargs: Any,
    ) -> dict[str, Any]:
        if ref is None:
            ref = kwargs.pop("artifact_id", kwargs.pop("artifact_ref", None))
        _assert_no_secret(ref, "ui")
        aid = _artifact_id_of(ref)
        fields: dict[str, Any] = {"artifact_id": aid}
        resolved_media = media_type or kwargs.pop("media_type", None)
        if resolved_media is None and isinstance(ref, ArtifactRef):
            resolved_media = ref.media_type
        if resolved_media is None and isinstance(ref, dict):
            candidate = ref.get("media_type") or ref.get("content_type")
            resolved_media = candidate if isinstance(candidate, str) else None
        if resolved_media is not None:
            fields["media_type"] = _ui_str(resolved_media, "artifact_preview media_type")
        resolved_name = name or kwargs.pop("filename", None)
        if resolved_name is None and isinstance(ref, ArtifactRef):
            resolved_name = ref.filename
        if resolved_name is not None:
            fields["name"] = _ui_str(resolved_name, "artifact_preview name")
        return self._component("ArtifactPreview", fields, id)

    def cost_summary(
        self, amount_minor: Any = None, currency: Any = "USD", label: Any = None, *, id: Any = None, **kwargs: Any,
    ) -> dict[str, Any]:
        if amount_minor is None:
            amount_minor = kwargs.pop("amount_minor", kwargs.pop("amountMinor", None))
        if not isinstance(amount_minor, int) or isinstance(amount_minor, bool) or amount_minor < 0:
            raise InvalidArgumentError("cost_summary amount_minor must be a non-negative integer (minor units)")
        currency_value = str(currency)
        if not re.fullmatch(r"[A-Z]{3}", currency_value):
            raise InvalidArgumentError("cost_summary currency must be a 3-letter uppercase code")
        fields: dict[str, Any] = {"amount_minor": amount_minor, "currency": currency_value}
        if label is not None:
            fields["label"] = _ui_str(label, "cost_summary label")
        return self._component("CostSummary", fields, id)

    def action_row(self, actions: Any = None, *, id: Any = None, **kwargs: Any) -> dict[str, Any]:
        if actions is None:
            actions = kwargs.pop("actions", None)
        if not isinstance(actions, (list, tuple)) or not actions:
            raise InvalidArgumentError("action_row requires a non-empty actions list")
        parsed: list[dict[str, Any]] = []
        for action in actions:
            if isinstance(action, str):
                if not action:
                    raise InvalidArgumentError("action_row action id must be non-empty")
                parsed.append({"id": action, "label": action})
            elif isinstance(action, (list, tuple)) and len(action) >= 2:
                action_id = _ui_str(action[0], "action_row id")
                action_label = _ui_str(action[1], "action_row label")
                if not action_id or not action_label:
                    raise InvalidArgumentError("action_row id and label must be non-empty")
                entry: dict[str, Any] = {"id": action_id, "label": action_label}
                if len(action) > 2 and action[2] is not None:
                    if action[2] not in _ACTION_STYLES:
                        raise InvalidArgumentError(f"action_row style must be one of {list(_ACTION_STYLES)}")
                    entry["style"] = action[2]
                parsed.append(entry)
            elif isinstance(action, dict):
                row_id = action.get("id")
                row_label = action.get("label")
                if not isinstance(row_id, str) or not row_id or not isinstance(row_label, str) or not row_label:
                    raise InvalidArgumentError("action_row actions require non-empty id and label")
                entry = {"id": row_id, "label": row_label}
                style = action.get("style")
                if style is not None:
                    if style not in _ACTION_STYLES:
                        raise InvalidArgumentError(f"action_row style must be one of {list(_ACTION_STYLES)}")
                    entry["style"] = style
                parsed.append(entry)
            else:
                raise InvalidArgumentError("action_row actions must be strings, tuples, or dicts")
        return self._component("ActionRow", {"actions": parsed}, id)

    def approval_card(
        self, approval_id: Any = None, prompt: Any = None, scopes: Any = None, *, id: Any = None, **kwargs: Any,
    ) -> dict[str, Any]:
        if approval_id is None:
            approval_id = kwargs.pop("approval_id", None)
        if prompt is None:
            prompt = kwargs.pop("prompt", kwargs.pop("text", None))
        if scopes is None:
            scopes = kwargs.pop("scopes", None)
        approval_id = _ui_str(approval_id, "approval_card approval_id")
        prompt = _ui_str(prompt, "approval_card prompt")
        if not approval_id or not prompt:
            raise InvalidArgumentError("approval_card requires non-empty approval_id and prompt")
        fields: dict[str, Any] = {"approval_id": approval_id, "prompt": prompt}
        if scopes is not None:
            if not isinstance(scopes, (list, tuple)) or not all(isinstance(s, str) and s for s in scopes):
                raise InvalidArgumentError("approval_card scopes must be a list of non-empty strings")
            fields["scopes"] = [str(s) for s in scopes]
        return self._component("ApprovalCard", fields, id)

    def inline_form(self, form_id: Any = None, fields: Any = None, *, id: Any = None, **kwargs: Any) -> dict[str, Any]:
        if form_id is None:
            form_id = kwargs.pop("form_id", None)
        if fields is None:
            fields = kwargs.pop("fields", None)
        form_id = _ui_str(form_id, "inline_form form_id")
        if not form_id:
            raise InvalidArgumentError("inline_form form_id must be non-empty")
        if not isinstance(fields, (list, tuple)) or not fields:
            raise InvalidArgumentError("inline_form requires a non-empty fields list")
        parsed: list[dict[str, Any]] = []
        for field in fields:
            if isinstance(field, (list, tuple)) and len(field) >= 3:
                entry = {
                    "name": _ui_str(field[0], "inline_form field name"),
                    "label": _ui_str(field[1], "inline_form field label"),
                    "type": field[2],
                }
                if not entry["name"] or not entry["label"]:
                    raise InvalidArgumentError("inline_form field name and label must be non-empty")
            elif isinstance(field, dict):
                fname = field.get("name")
                flabel = field.get("label")
                if not isinstance(fname, str) or not fname or not isinstance(flabel, str) or not flabel:
                    raise InvalidArgumentError("inline_form field name and label must be non-empty strings")
                entry = {"name": fname, "label": flabel, "type": field.get("type")}
                if field.get("required") is not None:
                    if not isinstance(field["required"], bool):
                        raise InvalidArgumentError("inline_form field required must be a boolean")
                    entry["required"] = field["required"]
            else:
                raise InvalidArgumentError("inline_form fields must be dicts or (name, label, type) tuples")
            if entry.get("type") not in _FORM_FIELD_TYPES:
                raise InvalidArgumentError(f"inline_form field type must be one of {list(_FORM_FIELD_TYPES)}")
            parsed.append(entry)
        return self._component("InlineForm", {"form_id": form_id, "fields": parsed}, id)

    # -- render / patch / remove over ui.render ----------------------------
    @staticmethod
    def _normalize_components(value: Any) -> list[dict[str, Any]]:
        components: list[Any]
        if isinstance(value, dict) and isinstance(value.get("components"), list) and "type" not in value:
            components = list(value["components"])
        elif isinstance(value, dict):
            components = [value]
        elif isinstance(value, (list, tuple)):
            components = list(value)
        else:
            raise InvalidArgumentError("ui.render requires a component dict or list of components")
        if not components:
            raise InvalidArgumentError("ui.render requires at least one component")
        out: list[dict[str, Any]] = []
        for component in components:
            if not isinstance(component, dict) or not isinstance(component.get("type"), str) or not component.get("type"):
                raise InvalidArgumentError("ui components must be dicts with a non-empty type")
            out.append(copy.deepcopy(component))
        return out

    @classmethod
    def _normalize_payload(cls, value: Any) -> dict[str, Any]:
        if isinstance(value, dict) and isinstance(value.get("components"), list) and "type" not in value:
            return {"ui_schema_version": 1, "components": cls._normalize_components(value)}
        return {"ui_schema_version": 1, "components": cls._normalize_components(value)}

    def _register(self, components: list[dict[str, Any]], *, replace: bool) -> None:
        if replace:
            self._components = {}
        for component in components:
            cid = component.get("id")
            if isinstance(cid, str) and cid:
                self._components[cid] = copy.deepcopy(component)

    async def _render_wire(self, params: dict[str, Any]) -> dict[str, Any]:
        _assert_no_secret(params, "ui")
        step_path = self._ctx.current_step_path()
        if step_path and "step_path" not in params:
            params["step_path"] = step_path
        result = await self._ctx._wire_request(
            "ui.render", params,
            idempotency_key=fingerprint_command("ui.render", step_path, params),
            step_path=step_path,
        )
        data = _unwrap_result(result)
        return dict(data) if isinstance(data, dict) else ({} if data is None else {"result": data})

    async def render(
        self, components: Any = None, *, ui: Any = None, mode: str = "replace",
        render_id: Any = None, **kwargs: Any,
    ) -> dict[str, Any]:
        if ui is not None:
            payload = self._normalize_payload(ui)
            normalized = payload["components"]
        else:
            if components is None:
                components = kwargs.pop("component", kwargs.pop("components", None))
            payload = self._normalize_payload(components)
            normalized = payload["components"]
        _assert_no_secret(normalized, "ui")
        if mode not in ("replace", "append"):
            raise InvalidArgumentError("ui.render mode must be 'replace' or 'append'")
        params: dict[str, Any] = {}
        if render_id is not None:
            if not isinstance(render_id, str) or not render_id:
                raise InvalidArgumentError("ui.render render_id must be a non-empty string")
            params["render_id"] = render_id
        if mode == "append":
            params["ops"] = [{"op": "append", "component": component} for component in normalized]
        else:
            params["ui"] = payload
        result = await self._render_wire(params)
        if "render_id" not in result and isinstance(render_id, str):
            result = {**result, "render_id": render_id}
        self._register(normalized, replace=(mode == "replace"))
        return result

    async def patch(self, component_id: Any = None, patch: Any = None, *args: Any, **kwargs: Any) -> dict[str, Any]:
        if isinstance(component_id, dict) and patch is None:
            source = dict(component_id)
            patch = {k: v for k, v in source.items() if k != "id"}
            component_id = source.get("id")
        if args and patch is None:
            patch = args[0]
        if component_id is None:
            component_id = kwargs.pop("id", kwargs.pop("component_id", None))
        if patch is None:
            patch = kwargs.pop("patch", None)
        if patch is None and kwargs:
            patch = dict(kwargs)
        if not isinstance(component_id, str) or not component_id:
            raise InvalidArgumentError("ui.patch requires a non-empty component id")
        if not isinstance(patch, dict):
            raise InvalidArgumentError("ui.patch requires a patch object")
        _assert_no_secret(patch, "ui")
        wire_patch = _wire_json(patch)
        params: dict[str, Any] = {"ops": [{"op": "update", "id": component_id, "patch": wire_patch}]}
        result = await self._render_wire(params)
        tracked = self._components.get(component_id)
        if tracked is not None:
            tracked.update(copy.deepcopy(wire_patch))
        return result

    async def remove(self, target: Any = None, **kwargs: Any) -> dict[str, Any]:
        if target is None:
            target = kwargs.pop("id", kwargs.pop("component_id", kwargs.pop("component", None)))
        _assert_no_secret(target, "ui")
        if isinstance(target, dict):
            component_id = target.get("id")
        else:
            component_id = target
        if not isinstance(component_id, str) or not component_id:
            raise InvalidArgumentError("ui.remove requires a non-empty component id")
        if component_id in self._components:
            del self._components[component_id]
            remaining = list(self._components.values())
            if remaining:
                params: dict[str, Any] = {"ui": {"ui_schema_version": 1, "components": copy.deepcopy(remaining)}}
                return await self._render_wire(params)
        params = {"ops": [{"op": "update", "id": component_id, "patch": {"removed": True}}]}
        return await self._render_wire(params)

    async def notify_user(
        self, message: Any = None, *, severity: Any = "info",
        render_id: Any = None, **kwargs: Any,
    ) -> NotifyResult:
        if isinstance(message, dict):
            message = message.get("body") or message.get("message") or message.get("title")
        if message is None:
            message = kwargs.pop("message", kwargs.pop("text", kwargs.pop("body", kwargs.pop("title", None))))
        if severity is None:
            severity = kwargs.pop("severity", "info")
        _assert_no_secret(message, "notify_user")
        if not isinstance(message, str) or not message:
            raise InvalidArgumentError("notify_user requires a non-empty message string")
        if severity not in _NOTIFY_SEVERITIES:
            raise InvalidArgumentError(f"notify_user severity must be one of {list(_NOTIFY_SEVERITIES)}")
        params: dict[str, Any] = {"message": message, "severity": severity}
        if render_id is not None:
            params["render_id"] = str(render_id)
        step_path = self._ctx.current_step_path()
        result = await self._ctx._wire_request(
            "notify.user", params,
            idempotency_key=fingerprint_command("notify.user", step_path, params),
            step_path=step_path,
        )
        data = _unwrap_result(result)
        notification_id = ""
        raw: dict[str, Any] = {}
        if isinstance(data, dict):
            raw = data
            notification_id = str(data.get("notification_id") or data.get("id") or "")
        return NotifyResult(notification_id=notification_id, message=message, severity=str(severity), raw=raw)

    notifyUser = notify_user

    def publish(self, *args: Any, **kwargs: Any) -> None:
        """Legacy fire-and-forget channel publish (05 2.10), mapped to
        ``ui.render`` for component payloads. Synchronous/observational."""
        channel: Any = None
        payload: Any = None
        if len(args) == 1:
            payload = args[0]
        elif len(args) >= 2:
            channel, payload = args[0], args[1]
        if payload is None:
            payload = kwargs.pop("payload", kwargs.pop("component", kwargs.pop("components", None)))
        if channel is None:
            channel = kwargs.pop("channel", None)
        _assert_no_secret(payload, "ui")
        if isinstance(payload, (dict, list, tuple)):
            is_component = (
                isinstance(payload, dict) and ("type" in payload or "components" in payload)
            ) or isinstance(payload, (list, tuple))
            if is_component:
                normalized = self._normalize_payload(payload)
                self._register(normalized["components"], replace=True)
                self._ctx._schedule_notify("ui.render", {"ui": normalized})
                return
        wire_payload = _wire_json(payload) if payload is not None else {}
        params: dict[str, Any] = {"payload": wire_payload}
        if isinstance(channel, str) and channel:
            params["channel"] = channel
        self._ctx._schedule_notify("ui.publish", params)

    def progress(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
        """Legacy progress narration -> tracked ProgressBar render."""
        value: Any = kwargs.pop("value", kwargs.pop("percent", None))
        label: Any = kwargs.pop("label", kwargs.pop("title", None))
        fraction: Any = kwargs.pop("fraction", None)
        if args and value is None and isinstance(args[0], (int, float)) and not isinstance(args[0], bool):
            value = args[0]
        if len(args) >= 2 and isinstance(args[1], str) and label is None:
            label = args[1]
        if value is None and fraction is not None:
            if not isinstance(fraction, (int, float)) or isinstance(fraction, bool) or not (0 <= fraction <= 1):
                raise InvalidArgumentError("ui.progress fraction must be in [0, 1]")
            value = fraction * 100
        if value is None:
            value = 0
        component_id = kwargs.pop("id", None) or kwargs.pop("step_path", None) or "progress"
        component = self.progress_bar(value, label=label, id=str(component_id))
        _assert_no_secret(component, "ui")
        self._components[str(component_id)] = copy.deepcopy(component)
        self._ctx._schedule_notify(
            "ui.render",
            {"ui": {"ui_schema_version": 1, "components": [component]}},
        )
        return component


class _ContextHandle:
    """``ctx.context`` — minimal budgeter (05 6.3): pinned/evictable
    segments, labelled token counts (wire ``model.count_tokens`` when
    available, else ``len//4`` estimates marked ``estimate`` — never
    silent), and recorded ``compact`` (a ``ctx.step``) that offloads
    evicted raw turns to an artifact before summarizing via
    ``model.generate``."""

    _ROLES = ("system", "user", "assistant", "tool")
    _POLICIES = {
        "sliding_window": "sliding_window",
        "sliding-window": "sliding_window",
        "slidingwindow": "sliding_window",
        "summarize_older_turns": "summarize_older_turns",
        "summarize": "summarize_older_turns",
        "summarize_older": "summarize_older_turns",
        "summarize-older-turns": "summarize_older_turns",
        "hierarchical_digest": "hierarchical_digest",
        "hierarchical-digest": "hierarchical_digest",
        "digest": "hierarchical_digest",
    }

    def __init__(self, ctx: "AgentContext") -> None:
        self._ctx = ctx
        self._entries: list[ContextEntry] = []
        self._next_seq = 0
        self.budget_tokens: Optional[int] = None
        self._tier: Optional[str] = None

    @property
    def tier(self) -> str:
        if self._tier:
            return self._tier
        declared = self._ctx._declared_tiers
        return str(declared[0]) if declared else "balanced"

    @property
    def entries(self) -> list[ContextEntry]:
        return list(self._entries)

    def set_budget(self, budget_tokens: Any = None, *, tier: Any = None, **kwargs: Any) -> Optional[int]:
        if budget_tokens is None:
            budget_tokens = kwargs.pop("budget_tokens", kwargs.pop("max_tokens", kwargs.pop("budget", None)))
        if tier is None:
            tier = kwargs.pop("tier", None)
        if budget_tokens is not None:
            if not isinstance(budget_tokens, int) or isinstance(budget_tokens, bool) or budget_tokens <= 0:
                raise InvalidArgumentError("context budget_tokens must be a positive integer")
            self.budget_tokens = int(budget_tokens)
        if tier is not None:
            if not isinstance(tier, str) or not tier:
                raise InvalidArgumentError("context tier must be a non-empty string")
            self._tier = tier
        return self.budget_tokens

    configure_budget = set_budget
    set_token_budget = set_budget

    def _add_entry(
        self, content: Any, *, role: str = "user", pinned: bool = False,
        label: Optional[str] = None, tokens: Optional[int] = None,
        token_source: Optional[str] = None,
    ) -> ContextEntry:
        _assert_no_secret(content, "context")
        if not isinstance(content, str):
            raise InvalidArgumentError("context entry content must be a string")
        if role not in self._ROLES:
            raise InvalidArgumentError(f"context entry role must be one of {list(self._ROLES)}")
        entry = ContextEntry(
            id=f"segment-{self._next_seq}", role=role, content=content,
            pinned=bool(pinned), label=label, tokens=tokens, token_source=token_source,
        )
        self._next_seq += 1
        self._entries.append(entry)
        return entry

    def _parse_add(
        self, entry: Any, content: Any, role: Any, pinned: Any, label: Any, kwargs: dict[str, Any],
    ) -> tuple[Any, str, bool, Optional[str], Optional[int], Optional[str]]:
        resolved_role = role or kwargs.pop("role", None) or "user"
        resolved_pinned = pinned
        resolved_label = label if label is not None else kwargs.pop("label", kwargs.pop("name", None))
        resolved_tokens = kwargs.pop("tokens", None)
        resolved_source = kwargs.pop("token_source", None)
        if content is not None:
            resolved_content: Any = content
        elif isinstance(entry, ContextEntry):
            resolved_content = entry.content
            resolved_role = role or entry.role
            if resolved_pinned is None:
                resolved_pinned = entry.pinned
            if resolved_label is None:
                resolved_label = entry.label
        elif isinstance(entry, dict):
            resolved_content = entry.get("content", entry.get("text"))
            resolved_role = role or str(entry.get("role") or resolved_role)
            if resolved_pinned is None and isinstance(entry.get("pinned"), bool):
                resolved_pinned = entry["pinned"]
            if resolved_label is None and isinstance(entry.get("label"), str):
                resolved_label = entry["label"]
        elif entry is not None:
            resolved_content = entry
        else:
            resolved_content = kwargs.pop("content", kwargs.pop("text", None))
        if kwargs.pop("evictable", None) is True:
            resolved_pinned = False
        if resolved_pinned is None:
            resolved_pinned = False
        return resolved_content, str(resolved_role), bool(resolved_pinned), (
            str(resolved_label) if isinstance(resolved_label, str) else None
        ), (int(resolved_tokens) if isinstance(resolved_tokens, int) and not isinstance(resolved_tokens, bool) else None), (
            str(resolved_source) if isinstance(resolved_source, str) else None
        )

    async def add(
        self, entry: Any = None, content: Any = None, *, role: Any = None,
        pinned: Any = None, label: Any = None, **kwargs: Any,
    ) -> ContextEntry:
        resolved = self._parse_add(entry, content, role, pinned, label, dict(kwargs))
        return self._add_entry(resolved[0], role=resolved[1], pinned=resolved[2], label=resolved[3], tokens=resolved[4], token_source=resolved[5])

    def add_sync(self, *args: Any, **kwargs: Any) -> ContextEntry:
        entry = args[0] if len(args) >= 1 else kwargs.pop("entry", None)
        content = args[1] if len(args) >= 2 else kwargs.pop("content", None)
        resolved = self._parse_add(entry, content, kwargs.pop("role", None), kwargs.pop("pinned", None), kwargs.pop("label", None), dict(kwargs))
        return self._add_entry(resolved[0], role=resolved[1], pinned=resolved[2], label=resolved[3], tokens=resolved[4], token_source=resolved[5])

    async def add_segment(self, *args: Any, **kwargs: Any) -> ContextEntry:
        return await self.add(*args, **kwargs)

    async def pin(self, entry: Any = None, content: Any = None, **kwargs: Any) -> ContextEntry:
        kwargs["pinned"] = True
        return await self.add(entry, content, **kwargs)

    async def evictable(self, entry: Any = None, content: Any = None, **kwargs: Any) -> ContextEntry:
        kwargs["pinned"] = False
        return await self.add(entry, content, **kwargs)

    def messages(self) -> list[ContextEntry]:
        """Current window: pinned first (stable), then evictable."""
        pinned = [e for e in self._entries if e.pinned]
        evictable = [e for e in self._entries if not e.pinned]
        return [copy.deepcopy(e) for e in pinned + evictable]

    def segments(self) -> list[ContextEntry]:
        return [copy.deepcopy(e) for e in self._entries]

    def clear(self, *, pinned: bool = False) -> None:
        if pinned:
            self._entries = [e for e in self._entries if not e.pinned]
        else:
            self._entries = []

    @staticmethod
    def _estimate_tokens(text: str) -> int:
        if not text:
            return 0
        return max(1, len(text) // 4)

    async def _count_text(self, text: str, tier: Optional[str] = None) -> tuple[int, str]:
        if self._ctx._client is not None:
            try:
                count = await self._ctx.model.count_tokens(tier=tier or self.tier, text=text)
                return int(count), "wire"
            except UnsupportedError:
                pass
            except AgentStoreError as exc:
                if exc.code != "unsupported":
                    raise
        return self._estimate_tokens(text), "estimate"

    async def count_tokens(self, target: Any = None, *, tier: Any = None, **kwargs: Any) -> TokenCount:
        _assert_no_secret(target, "model")
        if target is None:
            text = "\n".join(e.content for e in self.messages())
        elif isinstance(target, ContextEntry):
            text = target.content
        elif isinstance(target, str):
            text = target
        elif isinstance(target, dict):
            raw = target.get("content") or target.get("text") or ""
            text = raw if isinstance(raw, str) else str(raw)
        elif isinstance(target, (list, tuple)):
            parts: list[str] = []
            for item in target:
                if isinstance(item, ContextEntry):
                    parts.append(item.content)
                elif isinstance(item, dict):
                    parts.append(str(item.get("content") or ""))
                else:
                    parts.append(str(item))
            text = "\n".join(parts)
        else:
            text = str(target)
        resolved_tier = str(tier) if isinstance(tier, str) else None
        tokens, source = await self._count_text(text, resolved_tier)
        return TokenCount(tokens=tokens, source=source, estimate=(source == "estimate"))

    async def _ensure_counts(self) -> tuple[int, str, bool]:
        sources: set[str] = set()
        total = 0
        for entry in self._entries:
            if entry.tokens is None:
                tokens, source = await self._count_text(entry.content)
                entry.tokens = tokens
                entry.token_source = source
            total += int(entry.tokens or 0)
            sources.add(entry.token_source or "estimate")
        if sources == {"estimate"}:
            source_name = "estimate"
        elif sources == {"wire"}:
            source_name = "wire"
        elif not sources:
            source_name = "estimate"
        else:
            source_name = "mixed"
        return total, source_name, ("estimate" in sources)

    async def usage(self) -> dict[str, Any]:
        total, source, estimate = await self._ensure_counts()
        pinned_tokens = sum(int(e.tokens or 0) for e in self._entries if e.pinned)
        evictable_tokens = sum(int(e.tokens or 0) for e in self._entries if not e.pinned)
        return {
            "tokens": total,
            "total_tokens": total,
            "pinned_tokens": pinned_tokens,
            "evictable_tokens": evictable_tokens,
            "budget_tokens": self.budget_tokens,
            "remaining_tokens": (self.budget_tokens - total) if self.budget_tokens is not None else None,
            "estimate": estimate,
            "source": source,
            "token_source": source,
        }

    def usage_sync(self) -> dict[str, Any]:
        """Local-only usage: cached counts or labelled len//4 estimates."""
        total = 0
        pinned_tokens = 0
        evictable_tokens = 0
        estimate = False
        sources: set[str] = set()
        for entry in self._entries:
            if entry.tokens is None:
                tokens = self._estimate_tokens(entry.content)
                entry_source = "estimate"
                estimate = True
            else:
                tokens = int(entry.tokens)
                entry_source = entry.token_source or "estimate"
                if entry_source == "estimate":
                    estimate = True
            sources.add(entry_source)
            total += tokens
            if entry.pinned:
                pinned_tokens += tokens
            else:
                evictable_tokens += tokens
        source = "estimate" if sources == {"estimate"} else ("wire" if sources == {"wire"} else ("mixed" if sources else "estimate"))
        return {
            "tokens": total,
            "total_tokens": total,
            "pinned_tokens": pinned_tokens,
            "evictable_tokens": evictable_tokens,
            "budget_tokens": self.budget_tokens,
            "remaining_tokens": (self.budget_tokens - total) if self.budget_tokens is not None else None,
            "estimate": estimate,
            "source": source,
            "token_source": source,
        }

    async def compact(
        self, policy: Any = "summarize_older_turns", *,
        preserve_pinned: bool = True, offload_to_artifact: bool = True,
        tier: Any = None, keep_recent: Any = None, **kwargs: Any,
    ) -> CompactResult:
        if isinstance(policy, dict):
            opts = dict(policy)
            policy = opts.pop("policy", "summarize_older_turns")
            preserve_pinned = bool(opts.pop("preserve_pinned", opts.pop("preservePinned", preserve_pinned)))
            offload_to_artifact = bool(opts.pop("offload_to_artifact", opts.pop("offloadToArtifact", offload_to_artifact)))
            tier = tier if tier is not None else opts.pop("tier", None)
            keep_recent = keep_recent if keep_recent is not None else opts.pop("keep_recent", None)
            kwargs.update(opts)
        canonical_policy = self._POLICIES.get(str(policy)) if isinstance(policy, str) else None
        if canonical_policy is None:
            raise InvalidArgumentError(
                "context.compact policy must be sliding_window, summarize_older_turns, or hierarchical_digest"
            )
        if keep_recent is not None and (not isinstance(keep_recent, int) or isinstance(keep_recent, bool) or keep_recent < 0):
            raise InvalidArgumentError("context.compact keep_recent must be a non-negative integer")
        resolved_tier = str(tier) if isinstance(tier, str) and tier else self.tier
        applied: list[dict[str, Any]] = []

        async def _work() -> dict[str, Any]:
            record = await self._compact_work(
                canonical_policy,
                preserve_pinned=preserve_pinned,
                offload_to_artifact=offload_to_artifact,
                tier=resolved_tier,
                keep_recent=keep_recent,
            )
            applied.append(record)
            return record

        result = await self._ctx.step("context.compact", _work)
        record = self._compact_record_to_dict(result)
        if not applied:
            self._apply_compact_record(record)
        artifact_ref = record.get("artifact_ref") if isinstance(record.get("artifact_ref"), dict) else None
        evicted_raw = record.get("evicted_segment_ids") or record.get("evicted") or []
        return CompactResult(
            before_tokens=int(record.get("before_tokens") or record.get("beforeTokens") or 0),
            after_tokens=int(record.get("after_tokens") or record.get("afterTokens") or 0),
            artifact_ref=copy.deepcopy(artifact_ref) if artifact_ref is not None else None,
            evicted_segment_ids=[str(x) for x in evicted_raw] if isinstance(evicted_raw, list) else [],
            summary=str(record["summary"]) if isinstance(record.get("summary"), str) else None,
            policy=str(record.get("policy") or canonical_policy),
            estimate=bool(record.get("estimate", False)),
            source=str(record.get("source") or record.get("token_source") or "wire"),
            raw=copy.deepcopy(record),
        )

    @staticmethod
    def _compact_record_to_dict(result: Any) -> dict[str, Any]:
        if isinstance(result, CompactResult):
            return {
                "before_tokens": result.before_tokens,
                "after_tokens": result.after_tokens,
                "artifact_ref": copy.deepcopy(result.artifact_ref),
                "evicted_segment_ids": list(result.evicted_segment_ids),
                "summary": result.summary,
                "policy": result.policy,
                "estimate": result.estimate,
                "source": result.source,
            }
        data = _unwrap_result(result)
        return dict(data) if isinstance(data, dict) else {"summary": None}

    def _apply_compact_record(self, record: dict[str, Any]) -> None:
        evicted_raw = record.get("evicted_segment_ids") or record.get("evicted") or []
        evicted_ids = {str(x) for x in evicted_raw} if isinstance(evicted_raw, list) else set()
        if evicted_ids:
            self._entries = [e for e in self._entries if e.id not in evicted_ids]
        summary = record.get("summary")
        if isinstance(summary, str) and summary and evicted_ids:
            already = any(e.label == "compact-summary" and e.content == summary for e in self._entries)
            if not already:
                entry = self._add_entry(summary, role="system", pinned=False, label="compact-summary")
                entry.tokens = self._estimate_tokens(summary)
                entry.token_source = "estimate"

    async def _compact_work(
        self, policy: str, *, preserve_pinned: bool, offload_to_artifact: bool,
        tier: str, keep_recent: Optional[int],
    ) -> dict[str, Any]:
        before, source_name, estimate = await self._ensure_counts()
        candidates = [e for e in self._entries if (not preserve_pinned) or (not e.pinned)]
        evicted: list[ContextEntry] = []
        if keep_recent is not None:
            evicted = candidates[:max(0, len(candidates) - int(keep_recent))]
        elif self.budget_tokens is not None:
            remaining = before
            index = 0
            while remaining > int(self.budget_tokens) and index < len(candidates):
                if len(candidates) - index <= 1:
                    break  # keep the newest evictable segment verbatim
                entry = candidates[index]
                evicted.append(entry)
                remaining -= int(entry.tokens or 0)
                index += 1
        elif candidates:
            evicted = candidates[:-1] if len(candidates) > 1 else list(candidates)
        if not evicted:
            return {
                "before_tokens": before, "after_tokens": before,
                "artifact_ref": None, "evicted_segment_ids": [],
                "summary": None, "policy": policy,
                "estimate": estimate, "source": source_name,
            }
        raw_text = "\n\n".join(f"{e.role}: {e.content}" for e in evicted)
        artifact_ref: Optional[dict[str, Any]] = None
        if offload_to_artifact:
            ref = await self._ctx.artifacts.put(
                raw_text,
                content_type="text/plain; charset=utf-8",
                filename="context-evicted.txt",
            )
            artifact_ref = ref.to_wire()
        summary: Optional[str] = None
        if policy in ("summarize_older_turns", "hierarchical_digest"):
            prompt = (
                "Summarize the following conversation turns concisely, "
                "preserving facts needed later:\n\n" + raw_text
            )
            try:
                generated = await self._ctx.model.generate(tier=tier, prompt=prompt)
                summary = (generated.text or "").strip()
            except UnsupportedError:
                summary = "[extractive summary; model unavailable] " + raw_text[:500]
            if not summary:
                summary = "[no summary produced]"
            if policy == "hierarchical_digest":
                summary = "[digest] " + summary
        evicted_ids = [e.id for e in evicted]
        evicted_id_set = set(evicted_ids)
        self._entries = [e for e in self._entries if e.id not in evicted_id_set]
        summary_text: Optional[str] = None
        summary_estimate = estimate
        if summary is not None:
            summary_text = summary
            if artifact_ref is not None:
                summary_text = summary + f"\n[raw turns offloaded to artifact {artifact_ref.get('$artifact')}]"
            entry = self._add_entry(summary_text, role="system", pinned=False, label="compact-summary")
            tokens, token_source = await self._count_text(summary_text, tier)
            entry.tokens = tokens
            entry.token_source = token_source
            if token_source == "estimate":
                summary_estimate = True
        after = sum(int(e.tokens or 0) for e in self._entries)
        any_estimate = summary_estimate or any(e.token_source == "estimate" for e in self._entries)
        sources = {e.token_source or "estimate" for e in self._entries}
        source_out = "estimate" if sources == {"estimate"} else ("wire" if sources == {"wire"} else ("mixed" if sources else source_name))
        return {
            "before_tokens": before,
            "after_tokens": after,
            "artifact_ref": artifact_ref,
            "evicted_segment_ids": evicted_ids,
            "summary": summary_text,
            "policy": policy,
            "estimate": bool(any_estimate),
            "source": source_out,
        }


class _HistoryHandle(_StubAsync):
    async def usage(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.history.usage")


# ---------------------------------------------------------------------------
# AgentContext
# ---------------------------------------------------------------------------


class AgentContext:
    """The single capability handle for one run execution.

    ``client`` is an ArpClient (or a test double with async
    ``request``/``notify``); None means standalone/test-double mode
    where only tool handlers and deterministic intrinsics work.
    """

    def __init__(
        self,
        client: Any = None,
        *,
        definition: Any = None,
        input_model: Any = None,
        output_model: Any = None,
        input_data: Any = None,
        meta: Optional[dict[str, Any]] = None,
        run_start_params: Optional[dict[str, Any]] = None,
        history_cache: Optional[dict[str, Any]] = None,
        history_times: Optional[dict[str, Optional[datetime]]] = None,
        anchor: Optional[datetime] = None,
        history_events: Optional[list[Any]] = None,
        checkpoint_state: Any = _MISSING_RESULT,
    ) -> None:
        self._client = client
        self._definition = definition
        if input_model is None and definition is not None:
            input_model = getattr(definition, "input_model", None)
        if output_model is None and definition is not None:
            output_model = getattr(definition, "output_model", None)
        self._input_model = input_model
        self._output_model = output_model
        self._run_start_params = dict(run_start_params) if isinstance(run_start_params, dict) else {}
        run_context = meta if isinstance(meta, dict) else {}
        self.meta: RunMeta = RunMeta.from_run_context(run_context)
        # run.start may carry the authoritative run_id/attempt.
        start_run_id = self._run_start_params.get("run_id")
        if isinstance(start_run_id, str) and start_run_id:
            self.meta.run_id = start_run_id
        start_attempt = self._run_start_params.get("attempt")
        if isinstance(start_attempt, int) and not isinstance(start_attempt, bool):
            self.meta.attempt = start_attempt
        if "input" in self._run_start_params and input_data is None:
            input_data = self._run_start_params.get("input")
        self._input_raw: Any = copy.deepcopy(input_data) if input_data is not None else {}
        self._input_value: Any = convert_value(self._input_raw, self._input_model)
        self._anchor: Optional[datetime] = anchor or extract_anchor(
            self._run_start_params, run_context
        )
        self._prng: Optional[DetRandom] = None
        self._step_cache: dict[str, Any] = dict(history_cache or {})
        self._step_cache_times: dict[str, Optional[datetime]] = dict(history_times or {})
        self._step_counters: dict[tuple[str, str], int] = {}
        self._step_stack: list[str] = []
        self._cancel_requested = False
        # -- M3 state -----------------------------------------------------
        self._m3_history: M3HistoryCache = extract_m3_history(history_events)
        self._pending_waits: dict[str, "asyncio.Future[dict[str, Any]]"] = {}
        self._signal_waiters: dict[str, "deque[asyncio.Future[dict[str, Any]]]"] = {}
        self._buffered_by_id: dict[str, list[dict[str, Any]]] = {}
        self._signal_buffer: dict[str, deque[dict[str, Any]]] = {
            name: deque(entries) for name, entries in self._m3_history.signals_by_name.items()
        }
        self._timers_by_id: dict[str, dict[str, Any]] = dict(self._m3_history.timers_by_id)
        self._timers_by_path: dict[str, dict[str, Any]] = dict(self._m3_history.timers_by_path)
        self._timers_list: list[dict[str, Any]] = list(self._m3_history.timers_list)
        self._approvals_by_id: dict[str, dict[str, Any]] = dict(self._m3_history.approvals_by_id)
        self._approvals_list: list[dict[str, Any]] = list(self._m3_history.approvals_list)
        self._children_by_id: dict[str, dict[str, Any]] = dict(self._m3_history.children_by_id)
        self._patch_cache: dict[str, bool] = dict(self._m3_history.patches)
        self._patch_seen: dict[str, bool] = {}
        self._patch_pending: list[tuple[str, bool, str]] = []
        self._flushing_patches = False
        self._checkpoints_list: list[dict[str, Any]] = list(self._m3_history.checkpoints_list)
        self._checkpoints_by_path: dict[str, dict[str, Any]] = dict(self._m3_history.checkpoints_by_path)
        self._continues_list: list[dict[str, Any]] = list(self._m3_history.continues_list)
        self._cancelled_waits: set[str] = set(self._m3_history.cancelled_waits)
        self._shield_depth: int = 0
        self._shield_cancel_pending: int = 0
        self._scope_stack: list[set["asyncio.Task[Any]"]] = []
        self._background_tasks: set["asyncio.Task[Any]"] = set()
        self._timer_consumed: int = 0
        self._approval_consumed: int = 0
        self._checkpoint_consumed: int = 0
        self._resumed_checkpoint: Any = checkpoint_state
        self._checkpoint_resumed_consumed: bool = False
        self._last_checkpoint: Any = None
        # Execution mode: host run_context wins over the definition (04 §2).
        raw_mode: Any = run_context.get("execution_mode") if isinstance(run_context, dict) else None
        def_mode: Any = getattr(definition, "execution_mode", None) if definition is not None else None
        if def_mode is None and definition is not None:
            opts = getattr(definition, "options", None)
            if isinstance(opts, dict):
                def_mode = opts.get("execution_mode") or opts.get("mode")
        chosen_mode = raw_mode if isinstance(raw_mode, str) and raw_mode else (def_mode if isinstance(def_mode, str) and def_mode else "durable")
        self._execution_mode: str = "checkpoint" if chosen_mode == "checkpoint" else "durable"
        declared_tools = getattr(definition, "tools", None) if definition is not None else None
        self._declared_tool_names: Optional[set[str]] = None
        self._declared_tools_by_name: dict[str, Any] = {}
        if declared_tools:
            names: set[str] = set()
            for tool in declared_tools:
                tool_name = tool.get("tool_id") or tool.get("name") if isinstance(tool, dict) else (
                    getattr(tool, "tool_id", None) or getattr(tool, "name", None)
                )
                if isinstance(tool_name, str) and tool_name:
                    names.add(tool_name)
                    self._declared_tools_by_name[tool_name] = tool
            self._declared_tool_names = names
        declared_tiers = getattr(definition, "tiers", None) if definition is not None else None
        self._declared_tiers: tuple[str, ...] = tuple(declared_tiers) if declared_tiers else ()

        self._m4_history: M4HistoryCache = extract_m4_history(history_events)
        self._m4_memory_by_path: dict[str, dict[str, Any]] = dict(self._m4_history.memory_by_path)
        self._m4_memory_by_op: dict[str, list[dict[str, Any]]] = {
            op: list(entries) for op, entries in self._m4_history.memory_by_op.items()
        }
        self._m4_artifacts_by_path: dict[str, dict[str, Any]] = dict(self._m4_history.artifacts_by_path)
        self._m4_artifacts_by_op: dict[str, list[dict[str, Any]]] = {
            op: list(entries) for op, entries in self._m4_history.artifacts_by_op.items()
        }
        self.tools = _ToolsHandle(self)
        self.model = _ModelHandle(self)
        self.approval = _ApprovalHandle(self)
        self.signal = _SignalHandle(self)
        self.saga = _SagaHandle(self)
        self.memory = _MemoryHandle(self)
        self.artifacts = _ArtifactsHandle(self)
        self.secrets = _SecretsHandle(self)
        self.budget = _BudgetHandle(self)
        self.ui = _UiHandle(self)
        self.context = _ContextHandle(self)
        self.history = _HistoryHandle()
        self.status = _StatusHandle(self)
        self.metrics = _MetricsHandle(self)

    # -- declared lookups --------------------------------------------------
    def _declared_tool(self, name: str) -> Any:
        tool = self._declared_tools_by_name.get(name)
        if isinstance(tool, dict):
            return {
                "idempotency": tool.get("idempotency"),
                "output_model": tool.get("output_model") or tool.get("output"),
                "handler": tool.get("handler"),
            }
        if tool is not None:
            return {
                "idempotency": getattr(tool, "idempotency", None),
                "output_model": getattr(tool, "output_model", None) or getattr(tool, "output", None),
                "handler": getattr(tool, "handler", None),
            }
        return None

    # -- input / meta --------------------------------------------------------
    @property
    def input(self) -> Any:
        """Validated run input (model instance when a model is declared)."""
        return self._input_value

    @property
    def input_raw(self) -> Any:
        return copy.deepcopy(self._input_raw)

    @property
    def run_id(self) -> str:
        return self.meta.run_id

    @property
    def cancel_requested(self) -> bool:
        return self._cancel_requested

    def is_cancel_requested(self) -> bool:
        return self._cancel_requested

    def _request_cancel(self) -> None:
        self._cancel_requested = True

    def current_step_path(self) -> str:
        return self._step_stack[-1] if self._step_stack else ""

    # -- determinism intrinsics --------------------------------------------
    def now(self) -> datetime:
        """History-anchored clock (aware UTC datetime; App.C)."""
        if self._anchor is None:
            self._anchor = extract_anchor(self._run_start_params, self.meta.raw) or datetime.now(timezone.utc)
        return self._anchor

    def now_ms(self) -> int:
        return int(self.now().timestamp() * 1000)

    def _advance_anchor(self, when: Optional[datetime]) -> None:
        if when is None:
            return
        if self._anchor is None or when > self._anchor:
            self._anchor = when

    def _get_prng(self) -> DetRandom:
        if self._prng is None:
            run_id = self.meta.run_id or self._run_start_params.get("run_id") or "unknown-run"
            self._prng = create_det_random(str(run_id))
        return self._prng

    def random(self) -> float:
        return self._get_prng().next_float()

    def uuid(self) -> str:
        return self._get_prng().next_uuid()

    # -- observability (never throws into agent code, 05 2.18) -------------
    def _schedule_notify(self, method: str, params: dict[str, Any]) -> None:
        client = self._client
        if client is None:
            return
        notify = getattr(client, "notify", None)
        if not callable(notify):
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            coro = notify(method, params)
            if asyncio.iscoroutine(coro):
                coro.close()
            return
        task = loop.create_task(notify(method, params))

        def _swallow(done: asyncio.Task[Any]) -> None:
            if not done.cancelled():
                done.exception()

        task.add_done_callback(_swallow)

    def log(self, level: str = "info", message: str = "", fields: Optional[dict[str, Any]] = None, **kwargs: Any) -> None:
        _assert_no_secret(message, "log")
        _assert_no_secret(fields, "log")
        _assert_no_secret(kwargs, "log")
        params: dict[str, Any] = {"level": level, "message": str(message)}
        merged = dict(fields or {})
        merged.update(kwargs)
        if merged:
            try:
                params["fields"] = to_json_value(merged)
            except AgentValidationError:
                return
        self._schedule_notify("log", params)

    async def notify(self, *args: Any, **kwargs: Any) -> NotifyResult:
        """User notification (notify.user wire); see ``ctx.ui.notify_user``."""
        return await self.ui.notify_user(*args, **kwargs)

    async def notify_user(self, *args: Any, **kwargs: Any) -> NotifyResult:
        return await self.ui.notify_user(*args, **kwargs)

    # -- steps ---------------------------------------------------------------
    def step(
        self,
        name: str,
        fn: Any = None,
        *,
        timeout: Any = None,
        timeout_ms: Any = None,
        retry: Optional[dict[str, Any]] = None,
        **opts: Any,
    ) -> Any:
        """Recorded step: ``await ctx.step(name, fn)`` or ``@ctx.step(name)``.

        Replay: a history ``step.completed`` result for this step_path
        is returned without executing ``fn`` (04 memoization, minimal).
        """
        if timeout_ms is None and "timeoutMs" in opts:
            timeout_ms = opts.pop("timeoutMs")
        if fn is None:
            def decorator(func: Any) -> Any:
                async def wrapper(*args: Any, **kwargs: Any) -> Any:
                    async def _invoke() -> Any:
                        result = func(*args, **kwargs)
                        if _is_awaitable(result):
                            result = await result
                        return result

                    return await self.step(name, _invoke, timeout=timeout, timeout_ms=timeout_ms, retry=retry)

                wrapper.__name__ = getattr(func, "__name__", "step")
                wrapper.__wrapped__ = func  # type: ignore[attr-defined]
                return wrapper

            return decorator
        return self._run_step(name, fn, timeout=timeout, timeout_ms=timeout_ms, retry=retry)

    async def _run_step(
        self,
        name: str,
        fn: Any,
        *,
        timeout: Any = None,
        timeout_ms: Any = None,
        retry: Optional[dict[str, Any]] = None,
    ) -> Any:
        if not isinstance(name, str) or not name:
            raise AgentValidationError("step name must be a non-empty string")
        parent = self.current_step_path()
        counter_key = (parent, name)
        counter = self._step_counters.get(counter_key, 0)
        self._step_counters[counter_key] = counter + 1
        step_path = f"{parent}/{name}#{counter}" if parent else f"{name}#{counter}"
        # Checkpoint mode (04 §2.2): no per-step memoization — steps between
        # checkpoints re-execute; only checkpoint boundaries are durable.
        if self._execution_mode != "checkpoint":
            for candidate in (step_path, f"{name}#{counter}", name):
                if candidate in self._step_cache:
                    self._advance_anchor(self._step_cache_times.get(candidate))
                    return copy.deepcopy(self._step_cache[candidate])
        await self._flush_patch_markers()

        timeout_value = timeout_ms if timeout_ms is not None else timeout
        timeout_seconds = _duration_seconds(timeout_value)
        attempts = 1
        backoff_seconds = 0.0
        if retry:
            raw_attempts = retry.get("max_attempts", retry.get("maxAttempts", retry.get("attempts", 1)))
            if isinstance(raw_attempts, int) and raw_attempts >= 1:
                attempts = raw_attempts
            backoff_value = (
                retry.get("backoff", retry.get("backoff_ms", retry.get("backoffMs",
                retry.get("initial_interval_ms", retry.get("initialIntervalMs")))))
            )
            backoff_seconds = _duration_seconds(backoff_value) or 0.0

        last_error: Optional[BaseException] = None
        for attempt in range(attempts):
            try:
                self._step_stack.append(step_path)
                try:
                    async def _invoke() -> Any:
                        return await _call_maybe_async(fn, self)

                    if self._shield_depth > 0:
                        return await self._await_shielded(_invoke(), timeout_seconds=timeout_seconds)
                    return await _call_with_timeout(_invoke, timeout_seconds)
                finally:
                    self._step_stack.pop()
            except asyncio.CancelledError:
                raise
            except (TimeoutError, asyncio.TimeoutError) as exc:
                last_error = StepTimeoutError(
                    f"step {name!r} timed out", step_path=step_path
                )
                last_error.__cause__ = exc
            except AgentStoreError as exc:
                if attempt + 1 >= attempts or not exc.retryable:
                    raise
                last_error = exc
            except Exception as exc:
                wrapped = StepFailedError(
                    f"step {name!r} failed: {type(exc).__name__}",
                    step_path=step_path,
                )
                wrapped.__cause__ = exc
                last_error = wrapped
            if attempt + 1 < attempts and backoff_seconds > 0:
                await asyncio.sleep(backoff_seconds)
        assert last_error is not None
        raise last_error

    # -- output validation (used by serve) ------------------------------------
    def validate_output(self, value: Any) -> Any:
        """JSON form of a run() return value, validated vs the output model."""
        _assert_no_secret(value, "run output")
        converted = convert_value(value, self._output_model) if self._output_model is not None else value
        _assert_no_secret(converted, "run output")
        return to_json_value(converted)

    # -- M3 infrastructure: paths, wire, pending waits, patch markers --
    @property
    def execution_mode(self) -> str:
        return self._execution_mode

    @property
    def last_checkpoint(self) -> Any:
        return copy.deepcopy(self._last_checkpoint)

    @property
    def resumed_checkpoint_state(self) -> Any:
        return None if self._resumed_checkpoint is _MISSING_RESULT else copy.deepcopy(self._resumed_checkpoint)

    def _next_path(self, name: str) -> str:
        parent = self.current_step_path()
        key = (parent, name)
        counter = self._step_counters.get(key, 0)
        self._step_counters[key] = counter + 1
        return f"{parent}/{name}#{counter}" if parent else f"{name}#{counter}"

    @staticmethod
    def _counter_of(path: str) -> int:
        try:
            return int(path.rsplit("#", 1)[1])
        except (IndexError, ValueError):
            return 0

    def _track_task(self, task: "asyncio.Task[Any]") -> "asyncio.Task[Any]":
        self._background_tasks.add(task)
        task.add_done_callback(self._background_tasks.discard)
        if self._scope_stack:
            self._scope_stack[-1].add(task)
        return task

    def spawn(self, coro_or_fn: Any) -> "asyncio.Task[Any]":
        """Create a task tracked by the innermost ctx.scope (no orphans)."""
        coro = _invoke_to_coro(coro_or_fn, self) if callable(coro_or_fn) and not _is_awaitable(coro_or_fn) else coro_or_fn
        task: asyncio.Task[Any] = asyncio.ensure_future(coro)
        return self._track_task(task)

    async def _await_shielded(self, awaitable: Any, *, timeout_seconds: Optional[float] = None) -> Any:
        """Await under asyncio.shield semantics with done-tracking.

        Cancellation of the caller is recorded and re-delivered by the
        caller after this returns/raises from the inner work; here it is
        uncancelled and the shielded await resumes so bounded cleanup
        (saga/scope/shield) can complete.
        """
        task: Any = asyncio.ensure_future(awaitable)
        self._track_task(task) if isinstance(task, asyncio.Task) else None
        loop = asyncio.get_running_loop()
        deadline = None if timeout_seconds is None else loop.time() + timeout_seconds
        while not task.done():
            wait_timeout: Optional[float] = None
            if deadline is not None:
                wait_timeout = deadline - loop.time()
                if wait_timeout <= 0:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                    raise TimeoutError("shielded operation timed out")
            try:
                if wait_timeout is None:
                    return await asyncio.shield(task)
                return await asyncio.wait_for(asyncio.shield(task), wait_timeout)
            except asyncio.TimeoutError:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                raise
            except asyncio.CancelledError:
                if task.done():
                    break
                current = asyncio.current_task()
                if current is not None and current.cancelling() > 0:
                    current.uncancel()
                    if self._shield_depth > 0:
                        self._shield_cancel_pending += 1
                continue
        return task.result()

    def _m4_lookup(self, group: str, op: str, path: str) -> Optional[Any]:
        """Recorded M4 command lookup (durable mode only, 04 row 4/5).

        Sources, in order: M4 history by allocated path, M4 history by
        per-op order (counter fallback, like timers), then the generic
        step cache. A recorded ``error`` envelope rethrows typed (the
        cas caller remaps precondition_failed -> cas_conflict).
        """
        if self._execution_mode == "checkpoint":
            return None
        by_path = self._m4_memory_by_path if group == "memory" else self._m4_artifacts_by_path
        by_op = self._m4_memory_by_op if group == "memory" else self._m4_artifacts_by_op
        entry: Any = by_path.get(path)
        if entry is None:
            counter = self._counter_of(path)
            op_entries = by_op.get(op, [])
            if counter < len(op_entries):
                entry = op_entries[counter]
        if entry is None:
            cached = self._step_cache.get(path)
            if cached is not None:
                entry = cached if isinstance(cached, dict) else {"result": cached}
        if entry is None:
            return None
        if isinstance(entry, dict):
            error_raw = entry.get("error")
            if isinstance(error_raw, dict):
                raise error_body_from_wire(error_raw)
        return entry

    def _m4_store(self, group: str, path: str, result: Any) -> None:
        by_path = self._m4_memory_by_path if group == "memory" else self._m4_artifacts_by_path
        if isinstance(result, dict):
            by_path[path] = {"result": copy.deepcopy(result)}

    async def _wire_request(
        self,
        method: str,
        params: dict[str, Any],
        *,
        idempotency_key: Optional[str] = None,
        step_path: str = "",
        labels: Any = (),
    ) -> Any:
        if self._client is None:
            raise _unsupported(f"{method} without a connected host client")
        if not self._flushing_patches:
            await self._flush_patch_markers()
        request_kwargs: dict[str, Any] = {
            "idempotency_key": idempotency_key, "step_path": step_path,
        }
        if labels:
            request_kwargs["labels"] = [str(x) for x in labels]
        return await self._client.request(method, params, **request_kwargs)

    async def _wire_quiet(self, method: str, params: dict[str, Any], step_path: str = "") -> None:
        """Best-effort wire call for cancellation cleanup; never raises."""
        if self._client is None:
            return
        try:
            key = fingerprint_command(method, step_path, params)
        except Exception:
            key = None
        try:
            await self._client.request(method, params, idempotency_key=key, step_path=step_path)
        except Exception:
            pass

    async def _flush_patch_markers(self) -> None:
        """Send queued patch.marker acks in order before the next command."""
        if self._flushing_patches or not self._patch_pending:
            return
        if self._client is None:
            self._patch_pending = []
            return
        self._flushing_patches = True
        try:
            while self._patch_pending:
                patch_id, value, path = self._patch_pending.pop(0)
                result = await self._client.request(
                    "patch.marker",
                    {"patch_id": patch_id, "patched": value},
                    idempotency_key=fingerprint_command("patch.marker", path, {"patch_id": patch_id}),
                    step_path=path,
                )
                if isinstance(result, dict) and isinstance(result.get("patched"), bool):
                    value = bool(result["patched"])
                self._patch_cache[patch_id] = value
                self._patch_seen[patch_id] = value
        finally:
            self._flushing_patches = False

    def patched(self, marker_id: str) -> bool:
        """Deployment patch gate (04 §9.3): recorded marker wins on replay,
        else ``run_context.patched_set``; the marker ack (patch.marker wire)
        is flushed before the next durable command."""
        if not isinstance(marker_id, str) or not marker_id:
            raise AgentValidationError("patched marker id must be a non-empty string")
        if marker_id in self._patch_cache:
            return self._patch_cache[marker_id]
        if marker_id in self._patch_seen:
            return self._patch_seen[marker_id]
        value = marker_id in self.meta.patched_set
        self._patch_seen[marker_id] = value
        if self._client is not None:
            self._patch_pending.append((marker_id, value, self.current_step_path()))
        return value

    async def patched_async(self, marker_id: str) -> bool:
        value = self.patched(marker_id)
        await self._flush_patch_markers()
        return self._patch_cache.get(marker_id, value)

    def is_patched(self, marker_id: str) -> bool:
        return self.patched(marker_id)

    # -- pending wait registry / host notification delivery ---------------
    def _register_pending(self, aliases: list[str], fut: "asyncio.Future[dict[str, Any]]") -> None:
        for alias in aliases:
            if alias:
                self._pending_waits[alias] = fut

    def _unregister_pending(self, aliases: list[str], fut: "asyncio.Future[dict[str, Any]]") -> None:
        for alias in aliases:
            if self._pending_waits.get(alias) is fut:
                del self._pending_waits[alias]

    def _take_buffered(self, aliases: list[str]) -> Optional[dict[str, Any]]:
        for alias in aliases:
            entries = self._buffered_by_id.get(alias)
            if entries:
                return entries.pop(0)
        return None

    async def _await_pending(self, aliases: list[str]) -> dict[str, Any]:
        buffered = self._take_buffered(aliases)
        if buffered is not None:
            return buffered
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._register_pending(aliases, fut)
        try:
            if self._shield_depth > 0:
                result: Any = await self._await_shielded(fut)
                return dict(result) if isinstance(result, dict) else {"value": result}
            result = await fut
            return dict(result)
        except asyncio.CancelledError:
            if not fut.done():
                fut.cancel()
            raise
        finally:
            self._unregister_pending(aliases, fut)

    def deliver_notification(self, method: str, params: Optional[dict[str, Any]] = None) -> bool:
        """Route a Host->Agent notification (03 §6.5.6) into pending waits.

        Called by serve() for timer.fired/signal.deliver/approval.resolved/
        input.provided/child.completed/wait.cancelled/trigger.fired.
        Early arrivals buffer (signals FIFO per name) for later waits.
        Returns True when the method was handled.
        """
        data: dict[str, Any] = dict(params) if isinstance(params, dict) else {}
        low = str(method).lower()

        def _resolve(aliases: list[str], value: dict[str, Any]) -> bool:
            for alias in aliases:
                if not alias:
                    continue
                fut = self._pending_waits.get(alias)
                if fut is not None and not fut.done():
                    fut.set_result(value)
                    return True
            return False

        def _str_field(*keys: str) -> str:
            for key in keys:
                value = data.get(key)
                if isinstance(value, str) and value:
                    return value
            return ""

        def _buffer(alias: str, value: dict[str, Any]) -> None:
            if alias:
                self._buffered_by_id.setdefault(alias, []).append(value)

        if low == "timer.fired":
            timer_id = _str_field("timer_id", "id", "wait_id")
            fired_at = data.get("fired_at") or data.get("recorded_at") or data.get("wake_at")
            self._advance_anchor(parse_anchor_value(fired_at))
            if timer_id and timer_id not in self._timers_by_id:
                self._timers_by_id[timer_id] = data
                self._timers_list.append(data)
            path = data.get("step_path")
            if isinstance(path, str) and path:
                self._timers_by_path[path] = data
            if not _resolve([timer_id, _str_field("wait_id")], data):
                _buffer(timer_id, data)
            return True
        if low in ("signal.deliver", "signal.delivered"):
            name = _str_field("signal_name", "name")
            if not _resolve([_str_field("wait_id"), _str_field("signal_id", "id")], data):
                waiters = self._signal_waiters.get(name) if name else None
                resolved = False
                if waiters:
                    while waiters:
                        fut = waiters.popleft()
                        if not fut.done():
                            fut.set_result(data)
                            resolved = True
                            break
                if not resolved:
                    if name:
                        self._signal_buffer.setdefault(name, deque()).append(data)
                    _buffer(_str_field("signal_id", "id"), data)
            return True
        if low == "approval.resolved":
            approval_id = _str_field("approval_id", "id", "key")
            if approval_id:
                self._approvals_by_id[approval_id] = data
                self._approvals_list.append(data)
            if not _resolve([approval_id, _str_field("key")], data):
                _buffer(approval_id, data)
            return True
        if low == "input.provided":
            input_id = _str_field("input_id", "id")
            if not _resolve([input_id], data):
                _buffer(input_id, data)
            return True
        if low == "child.completed":
            child_id = _str_field("child_run_id", "run_id", "id")
            if child_id:
                self._children_by_id[child_id] = data
            if not _resolve([child_id], data):
                _buffer(child_id, data)
            return True
        if low == "wait.cancelled":
            wait_id = _str_field("wait_id", "group_id")
            if wait_id:
                self._cancelled_waits.add(wait_id)
            value = dict(data)
            value.setdefault("cancelled", True)
            _resolve([_str_field("wait_id"), _str_field("group_id")], value)
            return True
        if low == "trigger.fired":
            trigger_id = _str_field("trigger_id", "id")
            if not _resolve([trigger_id, "trigger"], data):
                self._signal_buffer.setdefault("trigger", deque()).append(data)
                _buffer(trigger_id, data)
            return True
        return False

    _deliver_notification = deliver_notification
    handle_notification = deliver_notification
    inject_notification = deliver_notification

    # -- M4 stub kept honest --------------------------------------------------
    async def request_input(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.request_input")

    # -- durable timers (04 §5, 03 R-18: delay_ms authoritative) ----------
    def timeout(self, duration: Any = None, **kwargs: Any) -> TimeoutSource:
        """Build a timeout wait source: ``ctx.timeout(timedelta(...))``/ms."""
        value = duration if duration is not None else kwargs.get("ms", kwargs.get("delay_ms", kwargs.get("timeout_ms")))
        delay_ms = _duration_ms(value)
        if delay_ms is None or delay_ms < 0:
            raise AgentValidationError("timeout source requires a non-negative duration")
        return TimeoutSource(delay_ms=delay_ms)

    wait_timeout = timeout

    async def sleep(self, duration: Any = None, **kwargs: Any) -> None:
        """Durable sleep: emits timer.start; replay resolves from history
        timer.fired without waiting. ``sleep(0)`` emits no timer."""
        value = duration
        if value is None:
            value = kwargs.get("ms", kwargs.get("delay_ms", kwargs.get("duration_ms", kwargs.get("timeout"))))
        delay_ms = _duration_ms(value)
        if delay_ms is None:
            raise AgentValidationError("ctx.sleep requires a duration (ms int or timedelta)")
        if delay_ms < 0:
            raise AgentValidationError("ctx.sleep duration must be non-negative")
        if delay_ms == 0:
            return None
        wake_at = kwargs.get("wake_at") or kwargs.get("wakeAt")
        await self._sleep_ms(delay_ms, wake_at=wake_at)
        return None

    async def _sleep_ms(self, delay_ms: int, *, wake_at: Any = None) -> None:
        path = self._next_path("timer")
        counter = self._counter_of(path)
        timer_id = "timer-" + fingerprint_command("timer.start", path, {"delay_ms": delay_ms})[:16]
        entry: Any = self._timers_by_path.get(path) or self._timers_by_id.get(timer_id) or self._step_cache.get(path)
        if entry is None and counter < len(self._timers_list):
            entry = self._timers_list[counter]
        if isinstance(entry, dict):
            self._advance_anchor(parse_anchor_value(entry.get("fired_at") or entry.get("recorded_at") or entry.get("wake_at")))
            return None
        if entry is not None:
            return None
        params: dict[str, Any] = {"timer_id": timer_id, "delay_ms": delay_ms}
        if wake_at is not None:
            parsed_wake = parse_anchor_value(wake_at)
            if parsed_wake is not None:
                params["wake_at"] = parsed_wake.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
        target = {"timer_id": timer_id, "delay_ms": delay_ms}
        result = await self._wire_request(
            "timer.start", params,
            idempotency_key=fingerprint_command("timer.start", path, target),
            step_path=path,
        )
        if not isinstance(result, dict):
            return None
        status = str(result.get("status") or "").lower()
        if status == "pending" or result.get("pending"):
            aliases = [
                str(result.get(k)) for k in ("timer_id", "id", "wait_id")
                if isinstance(result.get(k), str) and result.get(k)
            ] + [timer_id]
            try:
                fired = await self._await_pending(aliases)
            except asyncio.CancelledError:
                async def _cancel_timer() -> None:
                    await self._wire_quiet("timer.cancel", {"timer_id": timer_id}, path)

                await self._await_shielded(_cancel_timer())
                raise
            self._timers_by_id[timer_id] = fired
            self._advance_anchor(parse_anchor_value(fired.get("fired_at") or fired.get("recorded_at") or fired.get("wake_at")))
            return None
        self._timers_by_id[timer_id] = result
        self._advance_anchor(parse_anchor_value(result.get("fired_at") or result.get("recorded_at") or result.get("wake_at")))
        return None

    async def sleep_until(self, target: Any = None, **kwargs: Any) -> None:
        """Sleep until an anchored instant (datetime/ISO/epoch-ms/timedelta).

        Past instants return immediately and emit no timer (04 §5.1).
        """
        raw = target if target is not None else kwargs.get("at", kwargs.get("when", kwargs.get("deadline")))
        parsed: Optional[datetime] = None
        if isinstance(raw, timedelta):
            parsed = self.now() + raw
        elif isinstance(raw, datetime):
            parsed = raw.astimezone(timezone.utc) if raw.tzinfo else raw.replace(tzinfo=timezone.utc)
        elif isinstance(raw, (str, int, float)) and not isinstance(raw, bool):
            parsed = parse_anchor_value(raw)
        if parsed is None:
            raise AgentValidationError("ctx.sleep_until requires a datetime, ISO string, epoch-ms, or timedelta")
        delay_ms = int((parsed - self.now()).total_seconds() * 1000)
        if delay_ms <= 0:
            return None
        await self._sleep_ms(delay_ms, wake_at=parsed)
        return None

    sleepUntil = sleep_until

    # -- signal send (wire side) -------------------------------------------
    async def _signal_send(self, ref: SignalRef, payload: Any) -> Any:
        params: dict[str, Any] = {"signal_name": ref.name, "payload": to_json_value(payload)}
        path = self.current_step_path()
        return await self._wire_request(
            "signal.send", params,
            idempotency_key=fingerprint_command("signal.send", path, params),
            step_path=path,
        )

    # -- waits: source-race with group_id (04 §6, 03 R-2) ------------------
    def _wait_spec(self, src: Any) -> dict[str, Any]:
        if isinstance(src, SignalRef):
            return {"kind": "signal", "source_id": src.name, "signal_ref": src}
        if isinstance(src, TimeoutSource):
            return {"kind": "timeout", "source_id": f"timeout:{src.delay_ms}", "delay_ms": src.delay_ms}
        if isinstance(src, ApprovalRef):
            return {"kind": "approval", "source_id": src.approval_id}
        if isinstance(src, ChildRef):
            return {"kind": "child", "source_id": src.child_run_id}
        if isinstance(src, str):
            if not src:
                raise AgentValidationError("wait source signal name must be non-empty")
            return {"kind": "signal", "source_id": src, "signal_ref": SignalRef(name=src)}
        if isinstance(src, bool):
            raise AgentValidationError("wait source must be a signal ref/name, approval ref, child ref, or timeout duration")
        if isinstance(src, (int, float, timedelta)):
            delay_ms = _duration_ms(src)
            if delay_ms is None or delay_ms < 0:
                raise AgentValidationError("timeout wait source requires a non-negative duration")
            return {"kind": "timeout", "source_id": f"timeout:{delay_ms}", "delay_ms": delay_ms}
        if isinstance(src, dict):
            kind = str(src.get("kind") or src.get("source_kind") or "")
            if kind == "timeout" or "timeout_ms" in src or "delay_ms" in src or "timeout" in src:
                delay_ms = _duration_ms(src.get("timeout_ms", src.get("delay_ms", src.get("timeout"))))
                if delay_ms is None:
                    raise AgentValidationError("timeout wait source requires timeout_ms/delay_ms")
                return {"kind": "timeout", "source_id": f"timeout:{delay_ms}", "delay_ms": delay_ms}
            if kind == "approval" or "approval" in src or "approval_id" in src:
                approval_id = src.get("approval_id") or src.get("approval") or src.get("id")
                if not isinstance(approval_id, str) or not approval_id:
                    raise AgentValidationError("approval wait source requires an approval id")
                return {"kind": "approval", "source_id": approval_id}
            if kind == "child" or "child" in src or "child_run_id" in src:
                child_id = src.get("child_run_id") or src.get("child") or src.get("id")
                if not isinstance(child_id, str) or not child_id:
                    raise AgentValidationError("child wait source requires a child_run_id")
                return {"kind": "child", "source_id": child_id}
            name = src.get("signal") or src.get("signal_name") or src.get("name")
            if isinstance(name, str) and name:
                return {"kind": "signal", "source_id": name, "signal_ref": SignalRef(name=name)}
            raise AgentValidationError(f"unsupported wait source mapping: {sorted(src.keys())}")
        child_id_attr = getattr(src, "child_run_id", None)
        if isinstance(child_id_attr, str) and child_id_attr:
            return {"kind": "child", "source_id": child_id_attr}
        approval_id_attr = getattr(src, "approval_id", None)
        if isinstance(approval_id_attr, str) and approval_id_attr:
            return {"kind": "approval", "source_id": approval_id_attr}
        signal_name_attr = getattr(src, "signal_name", None) or getattr(src, "name", None)
        if isinstance(signal_name_attr, str) and signal_name_attr and hasattr(src, "validate"):
            return {"kind": "signal", "source_id": signal_name_attr, "signal_ref": src}
        if callable(src):
            raise AgentValidationError(
                "predicate wait sources were deleted by App.C; pass a signal ref/name, "
                "approval ref, child ref, or timeout duration"
            )
        raise AgentValidationError(f"unsupported wait source type {type(src).__name__}")

    def _wait_value(self, spec: dict[str, Any], params: dict[str, Any]) -> Any:
        kind = str(spec["kind"])
        if kind == "signal":
            if "payload" in params:
                raw_payload: Any = params["payload"]
            elif "value" in params:
                raw_payload = params["value"]
            elif "data" in params:
                raw_payload = params["data"]
            else:
                raw_payload = params
            ref = spec.get("signal_ref")
            if isinstance(ref, SignalRef):
                return ref.validate(raw_payload)
            return raw_payload
        return params

    async def wait_for(self, *sources: Any, timeout: Any = None, timeout_ms: Any = None, group_id: Optional[str] = None, **kwargs: Any) -> WaitResult:
        """Race wait sources (04 §6.2, 03 R-2): first completion by history
        order wins; losers are cancelled with ``wait.cancel`` (timers also
        ``timer.cancel``). Sources: SignalRef/str signal name, ApprovalRef
        (``ctx.approval(id)``), child ref (``ctx.child(id)``), or a timeout
        duration (int ms / timedelta / ``ctx.timeout(...)``). ``timeout=``
        adds a timeout source. Already-recorded completions resolve
        without wire calls (replay), oldest source first on ties.
        """
        effective_timeout = timeout_ms if timeout_ms is not None else (timeout if timeout is not None else kwargs.get("timeoutMs"))
        raw_sources: list[Any] = list(sources)
        if len(raw_sources) == 1 and isinstance(raw_sources[0], (list, tuple)):
            raw_sources = list(raw_sources[0])
        specs: list[dict[str, Any]] = [self._wait_spec(src) for src in raw_sources]
        if effective_timeout is not None:
            delay_ms = _duration_ms(effective_timeout)
            if delay_ms is None or delay_ms < 0:
                raise AgentValidationError("wait_for timeout requires a non-negative duration")
            specs.append({"kind": "timeout", "source_id": f"timeout:{delay_ms}", "delay_ms": delay_ms})
        if not specs:
            raise AgentValidationError("ctx.wait_for requires at least one source or a timeout")
        path = self._next_path("wait")
        resolved_group = group_id or (
            "group-" + fingerprint_command(
                "wait.group", path,
                {"sources": [[str(s["kind"]), str(s["source_id"])] for s in specs]},
            )[:16]
        )
        # Deterministic ids per source (proposed; host may echo its own).
        for idx, spec in enumerate(specs):
            kind = str(spec["kind"])
            spec["_wait_id"] = "wait-" + fingerprint_command(
                f"wait.{kind}", path, {"source": str(spec["source_id"]), "group_id": resolved_group, "index": idx}
            )[:16]
            if kind == "timeout":
                spec["_timer_id"] = "timer-" + fingerprint_command(
                    "timer.start", path, {"delay_ms": spec["delay_ms"], "group_id": resolved_group, "index": idx}
                )[:16]
        # Replay / buffered pre-check (no wire issued for recorded wins).
        for spec in specs:
            entry: Optional[dict[str, Any]] = None
            kind = str(spec["kind"])
            if kind == "signal":
                buffered = self._signal_buffer.get(str(spec["source_id"]))
                if buffered:
                    entry = buffered[0]
            elif kind == "approval":
                entry = self._approvals_by_id.get(str(spec["source_id"]))
            elif kind == "child":
                entry = self._children_by_id.get(str(spec["source_id"]))
            elif kind == "timeout":
                entry = self._timers_by_id.get(str(spec.get("_timer_id", "")))
                if entry is None and self._timer_consumed < len(self._timers_list):
                    entry = self._timers_list[self._timer_consumed]
            if entry is not None:
                if kind == "signal":
                    buf = self._signal_buffer.get(str(spec["source_id"]))
                    if buf:
                        buf.popleft()
                if kind == "timeout" and self._timer_consumed < len(self._timers_list):
                    self._timer_consumed += 1
                self._advance_anchor(parse_anchor_value(entry.get("fired_at") or entry.get("recorded_at")))
                value = self._wait_value(spec, entry)
                return WaitResult(
                    source_kind=kind,
                    source_id=str(spec["source_id"]),
                    value=value,
                    group_id=resolved_group,
                    wait_id=str(spec.get("_wait_id") or "") or None,
                    timer_id=str(spec.get("_timer_id") or "") or None,
                    raw=dict(entry),
                )
        if self._client is None:
            raise _unsupported("ctx.wait_for without a connected host client")
        loop = asyncio.get_running_loop()
        entries: list[dict[str, Any]] = []
        try:
            for idx, spec in enumerate(specs):
                fut: asyncio.Future[dict[str, Any]] = loop.create_future()
                entry_rec: dict[str, Any] = {"spec": spec, "future": fut, "aliases": [str(spec["_wait_id"])]}
                entries.append(entry_rec)
                kind = str(spec["kind"])
                try:
                    if kind == "signal":
                        params = {"signal_name": str(spec["source_id"]), "wait_id": str(spec["_wait_id"]), "group_id": resolved_group}
                        result = await self._wire_request(
                            "signal.wait", params,
                            idempotency_key=fingerprint_command("signal.wait", path, params),
                            step_path=path,
                        )
                    elif kind == "timeout":
                        params = {"timer_id": str(spec["_timer_id"]), "delay_ms": spec["delay_ms"], "group_id": resolved_group, "wait_id": str(spec["_wait_id"])}
                        result = await self._wire_request(
                            "timer.start", params,
                            idempotency_key=fingerprint_command("timer.start", path, {"timer_id": spec["_timer_id"], "delay_ms": spec["delay_ms"], "group_id": resolved_group}),
                            step_path=path,
                        )
                    elif kind == "approval":
                        params = {"approval_id": str(spec["source_id"]), "key": str(spec["source_id"]), "group_id": resolved_group, "wait_id": str(spec["_wait_id"])}
                        result = await self._wire_request(
                            "approval.request", params,
                            idempotency_key=fingerprint_command("approval.request", path, params),
                            step_path=path,
                        )
                    else:  # child
                        params = {"child_run_id": str(spec["source_id"]), "group_id": resolved_group, "wait_id": str(spec["_wait_id"])}
                        result = await self._wire_request(
                            "run.await", params,
                            idempotency_key=fingerprint_command("run.await", path, params),
                            step_path=path,
                        )
                except asyncio.CancelledError:
                    await self._cancel_wait_entries(entries, winner=None)
                    raise
                except BaseException as exc:
                    fut.set_result({"_error": exc})
                    continue
                self._register_wait_result(entry_rec, result, spec, path)
            futures = [e["future"] for e in entries]
            try:
                done, _pending = await asyncio.wait(futures, return_when=asyncio.FIRST_COMPLETED)
            except asyncio.CancelledError:
                await self._cancel_wait_entries(entries, winner=None)
                raise
            winner = min(
                (e for e in entries if e["future"] in done),
                key=lambda e: entries.index(e),
            )
            params_win = winner["future"].result()
            await self._cancel_wait_entries(entries, winner=winner)
            if "_error" in params_win:
                raise params_win["_error"]
            spec_win = winner["spec"]
            value_win = self._wait_value(spec_win, params_win)
            return WaitResult(
                source_kind=str(spec_win["kind"]),
                source_id=str(spec_win["source_id"]),
                value=value_win,
                group_id=resolved_group,
                wait_id=str(winner.get("wait_id") or spec_win.get("_wait_id") or "") or None,
                timer_id=str(spec_win.get("_timer_id") or "") or None,
                raw=dict(params_win),
            )
        finally:
            for entry_rec in entries:
                self._unregister_pending(list(entry_rec.get("aliases") or []), entry_rec["future"])
                if str(entry_rec["spec"]["kind"]) == "signal":
                    queue = self._signal_waiters.get(str(entry_rec["spec"]["source_id"]))
                    if queue:
                        try:
                            queue.remove(entry_rec["future"])
                        except ValueError:
                            pass

    waitFor = wait_for

    def _register_wait_result(self, entry: dict[str, Any], result: Any, spec: dict[str, Any], path: str) -> None:
        fut: asyncio.Future[dict[str, Any]] = entry["future"]
        if not isinstance(result, dict):
            fut.set_result({"value": result})
            return
        kind = str(spec["kind"])
        status = str(result.get("status") or "").lower()
        terminal_keys: tuple[str, ...] = ()
        if kind == "signal":
            terminal_keys = ("payload", "value", "data")
        elif kind == "timeout":
            terminal_keys = ("fired_at",)
        elif kind == "approval":
            terminal_keys = ("decision",)
        else:
            terminal_keys = ("outcome", "result", "output")
        is_terminal = status in ("completed", "fired", "delivered", "resolved", "approved", "denied", "expired", "failed", "cancelled") or any(k in result for k in terminal_keys)
        if kind == "approval" and "decision" in result:
            is_terminal = True
        if is_terminal and status != "pending":
            fut.set_result(dict(result))
            return
        aliases: list[str] = []
        for key in ("wait_id", "timer_id", "approval_id", "signal_id", "id", "child_run_id"):
            value = result.get(key)
            if isinstance(value, str) and value and value not in aliases:
                aliases.append(value)
        for alias in (str(spec.get("_wait_id", "")), str(spec.get("_timer_id", "")), str(spec["source_id"])):
            if alias and alias not in aliases:
                aliases.append(alias)
        entry["aliases"] = aliases
        wait_id_value = result.get("wait_id")
        if isinstance(wait_id_value, str) and wait_id_value:
            entry["wait_id"] = wait_id_value
        self._register_pending(aliases, fut)
        if kind == "signal":
            queue = self._signal_waiters.setdefault(str(spec["source_id"]), deque())
            queue.append(fut)
            buffered = self._signal_buffer.get(str(spec["source_id"]))
            if buffered:
                fut.set_result(buffered.popleft())
                return
        buffered_entry = self._take_buffered(aliases)
        if buffered_entry is not None and not fut.done():
            fut.set_result(buffered_entry)

    async def _cancel_wait_entries(self, entries: list[dict[str, Any]], *, winner: Optional[dict[str, Any]]) -> None:
        for entry in entries:
            if winner is not None and entry is winner:
                continue
            fut: asyncio.Future[Any] = entry["future"]
            if not fut.done():
                fut.cancel()
            spec = entry["spec"]
            wait_id = str(entry.get("wait_id") or spec.get("_wait_id") or "")
            if wait_id:
                self._cancelled_waits.add(wait_id)

            async def _send_cancels(entry: dict[str, Any] = entry, wait_id: str = wait_id) -> None:
                if wait_id:
                    await self._wire_quiet("wait.cancel", {"wait_id": wait_id})
                if str(entry["spec"]["kind"]) == "timeout":
                    timer_id = str(entry["spec"].get("_timer_id") or "")
                    if timer_id:
                        await self._wire_quiet("timer.cancel", {"timer_id": timer_id})

            if self._client is not None:
                await self._await_shielded(_send_cancels())

    # -- approvals (05 P-30) ------------------------------------------------
    def _interpret_approval(
        self,
        params: dict[str, Any],
        *,
        approval_id: str,
        key: str,
        requested_actions: list[Any],
        on_timeout: str,
        throw_on_deny: bool,
    ) -> ApprovalResult:
        raw_decision = str(params.get("decision") or params.get("status") or "").lower()
        decision_map = {
            "approved": "approved", "approve": "approved",
            "denied": "denied", "deny": "denied", "rejected": "denied",
            "expired": "expired", "timed_out": "timed_out", "timeout": "timed_out",
            "edited": "edited", "edit": "edited",
            "completed": "approved", "fired": "approved",
        }
        decision = decision_map.get(raw_decision, "approved" if raw_decision in ("", "pending") else raw_decision)
        actions_value = params.get("actions")
        decided_at = params.get("decided_at_ms", params.get("decidedAtMs"))
        result = ApprovalResult(
            decision=decision,
            approval_id=str(params.get("approval_id") or params.get("id") or approval_id),
            key=key,
            action_id=params.get("action_id") or params.get("actionId"),
            actions=list(actions_value) if isinstance(actions_value, list) else list(requested_actions),
            edited_input=params.get("edited_input", params.get("editedInput", params.get("edited_value"))),
            decided_by=params.get("decided_by") or params.get("decidedBy"),
            decided_at_ms=decided_at if isinstance(decided_at, int) and not isinstance(decided_at, bool) else None,
            raw=dict(params),
        )
        if decision == "denied":
            if throw_on_deny:
                raise ApprovalDeniedError(
                    f"approval {approval_id!r} denied",
                    details={"subcode": "approval_denied", "approval_id": approval_id, "action_id": result.action_id},
                )
            return result
        if decision == "expired":
            if on_timeout == "return_timeout":
                return result
            raise ApprovalExpiredError(
                f"approval {approval_id!r} expired",
                details={"subcode": "approval_expired", "approval_id": approval_id},
            )
        if decision == "timed_out":
            if on_timeout == "return_timeout":
                return result
            raise ApprovalTimeoutError(
                f"approval {approval_id!r} timed out",
                details={"subcode": "approval_timeout", "approval_id": approval_id},
            )
        return result

    async def _approval_request(self, args: tuple[Any, ...], kwargs: dict[str, Any]) -> ApprovalResult:
        opts: dict[str, Any] = {}
        if args:
            if len(args) == 1 and isinstance(args[0], dict):
                opts.update(args[0])
            elif len(args) == 1 and isinstance(args[0], str):
                opts["key"] = args[0]
            else:
                raise AgentValidationError("approval.request expects keyword options or one options dict")
        opts.update(kwargs)
        key_value = opts.get("key") or opts.get("approval_key")
        approval_id_value = opts.get("approval_id") or opts.get("approvalId") or key_value or opts.get("id")
        if not isinstance(key_value, str) or not key_value:
            raise AgentValidationError("approval.request requires a non-empty key")
        approval_id = str(approval_id_value)
        title = str(opts.get("title") or opts.get("prompt") or key_value)
        timeout_raw = opts.get("timeout_ms", opts.get("timeout", opts.get("timeoutMs")))
        timeout_ms_value = _duration_ms(timeout_raw)
        on_timeout = _normalize_on_timeout(opts.get("on_timeout", opts.get("onTimeout")))
        if "on_deny" in opts:
            on_deny_raw = str(opts["on_deny"]).lower()
            if on_deny_raw in ("raise", "reject", "throw"):
                throw_on_deny = True
            elif on_deny_raw in ("return", "deny", "resolve"):
                throw_on_deny = False
            else:
                raise AgentValidationError("on_deny must be 'raise' or 'return'")
        elif "throw_on_deny" in opts:
            throw_on_deny = bool(opts["throw_on_deny"])
        else:
            throw_on_deny = True
        actions_raw = opts.get("actions") or []
        if not isinstance(actions_raw, list):
            raise AgentValidationError("approval.request actions must be a list")
        requested_actions: list[Any] = list(actions_raw)
        path = self._next_path("approval")
        replay_entry = self._approvals_by_id.get(approval_id) or self._approvals_by_id.get(key_value)
        if replay_entry is not None:
            return self._interpret_approval(
                replay_entry, approval_id=approval_id, key=key_value,
                requested_actions=requested_actions, on_timeout=on_timeout,
                throw_on_deny=throw_on_deny,
            )
        params: dict[str, Any] = {
            "key": key_value,
            "approval_id": approval_id,
            "title": title,
            "prompt": title,
        }
        if opts.get("description") is not None:
            params["description"] = str(opts["description"])
        if opts.get("risk") is not None:
            params["risk"] = str(opts["risk"])
        if opts.get("affected_resources") is not None or opts.get("affectedResources") is not None:
            affected = opts.get("affected_resources", opts.get("affectedResources"))
            params["affected_resources"] = [str(a) for a in affected] if isinstance(affected, list) else []
        if opts.get("preview") is not None:
            params["preview"] = str(opts["preview"])
        if requested_actions:
            params["actions"] = to_json_value(requested_actions)
        if timeout_ms_value is not None:
            params["timeout_ms"] = timeout_ms_value
        params["on_timeout"] = on_timeout
        if opts.get("group_id") is not None:
            params["group_id"] = str(opts["group_id"])
        try:
            result = await self._wire_request(
                "approval.request", params,
                idempotency_key=fingerprint_command("approval.request", path, {"key": key_value, "approval_id": approval_id, "title": title}),
                step_path=path,
            )
            if isinstance(result, dict) and (str(result.get("status") or "").lower() == "pending" or result.get("pending")):
                aliases = [
                    str(result.get(k)) for k in ("approval_id", "id", "wait_id")
                    if isinstance(result.get(k), str) and result.get(k)
                ] + [approval_id, key_value]
                resolved = await self._await_pending(aliases)
            elif isinstance(result, dict):
                resolved = result
            else:
                resolved = {"decision": "approved", "value": result}
        except ApprovalTimeoutError as exc:
            if on_timeout == "return_timeout":
                return ApprovalResult(decision="timed_out", approval_id=approval_id, key=key_value, actions=list(requested_actions), raw=dict(exc.details))
            raise
        except ApprovalExpiredError as exc:
            if on_timeout == "return_timeout":
                return ApprovalResult(decision="expired", approval_id=approval_id, key=key_value, actions=list(requested_actions), raw=dict(exc.details))
            raise
        except ApprovalDeniedError as exc:
            if not throw_on_deny:
                return ApprovalResult(decision="denied", approval_id=approval_id, key=key_value, actions=list(requested_actions), raw=dict(exc.details))
            raise
        return self._interpret_approval(
            resolved, approval_id=approval_id, key=key_value,
            requested_actions=requested_actions, on_timeout=on_timeout,
            throw_on_deny=throw_on_deny,
        )

    # -- children: await side only (spawn is M4) -----------------------------
    def child(self, child_id_or_ref: Any) -> ChildRef:
        if isinstance(child_id_or_ref, ChildRef):
            return child_id_or_ref
        child_id = getattr(child_id_or_ref, "child_run_id", None) or getattr(child_id_or_ref, "run_id", None) or child_id_or_ref
        if not isinstance(child_id, str) or not child_id:
            raise AgentValidationError("ctx.child requires a child run id")
        return ChildRef(self, child_id)

    child_ref = child

    def _child_output_value(self, params: dict[str, Any], child_id: str) -> Any:
        outcome = str(params.get("outcome") or params.get("status") or "").lower()
        if outcome in ("failed", "cancelled", "canceled", "error"):
            raise ChildAgentFailedError(
                f"child run {child_id!r} ended with outcome {outcome!r}",
                details={"subcode": "child_failed", "child_run_id": child_id, "outcome": outcome},
            )
        if "result" in params:
            return params["result"]
        if "output" in params:
            return params["output"]
        if "value" in params:
            return params["value"]
        return params

    async def _await_child(self, child_id: str, *, timeout: Any = None, group_id: Optional[str] = None) -> dict[str, Any]:
        replay_entry = self._children_by_id.get(child_id)
        if replay_entry is not None:
            return copy.deepcopy(replay_entry)
        path = self._next_path("child.await")
        params: dict[str, Any] = {"child_run_id": child_id}
        timeout_ms_value = _duration_ms(timeout)
        if timeout_ms_value is not None:
            params["timeout_ms"] = timeout_ms_value
        if group_id is not None:
            params["group_id"] = group_id
        result = await self._wire_request(
            "run.await", params,
            idempotency_key=fingerprint_command("run.await", path, {"child_run_id": child_id}),
            step_path=path,
        )
        if not isinstance(result, dict):
            return {"child_run_id": child_id, "value": result}
        status = str(result.get("status") or "").lower()
        outcome = str(result.get("outcome") or "").lower()
        if status == "pending" or result.get("pending"):
            aliases = [
                str(result.get(k)) for k in ("child_run_id", "id", "wait_id")
                if isinstance(result.get(k), str) and result.get(k)
            ] + [child_id]
            resolved = await self._await_pending(aliases)
            self._children_by_id[child_id] = resolved
            return resolved
        if outcome in ("completed", "failed", "cancelled") or status in ("completed", "failed", "cancelled") or "result" in result or "output" in result:
            self._children_by_id[child_id] = result
            return result
        # Bare ack: treat as already-completed outcome params.
        self._children_by_id[child_id] = result
        return result

    # -- structured concurrency (04 §7) --------------------------------------
    @staticmethod
    def _normalize_branch_fns(args: tuple[Any, ...]) -> list[Any]:
        if len(args) == 1 and isinstance(args[0], (list, tuple)):
            return list(args[0])
        if len(args) == 2 and isinstance(args[0], (list, tuple)) and callable(args[1]):
            # 05 form: parallel(items, fn) where fn(item[, index]).
            items = list(args[0])
            fn = args[1]

            def _make(item: Any, index: int) -> Any:
                async def _item_branch() -> Any:
                    try:
                        sig = inspect.signature(fn)
                        params = [
                            p for p in sig.parameters.values()
                            if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD, p.VAR_POSITIONAL)
                        ]
                    except (TypeError, ValueError):
                        params = []
                    if len(params) == 0:
                        result = fn()
                    elif len(params) == 1:
                        result = fn(item)
                    else:
                        result = fn(item, index)
                    if _is_awaitable(result):
                        result = await result
                    return result

                return _item_branch

            return [_make(item, idx) for idx, item in enumerate(items)]
        return list(args)

    async def _call_branch_fn(self, fn: Any, index: int) -> Any:
        if _is_awaitable(fn):
            return await fn
        if not callable(fn):
            raise AgentValidationError(f"parallel branch {index} is not callable or awaitable")
        try:
            sig = inspect.signature(fn)
            params = [
                p for p in sig.parameters.values()
                if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD, p.VAR_POSITIONAL)
            ]
        except (TypeError, ValueError):
            params = []
        if not params:
            result = fn()
        elif len(params) == 1 and params[0].name in ("i", "index", "idx"):
            result = fn(index)
        else:
            result = fn(self)
        if _is_awaitable(result):
            result = await result
        return result

    def _make_branch_tasks(self, fns: list[Any], *, concurrency: Optional[int]) -> tuple[list["asyncio.Task[Any]"], str]:
        path = self._next_path("parallel")
        ordinal = self._counter_of(path)
        semaphore: Optional[asyncio.Semaphore] = asyncio.Semaphore(concurrency) if concurrency else None

        async def _branch(index: int, fn: Any) -> Any:
            if semaphore is not None:
                await semaphore.acquire()
            branch_path = f"{path}/${index}#{ordinal}"
            self._step_stack.append(branch_path)
            try:
                return await self._call_branch_fn(fn, index)
            finally:
                if self._step_stack and self._step_stack[-1] == branch_path:
                    self._step_stack.pop()
                elif branch_path in self._step_stack:
                    self._step_stack.remove(branch_path)
                if semaphore is not None:
                    semaphore.release()

        tasks: list[asyncio.Task[Any]] = []
        for index, fn in enumerate(fns):
            task: asyncio.Task[Any] = asyncio.ensure_future(_branch(index, fn))
            self._track_task(task)
            tasks.append(task)
        return tasks, path

    async def _join_cancelled(self, tasks: list["asyncio.Task[Any]"]) -> None:
        pending = [t for t in tasks if not t.done()]
        for task in pending:
            task.cancel()
        if pending:
            async def _join() -> None:
                await asyncio.gather(*pending, return_exceptions=True)

            await self._await_shielded(_join())

    async def parallel(self, *args: Any, concurrency: Optional[Any] = None, fail_fast: bool = True, **kwargs: Any) -> list[Any]:
        """Run branches concurrently; results are in DECLARATION index order
        regardless of completion order (04 §7.1 R3/R4). With fail_fast
        (default) the first failure cancels siblings and the
        earliest-declared failure is raised after all branches settle;
        with ``fail_fast=False`` failed slots hold the exception object.
        Branches are zero-arg callables, ``fn(ctx)``, ``fn(index)``, or
        awaitables. ``concurrency`` caps in-flight branches."""
        if concurrency is None:
            concurrency = kwargs.get("concurrency_limit", kwargs.get("limit"))
        concurrency_int: Optional[int] = None
        if concurrency is not None:
            if isinstance(concurrency, bool) or not isinstance(concurrency, int) or concurrency < 1:
                raise AgentValidationError("parallel concurrency must be a positive integer")
            concurrency_int = concurrency
        fns = self._normalize_branch_fns(args)
        if not fns:
            return []
        tasks, _path = self._make_branch_tasks(fns, concurrency=concurrency_int)
        index_by_id = {id(t): i for i, t in enumerate(tasks)}
        results: dict[int, Any] = {}
        errors: dict[int, BaseException] = {}
        pending: set[asyncio.Task[Any]] = set(tasks)
        try:
            while pending:
                done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                for task in sorted(done, key=lambda t: index_by_id[id(t)]):
                    idx = index_by_id[id(task)]
                    if task.cancelled():
                        errors[idx] = asyncio.CancelledError()
                        continue
                    exc = task.exception()
                    if exc is not None:
                        errors[idx] = exc
                    else:
                        results[idx] = task.result()
                if errors and fail_fast and pending:
                    await self._join_cancelled(list(pending))
                    pending = set()
                    break
        except asyncio.CancelledError:
            await self._join_cancelled(tasks)
            raise
        if fail_fast and errors:
            raise errors[min(errors.keys())]
        return [errors[i] if i in errors else results.get(i) for i in range(len(tasks))]

    async def all(self, *args: Any, concurrency: Optional[Any] = None, **kwargs: Any) -> list[Any]:
        """All branches must succeed; results in declaration order."""
        result = await self.parallel(*args, concurrency=concurrency, fail_fast=True, **kwargs)
        return list(result)

    gather = all

    async def race(self, *args: Any, **kwargs: Any) -> Any:
        """First branch completion in history/completion order wins
        (success or error); losers are cancelled and joined."""
        fns = self._normalize_branch_fns(args)
        if not fns:
            raise AgentValidationError("ctx.race requires at least one branch")
        tasks, _path = self._make_branch_tasks(fns, concurrency=None)
        index_by_id = {id(t): i for i, t in enumerate(tasks)}
        try:
            done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        except asyncio.CancelledError:
            await self._join_cancelled(tasks)
            raise
        winner = min(done, key=lambda t: index_by_id[id(t)])
        await self._join_cancelled(list(pending))
        if winner.cancelled():
            raise asyncio.CancelledError()
        exc = winner.exception()
        if exc is not None:
            raise exc
        return winner.result()

    async def any(self, *args: Any, **kwargs: Any) -> Any:
        """First SUCCESSFUL branch wins; losers cancelled. If all fail,
        the earliest-declared failure is raised (04 OPEN-O11 rule)."""
        fns = self._normalize_branch_fns(args)
        if not fns:
            raise AgentValidationError("ctx.any requires at least one branch")
        tasks, _path = self._make_branch_tasks(fns, concurrency=None)
        index_by_id = {id(t): i for i, t in enumerate(tasks)}
        errors: dict[int, BaseException] = {}
        pending: set[asyncio.Task[Any]] = set(tasks)
        try:
            while pending:
                done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                successes = []
                for task in sorted(done, key=lambda t: index_by_id[id(t)]):
                    idx = index_by_id[id(task)]
                    if task.cancelled():
                        errors[idx] = asyncio.CancelledError()
                        continue
                    exc = task.exception()
                    if exc is None:
                        successes.append(task)
                    else:
                        errors[idx] = exc
                if successes:
                    winner = successes[0]
                    await self._join_cancelled(list(pending))
                    return winner.result()
        except asyncio.CancelledError:
            await self._join_cancelled(tasks)
            raise
        raise errors[min(errors.keys())]

    def scope(
        self,
        *,
        timeout: Any = None,
        timeout_ms: Any = None,
        budget: Any = None,
        budget_minor: Any = None,
        **kwargs: Any,
    ) -> _ScopeCM:
        """``async with ctx.scope(timeout=..., budget_minor=...)`` — no-orphan
        child boundary (asyncio.timeout + cancel tracked children on exit)."""
        timeout_value = timeout_ms if timeout_ms is not None else (timeout if timeout is not None else kwargs.get("timeoutMs"))
        timeout_seconds = _duration_seconds(timeout_value)
        budget_value: Optional[int] = None
        if budget_minor is not None:
            budget_value = budget_minor
        elif isinstance(budget, dict):
            amount = budget.get("amount_minor", budget.get("amountMinor", budget.get("amount")))
            budget_value = amount if isinstance(amount, int) and not isinstance(amount, bool) else None
        elif isinstance(budget, int) and not isinstance(budget, bool):
            budget_value = budget
        elif kwargs.get("budgetMinor") is not None:
            budget_value = kwargs.get("budgetMinor")
        if budget_value is not None and budget_value < 0:
            raise AgentValidationError("scope budget_minor must be non-negative")
        return _ScopeCM(self, timeout_seconds=timeout_seconds, budget_minor=budget_value)

    def shield(self, fn: Any = None, opts: Any = None, *, timeout: Any = None, timeout_ms: Any = None, **kwargs: Any) -> _ShieldCM:
        """``async with ctx.shield(timeout=...):`` or ``await ctx.shield(fn)``
        — cancellation-shielded bounded region (asyncio.shield + tracking)."""
        timeout_value = timeout_ms if timeout_ms is not None else timeout
        if timeout_value is None and isinstance(opts, dict):
            timeout_value = opts.get("timeout_ms", opts.get("timeout", opts.get("timeoutMs")))
        if timeout_value is None:
            timeout_value = kwargs.get("timeoutMs")
        timeout_seconds = _duration_seconds(timeout_value)
        return _ShieldCM(self, fn=fn, timeout_seconds=timeout_seconds)

    def _agent_ref_dict(self, ref: Any, kwargs: dict[str, Any]) -> dict[str, Any]:
        """Normalize an exact-pin agent ref from dict/object/kwargs forms."""
        data: dict[str, Any] = {}
        if isinstance(ref, dict):
            data = dict(ref)
        elif ref is not None:
            for attr in ("agent_id", "agentId", "agent_version", "agentVersion", "content_digest", "contentDigest"):
                val = getattr(ref, attr, None)
                if val is not None:
                    data[attr] = val
        for key in ("agent_id", "agentId", "agent_version", "agentVersion", "content_digest", "contentDigest", "versionRange", "version_range"):
            if key in kwargs:
                data[key] = kwargs.pop(key)
        agent_id = data.get("agent_id") or data.get("agentId")
        version = data.get("agent_version") or data.get("agentVersion")
        digest = data.get("content_digest") or data.get("contentDigest")
        # Selector form: resolve through declared children pins.
        if (not version or not digest) and isinstance(agent_id, str):
            declared = getattr(self._definition, "children", None) if self._definition is not None else None
            for child in declared or []:
                cand = self._agent_ref_dict(child, {}) if not isinstance(child, dict) or "agent_id" not in child else child
                if isinstance(cand, dict) and (cand.get("agent_id") or cand.get("agentId")) == agent_id and cand.get("content_digest"):
                    version = version or cand.get("agent_version") or cand.get("agentVersion")
                    digest = digest or cand.get("content_digest") or cand.get("contentDigest")
                    break
        if not isinstance(agent_id, str) or not agent_id or not isinstance(version, str) or not version or not isinstance(digest, str) or not digest:
            raise AgentValidationError(
                "agent ref requires an exact pin {agent_id, agent_version, content_digest}",
                subcode="unpinned_agent_ref",
            )
        return {"agent_id": agent_id, "agent_version": version, "content_digest": digest}

    def _assert_child_declared(self, refd: dict[str, Any]) -> None:
        declared = getattr(self._definition, "children", None) if self._definition is not None else None
        if declared is None:
            return
        for child in declared:
            try:
                cand = self._agent_ref_dict(child, {})
            except Exception:
                continue
            if cand == refd:
                return
        raise PermissionDeniedError(
            "child agent ref is not declared by this agent definition",
            subcode="child_not_declared",
        )

    async def spawn_child(
        self, ref: Any = None, input: Any = None, *, budget: Any = None, budget_minor: Any = None,
        scopes: Any = None, timeout_ms: Any = None, timeout: Any = None, **kwargs: Any,
    ) -> ChildRef:
        """Spawn an attenuated child run (exact pin required, M5)."""
        refd = self._agent_ref_dict(ref, kwargs)
        self._assert_child_declared(refd)
        payload = _wire_json(input if input is not None else kwargs.pop("input", {}))
        params: dict[str, Any] = {
            "agent_ref": refd,
            "agent_id": refd["agent_id"],
            "agent_version": refd["agent_version"],
            "content_digest": refd["content_digest"],
            "input": payload,
        }
        cap = budget_minor
        if cap is None and isinstance(budget, dict):
            cap = budget.get("amountMinor", budget.get("amount_minor"))
        if cap is None and isinstance(budget, int) and not isinstance(budget, bool):
            cap = budget
        if cap is not None:
            params["budget_cap_minor"] = int(cap)
        if scopes is not None:
            params["scopes"] = list(scopes)
        tms = timeout_ms if timeout_ms is not None else _duration_ms(timeout)
        if tms is not None:
            params["timeout_ms"] = tms
        step_path = self.current_step_path()
        labels = _validate_security_labels(_branded_labels(payload))
        key = fingerprint_command("run.spawn_child", step_path, {"agent_ref": refd, "input": payload})
        result = await self._wire_request("run.spawn_child", params, idempotency_key=key, step_path=step_path, labels=labels)
        child_id = result.get("child_run_id") or result.get("run_id") if isinstance(result, dict) else None
        if not isinstance(child_id, str) or not child_id:
            raise AgentStoreError("run.spawn_child response carried no child_run_id", code="protocol_error", subcode="missing_child_run_id")
        return ChildRef(self, child_id)

    async def call_agent(
        self, ref: Any = None, input: Any = None, *, budget: Any = None, budget_minor: Any = None,
        scopes: Any = None, timeout_ms: Any = None, timeout: Any = None, **kwargs: Any,
    ) -> Any:
        """Call a published agent by exact pin (composable gating is host-side)."""
        refd = self._agent_ref_dict(ref, kwargs)
        self._assert_child_declared(refd)
        payload = _wire_json(input if input is not None else kwargs.pop("input", {}))
        params: dict[str, Any] = {
            "agent_ref": refd,
            "agent_id": refd["agent_id"],
            "agent_version": refd["agent_version"],
            "content_digest": refd["content_digest"],
            "input": payload,
        }
        cap = budget_minor
        if cap is None and isinstance(budget, dict):
            cap = budget.get("amountMinor", budget.get("amount_minor"))
        if cap is None and isinstance(budget, int) and not isinstance(budget, bool):
            cap = budget
        if cap is not None:
            params["budget_cap_minor"] = int(cap)
        if scopes is not None:
            params["scopes"] = list(scopes)
        tms = timeout_ms if timeout_ms is not None else _duration_ms(timeout)
        if tms is not None:
            params["timeout_ms"] = tms
        step_path = self.current_step_path()
        labels = _validate_security_labels(_branded_labels(payload))
        key = fingerprint_command("agent.call", step_path, {"agent_ref": refd, "input": payload})
        result = await self._wire_request("agent.call", params, idempotency_key=key, step_path=step_path, labels=labels)
        if isinstance(result, dict) and "output" in result:
            return result["output"]
        return result

    spawnChild = spawn_child
    callAgent = call_agent

    # -- checkpoint mode + segment rollover (04 §2.2/§8, 03 R-6) ----------
    async def checkpoint(self, state: Any = None, **kwargs: Any) -> Any:
        """Durable checkpoint boundary (checkpoint mode only).

        On resume, the first checkpoint call returns the resumed state
        without a wire call (the boundary was already durable); live
        calls emit ``checkpoint.save``. Without a client in standalone
        mode the state is recorded locally only (not durable).
        """
        if self._execution_mode != "checkpoint":
            raise PermissionDeniedError(
                "ctx.checkpoint requires checkpoint execution mode",
                details={"subcode": "checkpoint_mode_required", "execution_mode": self._execution_mode},
            )
        value = kwargs.get("payload", state)
        json_value = to_json_value(value)
        path = self._next_path("checkpoint")
        counter = self._counter_of(path)
        entry: Optional[dict[str, Any]] = self._checkpoints_by_path.get(path)
        if entry is None and counter < len(self._checkpoints_list):
            entry = self._checkpoints_list[counter]
        if entry is not None:
            self._advance_anchor(parse_anchor_value(entry.get("recorded_at") or entry.get("event_time")))
            restored: Any = entry.get("state", entry.get("payload", entry.get("value")))
            if isinstance(entry.get("result"), (dict, list)) and restored is None:
                restored = entry["result"]
            self._last_checkpoint = copy.deepcopy(restored if restored is not None else json_value)
            return copy.deepcopy(restored if restored is not None else json_value)
        if self._resumed_checkpoint is not _MISSING_RESULT and not self._checkpoint_resumed_consumed:
            self._checkpoint_resumed_consumed = True
            self._last_checkpoint = copy.deepcopy(self._resumed_checkpoint)
            return copy.deepcopy(self._resumed_checkpoint)
        if self._client is not None:
            params: dict[str, Any] = {"payload": json_value, "state": json_value, "format_version": 1}
            result = await self._wire_request(
                "checkpoint.save", params,
                idempotency_key=fingerprint_command("checkpoint.save", path, {"payload": json_value}),
                step_path=path,
            )
            if isinstance(result, dict) and ("payload" in result or "state" in result):
                returned = result.get("payload", result.get("state"))
                self._last_checkpoint = copy.deepcopy(returned)
                return copy.deepcopy(returned)
        self._last_checkpoint = copy.deepcopy(json_value)
        return copy.deepcopy(json_value)

    async def continue_as_new(self, state: Any = None, **kwargs: Any) -> Any:
        """Atomically close this segment (04 §8.2/§15.3, 03 R-6). Never
        returns: raises :class:`ContinueAsNewSignal` after the
        ``run.continue_as_new`` ack. Callable only at command boundaries
        (no in-flight step/scope). ``carry_memory``/``carry_budget``
        default False and travel as ``carry:{memory,budget}``."""
        if self._step_stack:
            raise AgentValidationError(
                "continue_as_new is callable only at command boundaries (inside a step)",
                details={"step_path": self.current_step_path()},
            )
        if self._scope_stack:
            raise AgentValidationError("continue_as_new is callable only at command boundaries (inside a scope)")
        carry_candidate: Any = kwargs.get("carry")
        carry_raw: dict[str, Any] = carry_candidate if isinstance(carry_candidate, dict) else {}
        carry_memory = bool(kwargs.get("carry_memory", kwargs.get("carryMemory", carry_raw.get("memory", False))))
        carry_budget = bool(kwargs.get("carry_budget", kwargs.get("carryBudget", carry_raw.get("budget", False))))
        value = state if state is not None else kwargs.get("input", kwargs.get("state"))
        json_value = to_json_value(value) if value is not None else {}
        path = self._next_path("continue_as_new")
        counter = self._counter_of(path)
        if counter < len(self._continues_list):
            entry = self._continues_list[counter]
            replay_new_run_id: Optional[str] = entry.get("new_run_id") if isinstance(entry.get("new_run_id"), str) else None
            raise ContinueAsNewSignal(json_value, new_run_id=replay_new_run_id, carry_memory=carry_memory, carry_budget=carry_budget, raw=dict(entry))
        new_run_id: Optional[str] = None
        if self._client is not None:
            params: dict[str, Any] = {
                "state": json_value,
                "input": json_value,
                "carry": {"memory": carry_memory, "budget": carry_budget},
            }
            result = await self._wire_request(
                "run.continue_as_new", params,
                idempotency_key=fingerprint_command("run.continue_as_new", path, {"state": json_value, "carry": params["carry"]}),
                step_path=path,
            )
            if isinstance(result, dict) and isinstance(result.get("new_run_id"), str):
                new_run_id = str(result["new_run_id"])
        raise ContinueAsNewSignal(
            json_value, new_run_id=new_run_id,
            carry_memory=carry_memory, carry_budget=carry_budget,
        )

    continueAsNew = continue_as_new


class _StatusHandle:
    """ctx.status(...) / ctx.status.set({...}) — advisory narration (R-17)."""

    def __init__(self, ctx: AgentContext) -> None:
        self._ctx = ctx

    def _send(self, payload: Any, kwargs: dict[str, Any]) -> None:
        text = ""
        if isinstance(payload, str):
            text = payload
        elif isinstance(payload, dict):
            title = str(payload.get("title") or payload.get("status") or "")
            detail = payload.get("detail")
            text = f"{title}: {detail}" if detail else title
        if kwargs:
            title = str(kwargs.get("title") or text)
            detail = kwargs.get("detail")
            text = f"{title}: {detail}" if detail else title
        self._ctx._schedule_notify("status.set", {"status": text})

    def __call__(self, payload: Any = None, **kwargs: Any) -> None:
        self._send(payload, kwargs)

    def set(self, payload: Any = None, **kwargs: Any) -> None:
        self._send(payload, kwargs)


class _MetricsHandle:
    """ctx.metrics.emit(name, value, labels=...) — never throws."""

    def __init__(self, ctx: AgentContext) -> None:
        self._ctx = ctx

    def emit(self, name: str, value: Any, **kwargs: Any) -> None:
        params: dict[str, Any] = {"name": str(name), "value": float(value)}
        labels = kwargs.get("labels") or kwargs.get("dimensions")
        if isinstance(labels, dict):
            params["dimensions"] = {str(k): str(v) for k, v in labels.items()}
        self._ctx._schedule_notify("metric", params)
