"""Length-prefixed framing (03 section 6.2.1).

Wire format: 4-byte unsigned big-endian length N, then N bytes of one
UTF-8 JSON value. Bodies are canonical JSON (ADR-0016 via
:mod:`agentstore_agent.canonical`), matching the TS simulator framing.
Zero-length frames are rejected; a receiver reading a prefix over the
bound MUST NOT read/allocate the claimed body. A desynchronized stream
is dead: after any error the decoder refuses further input.
"""

from __future__ import annotations

import json
import struct
from typing import Any

from .canonical import canonicalize
from .errors import InvalidArgumentError, ProtocolError

__all__ = [
    "DEFAULT_MAX_FRAME_BYTES",
    "FrameError",
    "FrameTooLargeError",
    "InvalidFrameError",
    "TruncatedFrameError",
    "encode_frame",
    "encode_frame_bytes",
    "oversize_header",
    "FrameDecoder",
    "decode_frames",
    "decode_frame",
]

# Matches the TS simulator default; normative pre-negotiation default is
# OPEN-01 (unresolved, documented in 03 section 6.2.1(4)).
DEFAULT_MAX_FRAME_BYTES = 1048576


class FrameError(ProtocolError):
    """Base for framing-layer failures (ARP code protocol_error)."""

    sdk_code = "PROTOCOL_ERROR"


class FrameTooLargeError(InvalidArgumentError):
    """Frame body length exceeds max_frame_bytes (invalid_argument)."""

    sdk_code = "FRAME_TOO_LARGE"


class InvalidFrameError(FrameError):
    sdk_code = "INVALID_FRAME"


class TruncatedFrameError(FrameError):
    sdk_code = "TRUNCATED_FRAME"


def encode_frame_bytes(body: bytes, max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES) -> bytes:
    """Encode raw body bytes (hostile/test construction)."""
    if len(body) == 0:
        raise InvalidFrameError("zero-length frame rejected")
    if len(body) > max_frame_bytes:
        raise FrameTooLargeError(
            f"frame body {len(body)} bytes exceeds max_frame_bytes {max_frame_bytes}"
        )
    return struct.pack(">I", len(body)) + body


def encode_frame(value: Any, max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES) -> bytes:
    """Encode one value as a canonical-JSON framed buffer."""
    body = canonicalize(value).encode("utf-8")
    return encode_frame_bytes(body, max_frame_bytes)


def oversize_header(claimed_bytes: int) -> bytes:
    """Length-prefix-only hostile header claiming claimed_bytes (no body)."""
    return struct.pack(">I", claimed_bytes & 0xFFFFFFFF)


class FrameDecoder:
    """Chunked-stream decoder tolerant of split/coalesced frames."""

    def __init__(self, max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES) -> None:
        if not isinstance(max_frame_bytes, int) or isinstance(max_frame_bytes, bool) or max_frame_bytes < 1:
            raise ValueError(
                f"FrameDecoder: max_frame_bytes must be a positive integer, got {max_frame_bytes!r}"
            )
        self.max_frame_bytes = max_frame_bytes
        self._buffer = bytearray()
        self._dead = False

    @property
    def has_partial(self) -> bool:
        return len(self._buffer) > 0

    @property
    def is_dead(self) -> bool:
        return self._dead

    def push(self, chunk: bytes) -> list[Any]:
        if self._dead:
            raise InvalidFrameError("frame decoder is dead after a prior framing error")
        try:
            self._buffer.extend(chunk)
            out: list[Any] = []
            while True:
                if len(self._buffer) < 4:
                    break
                (length,) = struct.unpack_from(">I", self._buffer, 0)
                if length == 0:
                    raise InvalidFrameError("zero-length frame rejected")
                if length > self.max_frame_bytes:
                    # Do not attempt to read or allocate the claimed body.
                    raise FrameTooLargeError(
                        f"frame length {length} exceeds max_frame_bytes {self.max_frame_bytes}"
                    )
                if len(self._buffer) < 4 + length:
                    break
                body = bytes(self._buffer[4 : 4 + length])
                del self._buffer[: 4 + length]
                try:
                    text = body.decode("utf-8", "strict")
                except UnicodeDecodeError as exc:
                    raise InvalidFrameError("frame body is not valid UTF-8") from exc
                try:
                    out.append(json.loads(text))
                except json.JSONDecodeError as exc:
                    raise InvalidFrameError("frame body is not valid JSON") from exc
            return out
        except Exception:
            self._dead = True
            self._buffer = bytearray()
            raise

    def finish(self) -> None:
        if self._dead:
            raise InvalidFrameError("frame decoder is dead after a prior framing error")
        if self._buffer:
            self._dead = True
            pending = len(self._buffer)
            self._buffer = bytearray()
            raise TruncatedFrameError(
                f"truncated stream: {pending} byte(s) of an incomplete frame remain"
            )


def decode_frames(
    data: bytes, max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES
) -> list[Any]:
    """Decode a complete buffer of coalesced frames; throws on truncation."""
    decoder = FrameDecoder(max_frame_bytes)
    out = decoder.push(data)
    decoder.finish()
    return out


def decode_frame(data: bytes, max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES) -> Any:
    """Decode exactly one frame from a complete buffer."""
    values = decode_frames(data, max_frame_bytes)
    if len(values) != 1:
        raise InvalidFrameError(f"expected exactly one frame, decoded {len(values)}")
    return values[0]
