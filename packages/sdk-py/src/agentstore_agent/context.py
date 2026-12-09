"""AgentContext: the only capability handle passed to ``run(ctx)`` (05).

M2 stdlib-only shape (ADR-0016, pydantic deferred): ``ctx.input`` is a
plain JSON dict, or a dataclass instance when a dataclass/generated
model class is declared, or the result of a duck-typed
``model_validate``/``validate_python`` when the caller supplies such a
model object. ``ctx.now()`` returns an aware-UTC ``datetime`` anchored
to the run.start anchor (App.C asymmetry vs TS epoch-ms). Randomness
comes only from :mod:`agentstore_agent.prng`. Approval, signals,
timers, memory, artifacts and the other M3+ surfaces are typed
``UnsupportedError`` stubs — honest, never silently fabricated.
"""

from __future__ import annotations

import asyncio
import copy
import dataclasses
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
    IdempotencyKeyRequiredError,
    ModelOutputInvalidError,
    ModelTierNotDeclaredError,
    ProtocolError,
    StepFailedError,
    StepTimeoutError,
    ToolNotDeclaredError,
    UnsupportedError,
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
        "(Python M2, stdlib-only); planned for M3+"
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


class _ApprovalHandle(_StubAsync):
    _what = "ctx.approval.request"

    async def request(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.approval.request")


class _SignalHandle(_StubAsync):
    _what = "ctx.signal"

    async def send(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.signal.send")

    async def wait_for(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.signal.wait_for")

    waitFor = wait_for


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


class _StubAsyncCM:
    def __init__(self, what: str) -> None:
        self._what = what

    async def __aenter__(self) -> Any:
        raise _unsupported(self._what)

    async def __aexit__(self, *exc: Any) -> Any:
        return False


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
        self.approval = _ApprovalHandle()
        self.signal = _SignalHandle()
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
        for candidate in (step_path, f"{name}#{counter}", name):
            if candidate in self._step_cache:
                self._advance_anchor(self._step_cache_times.get(candidate))
                return copy.deepcopy(self._step_cache[candidate])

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

    # -- M3+ stubs --------------------------------------------------------------
    async def request_input(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.request_input")

    async def sleep(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.sleep (timer)")

    async def sleep_until(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.sleep_until (timer)")

    sleepUntil = sleep_until

    async def wait_for(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.wait_for")

    async def saga(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.saga")

    async def parallel(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.parallel")

    def scope(self, *args: Any, **kwargs: Any) -> _StubAsyncCM:
        return _StubAsyncCM("ctx.scope")

    def shield(self, *args: Any, **kwargs: Any) -> _StubAsyncCM:
        return _StubAsyncCM("ctx.shield")

    async def spawn_child(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.spawn_child")

    async def call_agent(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.call_agent")

    spawnChild = spawn_child
    callAgent = call_agent

    async def checkpoint(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.checkpoint")

    async def continue_as_new(self, *args: Any, **kwargs: Any) -> Any:
        raise _unsupported("ctx.continue_as_new")

    continueAsNew = continue_as_new

    def patched(self, marker_id: str) -> bool:
        """True when the host deployed this patch id for the pinned version."""
        return marker_id in self.meta.patched_set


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
