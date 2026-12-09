"""Deterministic PRNG/UUID mirror (ADR-0016 counter-mode HMAC-SHA256 lite).

Mirrors packages/arp-spec/src/prng.ts bit-for-bit:
- one shared counter ``seq`` per instance, starting at 1, incremented once
  per draw across ALL draw kinds (float/int/int64/uuid);
- float/int draws: HMAC-SHA256(key = utf8("arp-prng-v1") || utf8(run_id)
  || uint64be(seq), msg = utf8("block") || uint32be(0)), uint64 = first
  8 bytes big-endian; ``next_float() = uint64 / 2**64`` (Python ``int/int``
  true division is correctly rounded, matching JS ``Number(bigint)/2**64``
  bit-for-bit — asserted against arp-spec vectors in tests);
- ``next_int(n) = uint64 mod n`` (modulo bias accepted per ADR-0016);
  Python ints take the TS bigint branch range ``1 <= n <= 2**64``;
- ``next_uuid()``: sha256(utf8("arp-uuid-v1") || utf8(run_id) ||
  uint64be(seq)), first 16 bytes, version nibble 5, variant bits 10;
- validation failures raise BEFORE consuming a seq.
"""

from __future__ import annotations

import hashlib
import hmac
import struct
from typing import cast

__all__ = ["DetRandom", "create_det_random", "createDetRandom"]

_MAX_UINT64_SEQ = (1 << 64) - 1
_MAX_INT_EXCLUSIVE = 1 << 64


class DetRandom:
    """Deterministic random source for one run (shared seq counter)."""

    __slots__ = ("_run_id_bytes", "_seq")

    def __init__(self, run_id: str) -> None:
        if not isinstance(run_id, str):
            raise TypeError("create_det_random: run_id must be a non-empty string")
        if not run_id:
            raise ValueError("create_det_random: run_id must be a non-empty string")
        self._run_id_bytes = run_id.encode("utf-8")
        self._seq = 0

    @property
    def seq(self) -> int:
        """Number of draws consumed so far (next draw uses seq+1)."""
        return self._seq

    def _take_seq(self) -> int:
        nxt = self._seq + 1
        if nxt > _MAX_UINT64_SEQ:
            raise OverflowError("create_det_random: seq counter exhausted (2^64 draws)")
        self._seq = nxt
        return nxt

    def _draw_uint64(self, for_seq: int) -> int:
        seed_material = (
            b"arp-prng-v1" + self._run_id_bytes + struct.pack(">Q", for_seq)
        )
        block0 = hmac.new(
            seed_material, b"block" + struct.pack(">I", 0), hashlib.sha256
        ).digest()
        return cast(int, struct.unpack(">Q", block0[:8])[0])

    def next_float(self) -> float:
        """Double in [0, 1): uint64be(block0[0..8]) / 2**64 for the next seq."""
        value = self._draw_uint64(self._take_seq())
        return value / 2**64

    def next_int64(self) -> int:
        """Raw uint64 draw for the next seq."""
        return self._draw_uint64(self._take_seq())

    def next_int(self, max_exclusive: int) -> int:
        """Integer in [0, max_exclusive). Validates before consuming seq."""
        if isinstance(max_exclusive, bool) or not isinstance(max_exclusive, int):
            raise TypeError(
                f"next_int: max_exclusive must be an int, got {type(max_exclusive).__name__}"
            )
        if max_exclusive < 1 or max_exclusive > _MAX_INT_EXCLUSIVE:
            raise ValueError(
                f"next_int: max_exclusive must satisfy 1 <= n <= 2^64, got {max_exclusive}"
            )
        value = self._draw_uint64(self._take_seq())
        return value % max_exclusive

    def next_uuid(self) -> str:
        """Deterministic UUIDv5-shaped string for the next seq."""
        for_seq = self._take_seq()
        digest = hashlib.sha256(
            b"arp-uuid-v1" + self._run_id_bytes + struct.pack(">Q", for_seq)
        ).digest()
        raw = bytearray(digest[:16])
        raw[6] = (raw[6] & 0x0F) | 0x50
        raw[8] = (raw[8] & 0x3F) | 0x80
        hex_str = raw.hex()
        return (
            f"{hex_str[0:8]}-{hex_str[8:12]}-{hex_str[12:16]}"
            f"-{hex_str[16:20]}-{hex_str[20:32]}"
        )

    # CamelCase aliases mirroring the TS DetRandom interface names.
    nextFloat = next_float
    nextInt64 = next_int64
    nextInt = next_int
    nextUuid = next_uuid


def create_det_random(run_id: str) -> DetRandom:
    """Create the deterministic random source for ``run_id`` (UTF-8 verbatim)."""
    return DetRandom(run_id)


createDetRandom = create_det_random
