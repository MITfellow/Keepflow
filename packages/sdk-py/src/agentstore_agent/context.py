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
Memory/artifacts/secrets/children-spawn remain typed stubs (M4+).
"""

from __future__ import annotations

import asyncio
import copy
import dataclasses
from collections import deque
import inspect
import json
import re
import sys
import typing
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from enum import Enum
from typing import Any, AsyncIterator, Optional
from uuid import UUID

from .canonical import canonicalize, fingerprint_command
from .errors import (
    AgentStoreError,
    AgentValidationError,
    ApprovalDeniedError,
    ApprovalExpiredError,
    ApprovalTimeoutError,
    ChildAgentFailedError,
    IdempotencyKeyRequiredError,
    ModelOutputInvalidError,
    ModelTierNotDeclaredError,
    PermissionDeniedError,
    ProtocolError,
    SagaIncompleteError,
    StepFailedError,
    StepTimeoutError,
    ToolNotDeclaredError,
    UnsupportedError,
    WaitTimeoutError,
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
]

TIER_ALIASES = {"fast": "fast-small", "reasoning": "deep-reasoning"}


def _unsupported(what: str) -> UnsupportedError:
    return UnsupportedError(
        f"{what} is not implemented in agentstore-agent 0.1.0 "
        "(Python SDK, stdlib-only)"
    )


# ---------------------------------------------------------------------------
# JSON conversion / schema helpers (stdlib only)
# ---------------------------------------------------------------------------


def to_json_value(value: Any, path: str = "$") -> Any:
    """Convert a Python value to a strict JSON value or raise."""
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
        }
    model_dump = getattr(value, "model_dump", None)
    if callable(model_dump):
        return to_json_value(model_dump(), path)
    raise AgentValidationError(
        f"{path}: {type(value).__name__} is not a JSON value "
        "(use dict/list/primitives or a dataclass)"
    )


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
        payload_json = to_json_value(payload)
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
        result = await ctx._client.request(
            "tool.call",
            params,
            idempotency_key=wire_key,
            step_path=step_path,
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
        out: list[dict[str, Any]] = []
        if messages is not None:
            for item in messages:
                if isinstance(item, str):
                    out.append({"role": "user", "content": item})
                elif isinstance(item, dict):
                    out.append({"role": str(item.get("role") or "user"), "content": item.get("content", "")})
                else:
                    out.append({"role": "user", "content": str(item)})
            return out
        if prompt is not None:
            return [{"role": "user", "content": prompt}]
        return []

    async def _wire_generate(
        self, *, tier: str, model: Optional[str], msgs: list[dict[str, Any]],
        extra: Optional[dict[str, Any]] = None,
    ) -> Any:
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


class _MemoryNamespaceHandle(_StubAsync):
    def __init__(self, namespace: str) -> None:
        self.namespace = namespace
        self._what = f"ctx.memory.{namespace}"

    async def get(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported(f"ctx.memory.{self.namespace}.get")

    async def put(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported(f"ctx.memory.{self.namespace}.put")

    async def cas(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported(f"ctx.memory.{self.namespace}.cas")

    async def delete(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported(f"ctx.memory.{self.namespace}.delete")

    async def list(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported(f"ctx.memory.{self.namespace}.list")

    async def query(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported(f"ctx.memory.{self.namespace}.query")


class _MemoryHandle:
    def __init__(self) -> None:
        self.run = _MemoryNamespaceHandle("run")
        self.session = _MemoryNamespaceHandle("session")
        self.user = _MemoryNamespaceHandle("user")
        self.agent = _MemoryNamespaceHandle("agent")
        self.team = _MemoryNamespaceHandle("team")


class _ArtifactsHandle(_StubAsync):
    _what = "ctx.artifacts"

    async def put(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.artifacts.put")

    async def get(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.artifacts.get")

    async def get_stream(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.artifacts.get_stream")

    getStream = get_stream

    async def get_range(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.artifacts.get_range")

    getRange = get_range

    async def list(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.artifacts.list")

    async def delete(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.artifacts.delete")

    async def ref(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.artifacts.ref")


class _SecretsHandle(_StubAsync):
    _what = "ctx.secrets.get"

    async def get(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.secrets.get")


class _BudgetHandle(_StubAsync):
    _what = "ctx.budget"

    async def reserve(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.budget.reserve")

    @property
    def remaining(self) -> Any:
        raise _unsupported("ctx.budget.remaining")


class _UiHandle:
    def publish(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.ui.publish")

    def progress(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.ui.progress")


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

        self.tools = _ToolsHandle(self)
        self.model = _ModelHandle(self)
        self.approval = _ApprovalHandle(self)
        self.signal = _SignalHandle(self)
        self.saga = _SagaHandle(self)
        self.memory = _MemoryHandle()
        self.artifacts = _ArtifactsHandle()
        self.secrets = _SecretsHandle()
        self.budget = _BudgetHandle()
        self.ui = _UiHandle()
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
        params: dict[str, Any] = {"level": level, "message": str(message)}
        merged = dict(fields or {})
        merged.update(kwargs)
        if merged:
            try:
                params["fields"] = to_json_value(merged)
            except AgentValidationError:
                return
        self._schedule_notify("log", params)

    async def notify(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.notify")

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
        converted = convert_value(value, self._output_model) if self._output_model is not None else value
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

    async def _wire_request(
        self,
        method: str,
        params: dict[str, Any],
        *,
        idempotency_key: Optional[str] = None,
        step_path: str = "",
    ) -> Any:
        if self._client is None:
            raise _unsupported(f"{method} without a connected host client")
        if not self._flushing_patches:
            await self._flush_patch_markers()
        return await self._client.request(
            method, params, idempotency_key=idempotency_key, step_path=step_path
        )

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

    async def spawn_child(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.spawn_child (child spawn is M4; await via ctx.child is M3)")

    async def call_agent(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.call_agent (child spawn is M4)")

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
