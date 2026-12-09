"""Framing tests: split/coalesced frames, oversize, truncation (03 6.2.1)."""

from __future__ import annotations

import struct
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from agentstore_agent.framing import (
    FrameDecoder,
    FrameTooLargeError,
    InvalidFrameError,
    TruncatedFrameError,
    decode_frame,
    decode_frames,
    encode_frame,
    oversize_header,
)
from agentstore_agent.canonical import canonicalize


class FramingTests(unittest.TestCase):
    def test_encode_exact_bytes(self) -> None:
        value = {"b": 1, "a": "x"}
        body = canonicalize(value).encode("utf-8")
        expected = struct.pack(">I", len(body)) + body
        self.assertEqual(encode_frame(value), expected)

    def test_roundtrip(self) -> None:
        value = {"jsonrpc": "2.0", "method": "ping", "params": {}, "meta": {"seq": 1}}
        self.assertEqual(decode_frame(encode_frame(value)), value)

    def test_split_at_every_boundary(self) -> None:
        value = {"text": "café 🚀", "n": [1, 2.5, True, None]}
        wire = encode_frame(value)
        for cut in range(len(wire) + 1):
            decoder = FrameDecoder()
            out = decoder.push(wire[:cut])
            if cut < len(wire):
                self.assertEqual(out, [], f"cut={cut}")
            out += decoder.push(wire[cut:])
            decoder.finish()
            self.assertEqual(out, [value], f"cut={cut}")

    def test_coalesced_frames(self) -> None:
        first = {"a": 1}
        second = {"b": [1, 2, 3]}
        wire = encode_frame(first) + encode_frame(second)
        self.assertEqual(decode_frames(wire), [first, second])
        decoder = FrameDecoder()
        self.assertEqual(decoder.push(wire), [first, second])
        decoder.finish()

    def test_split_inside_prefix(self) -> None:
        wire = encode_frame({"x": "y"})
        decoder = FrameDecoder()
        self.assertEqual(decoder.push(wire[:2]), [])
        self.assertEqual(decoder.push(wire[2:]), [{"x": "y"}])

    def test_oversize_header_rejected_without_body(self) -> None:
        decoder = FrameDecoder(max_frame_bytes=16)
        with self.assertRaises(FrameTooLargeError) as caught:
            decoder.push(oversize_header(17))
        self.assertEqual(caught.exception.code, "invalid_argument")
        self.assertTrue(decoder.is_dead)
        with self.assertRaises(InvalidFrameError):
            decoder.push(b"{}")

    def test_encode_over_bound(self) -> None:
        with self.assertRaises(FrameTooLargeError):
            encode_frame({"data": "x" * 64}, max_frame_bytes=16)

    def test_zero_length_rejected(self) -> None:
        decoder = FrameDecoder()
        with self.assertRaises(InvalidFrameError):
            decoder.push(struct.pack(">I", 0))

    def test_invalid_utf8_and_json(self) -> None:
        bad_utf8 = struct.pack(">I", 2) + b"\xff\xfe"
        with self.assertRaises(InvalidFrameError):
            FrameDecoder().push(bad_utf8)
        bad_json = struct.pack(">I", 3) + b"{no"
        with self.assertRaises(InvalidFrameError):
            FrameDecoder().push(bad_json)

    def test_truncated_finish(self) -> None:
        wire = encode_frame({"a": 1})
        decoder = FrameDecoder()
        decoder.push(wire[:-1])
        self.assertTrue(decoder.has_partial)
        with self.assertRaises(TruncatedFrameError) as caught:
            decoder.finish()
        self.assertEqual(caught.exception.code, "protocol_error")
        with self.assertRaises(TruncatedFrameError):
            decode_frames(wire[:-1])

    def test_decoder_bad_bound(self) -> None:
        with self.assertRaises(ValueError):
            FrameDecoder(max_frame_bytes=0)


if __name__ == "__main__":
    unittest.main()
