"""RFC 8785 JCS canonicalization mirror (ADR-0016).

Mirrors packages/arp-spec/src/canonical.ts exactly:
- object keys sorted by UTF-16 code units, minimal separators;
- strings minimally escaped (only ``"``, ``\\`` and controls < U+0020,
  short escapes \\b \\f \\n \\r \\t, otherwise \\u00xx lowercase hex);
- numbers per ECMA-262 ``Number::toString`` (shortest round-trip);
  ``-0`` -> ``0``; integers beyond +/-2**53-1 are rendered from their
  double value (never from a decimal literal), matching the JS side
  where JSON numbers are doubles;
- rejects non-finite numbers, bytes, sets, arbitrary objects, circular
  structures, non-string dict keys and unpaired surrogates.

Python ``repr(float)`` also produces shortest round-trip digits, so the
ECMA formatter below re-renders those digits/exponent into the exact
ECMA layout (Python differs on exponent thresholds and zero padding).
"""

from __future__ import annotations

import hashlib
import math
from decimal import Decimal
from typing import Any

__all__ = ["canonicalize", "canonical_bytes", "sha256_hex", "fingerprint_command"]

_MAX_SAFE_INT = 2**53 - 1

_SHORT_ESCAPES = {0x08: "\\b", 0x09: "\\t", 0x0A: "\\n", 0x0C: "\\f", 0x0D: "\\r"}


def _escape_string(value: str) -> str:
    out = ['"']
    for ch in value:
        code = ord(ch)
        # Python strings are code-point sequences: any surrogate code
        # point present is unpaired (astral chars are single code
        # points > 0xFFFF), and has no valid UTF-8 wire encoding.
        if 0xD800 <= code <= 0xDFFF:
            raise TypeError(
                "canonicalize: string contains an unpaired surrogate "
                "(invalid UTF-8 on the wire)"
            )
        if code == 0x22:
            out.append('\\"')
        elif code == 0x5C:
            out.append("\\\\")
        elif code < 0x20:
            short = _SHORT_ESCAPES.get(code)
            out.append(short if short is not None else f"\\u{code:04x}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _format_float(value: float) -> str:
    if not math.isfinite(value):
        raise TypeError(f"canonicalize: non-finite number ({value!r}) is not a JSON value")
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    dec = Decimal(repr(abs(value)))
    _sign, digits_tuple, exponent_raw = dec.as_tuple()
    # Finite non-zero decimals always have an int exponent (the str
    # cases in Decimal's type are for inf/nan, rejected above).
    exponent = int(exponent_raw)
    digits = list(digits_tuple)
    # Strip trailing zeros: ECMA chooses minimal k (e.g. 1.0 -> "1").
    while len(digits) > 1 and digits[-1] == 0:
        digits.pop()
        exponent += 1
    digit_str = "".join(str(d) for d in digits)
    k = len(digit_str)
    n = k + exponent  # decimal point sits after n digits
    if k <= n <= 21:
        body = digit_str + "0" * (n - k)
    elif 0 < n <= 21:
        body = digit_str[:n] + "." + digit_str[n:]
    elif -6 < n <= 0:
        body = "0." + "0" * (-n) + digit_str
    else:
        exp = n - 1
        exp_str = f"+{exp}" if exp >= 0 else f"{exp}"
        if k == 1:
            body = f"{digit_str}e{exp_str}"
        else:
            body = f"{digit_str[0]}.{digit_str[1:]}e{exp_str}"
    return sign + body


def _format_number(value: Any) -> str:
    if isinstance(value, bool):
        raise TypeError("canonicalize: bool is not a number")
    if isinstance(value, int):
        if -_MAX_SAFE_INT <= value <= _MAX_SAFE_INT:
            return str(value)
        # Beyond the safe-double range the JS side only ever sees the
        # double value; mirror that rendering (ADR-0016).
        return _format_float(float(value))
    if isinstance(value, float):
        return _format_float(value)
    raise TypeError(f"canonicalize: unsupported number type {type(value).__name__}")


def _utf16_key(key: str) -> bytes:
    # UTF-16BE byte order == code-unit order. Lone surrogates were
    # already rejected by _escape_string before sorting matters, but
    # sort before escaping, so use surrogatepass defensively.
    return key.encode("utf-16-be", "surrogatepass")


def _canonicalize_value(value: Any, ancestors: set[int]) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return _escape_string(value)
    if isinstance(value, (int, float)):
        return _format_number(value)
    if isinstance(value, (list, tuple)):
        ident = id(value)
        if ident in ancestors:
            raise TypeError("canonicalize: circular structure is not a JSON value")
        ancestors.add(ident)
        try:
            parts = [_canonicalize_value(item, ancestors) for item in value]
            return "[" + ",".join(parts) + "]"
        finally:
            ancestors.discard(ident)
    if isinstance(value, dict):
        ident = id(value)
        if ident in ancestors:
            raise TypeError("canonicalize: circular structure is not a JSON value")
        for key in value.keys():
            if not isinstance(key, str):
                raise TypeError("canonicalize: object keys must be strings")
        ancestors.add(ident)
        try:
            keys = sorted(value.keys(), key=_utf16_key)
            parts = [
                f"{_escape_string(key)}:{_canonicalize_value(value[key], ancestors)}"
                for key in keys
            ]
            return "{" + ",".join(parts) + "}"
        finally:
            ancestors.discard(ident)
    raise TypeError(
        f"canonicalize: {type(value).__name__} is not a JSON value; "
        "use a plain dict, list/tuple, or primitive"
    )


def canonicalize(value: Any) -> str:
    """Canonicalize a JSON value per RFC 8785 / ADR-0016 (see module doc)."""
    return _canonicalize_value(value, set())


def canonical_bytes(value: Any) -> bytes:
    """UTF-8 bytes of canonicalize(value) — the bytes fingerprinting hashes."""
    return canonicalize(value).encode("utf-8")


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


_MISSING: Any = object()


def fingerprint_command(
    type: str, step_path: str, target: Any = _MISSING
) -> str:
    """sha256(canonical_bytes({type, step_path, target})) as lowercase hex.

    ``target`` is required (pass None for an explicit empty target;
    absent stays absent in the canonical form, so omission is rejected
    rather than silently normalized).
    """
    if not isinstance(type, str) or not type:
        raise TypeError("fingerprintCommand: type must be a non-empty string")
    if not isinstance(step_path, str):
        raise TypeError("fingerprintCommand: step_path must be a string")
    if target is _MISSING:
        raise TypeError(
            "fingerprintCommand: target is required (use None for an explicit "
            "empty target; absent stays absent in canonical form)"
        )
    return sha256_hex(
        canonical_bytes({"type": type, "step_path": step_path, "target": target})
    )
