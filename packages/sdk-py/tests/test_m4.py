"""M4 tests: memory / artifacts / ui / context / secrets with fakes.

Fake transport records wire calls and answers from a deterministic
in-memory host model (memory store is stateless canned results;
artifacts are a real byte store keyed by sha256 so put/get/range and
sha verification are exercised end to end over the wire shapes).
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import sys
import unittest
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from agentstore_agent import AgentContext, SecretHandle, define_agent
from agentstore_agent.context import ArtifactRef
from agentstore_agent.errors import (
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    PreconditionFailedError,
    ProtocolError,
    SecretDeniedError,
    TaintViolationError,
)


def _sha(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _canonical_bytes(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


class FakeHost:
    """Deterministic fake host client (request/notify async surface)."""

    def __init__(self, cas_conflict_mode: str = "precondition") -> None:
        self.calls: list[tuple[str, dict[str, Any], dict[str, Any]]] = []
        self.notifications: list[tuple[str, dict[str, Any]]] = []
        self.artifacts: dict[str, bytes] = {}
        self.artifact_meta: dict[str, dict[str, Any]] = {}
        self.cas_conflict_mode = cas_conflict_mode

    def methods(self) -> list[str]:
        return [m for m, _p, _k in self.calls]

    def calls_for(self, method: str) -> list[dict[str, Any]]:
        return [p for m, p, _k in self.calls if m == method]

    def _store_artifact(self, raw: bytes, media_type: Optional[str]) -> dict[str, Any]:
        digest = _sha(raw)
        aid = "art-" + digest[:12]
        self.artifacts[aid] = raw
        self.artifact_meta[aid] = {
            "artifact_id": aid, "sha256": digest, "bytes": len(raw),
            "media_type": media_type or "application/octet-stream",
            "created_at": "2026-12-09T00:00:00Z",
        }
        return self.artifact_meta[aid]

    async def request(self, method: str, params: Optional[dict[str, Any]] = None, **kwargs: Any) -> Any:
        params = dict(params or {})
        self.calls.append((method, params, dict(kwargs)))
        if method.startswith("memory."):
            return self._memory(method, params)
        if method.startswith("artifact."):
            return self._artifact(method, params)
        if method == "secret.get":
            return self._secret(params)
        if method == "model.generate":
            return {"content": "SUMMARY TEXT", "usage": {}}
        if method == "model.count_tokens":
            value = params.get("input")
            text = value if isinstance(value, str) else _canonical_bytes(value).decode("utf-8")
            return {"tokens": len(text) // 2}
        if method == "ui.render":
            return {"render_id": params.get("render_id") or "render-1"}
        if method == "notify.user":
            return {"notification_id": "note-1"}
        if method == "tool.call":
            return {"result": {"ok": True}}
        return {}

    def _memory(self, method: str, params: dict[str, Any]) -> Any:
        if method == "memory.get":
            if params.get("key") == "absent":
                raise NotFoundError("not found")
            return {"key": params.get("key"), "value": {"v": 1}, "version": "v7", "labels": ["pii"]}
        if method == "memory.put":
            return {"key": params.get("key"), "version": "v8"}
        if method == "memory.cas":
            if str(params.get("expected_version")) != "v7":
                if self.cas_conflict_mode == "subcode":
                    raise PreconditionFailedError(
                        "cas conflict", subcode="cas_conflict", details={"subcode": "cas_conflict"}
                    )
                raise PreconditionFailedError("cas conflict", details={"subcode": "cas_conflict"})
            return {"key": params.get("key"), "version": "v9"}
        if method == "memory.delete":
            return {"deleted": params.get("key") != "absent"}
        if method == "memory.list":
            return {"items": [{"key": "a", "version": "1"}, {"key": "b", "version": "2"}], "next_cursor": "cur-2"}
        if method == "memory.query":
            return {
                "items": [{
                    "key": "notes/1", "value": {"title": "T1"}, "version": "v1",
                    "labels": ["tainted"], "score": 0.9, "provenance": {"source": "host:test"},
                }],
                "next_cursor": None,
            }
        if method == "memory.export":
            return {"export_id": "exp-1", "artifact": {"$artifact": "art-export", "sha256": "a" * 64, "bytes": 12}}
        return {}

    def _artifact(self, method: str, params: dict[str, Any]) -> Any:
        if method == "artifact.put":
            content = params.get("content")
            if isinstance(content, dict) and set(content.keys()) == {"$artifact", "sha256", "bytes"}:
                meta = {"artifact_id": content["$artifact"], "sha256": content["sha256"], "bytes": content["bytes"]}
                self.artifact_meta.setdefault(content["$artifact"], {
                    **meta, "media_type": params.get("media_type") or "application/octet-stream",
                    "created_at": "2026-12-09T00:00:00Z",
                })
                return meta
            if isinstance(params.get("content_base64"), str):
                raw = base64.b64decode(params["content_base64"].encode("ascii"))
            elif isinstance(content, dict) and isinstance(content.get("$bytes_base64"), str):
                raw = base64.b64decode(content["$bytes_base64"].encode("ascii"))
            elif params.get("content_encoding") == "base64" and isinstance(content, str):
                raw = base64.b64decode(str(content).encode("ascii"))
            elif isinstance(content, str):
                raw = content.encode("utf-8")
            else:
                raw = _canonical_bytes(content)
            meta = self._store_artifact(raw, params.get("media_type"))
            return {"artifact_id": meta["artifact_id"], "sha256": meta["sha256"], "bytes": meta["bytes"]}
        if method == "artifact.get":
            aid = params.get("artifact_id")
            if aid == "alias":
                real = self.artifacts.get("art-real")
                if real is None:
                    raise NotFoundError("not found")
                digest = _sha(real)
                return {
                    "content": {"$artifact": "art-real", "sha256": digest, "bytes": len(real)},
                    "sha256": digest, "bytes": len(real),
                }
            raw = self.artifacts.get(str(aid))
            if raw is None:
                raise NotFoundError("not found")
            meta = self.artifact_meta.get(str(aid), {})
            sliced = raw
            if "offset" in params or "length" in params:
                start = int(params.get("offset") or 0)
                length = params.get("length")
                sliced = raw[start:(start + int(length)) if length is not None else None]
            try:
                text = sliced.decode("utf-8")
                content_value: Any = text
                extra: dict[str, Any] = {}
            except UnicodeDecodeError:
                content_value = base64.b64encode(sliced).decode("ascii")
                extra = {"content_encoding": "base64"}
            return {
                "content": content_value,
                "content_base64": base64.b64encode(sliced).decode("ascii"),
                "sha256": _sha(raw), "bytes": len(raw), **extra,
                "media_type": meta.get("media_type"),
            }
        if method == "artifact.list":
            items = list(self.artifact_meta.values())
            prefix = params.get("prefix")
            if isinstance(prefix, str):
                items = [i for i in items if str(i["artifact_id"]).startswith(prefix)]
            limit = params.get("limit")
            if isinstance(limit, int):
                items = items[:limit]
            return {"items": items, "next_cursor": None}
        if method == "artifact.delete":
            aid = str(params.get("artifact_id"))
            existed = self.artifacts.pop(aid, None) is not None
            self.artifact_meta.pop(aid, None)
            return {"deleted": existed}
        return {}

    def _secret(self, params: dict[str, Any]) -> Any:
        name = params.get("secret_name")
        if name == "denied":
            raise PermissionDeniedError("secret access denied", subcode="secret_denied", details={"subcode": "secret_denied"})
        if name == "leaky":
            return {"value": "rawsecretvalue"}
        return {"handle_id": "handle-123", "labels": ["secret"]}

    async def notify(self, method: str, params: Optional[dict[str, Any]] = None, **kwargs: Any) -> None:
        self.notifications.append((method, dict(params or {})))

    async def collect_stream(self, stream_id: str) -> list[Any]:
        return []


def make_ctx(client: Any = None, **kwargs: Any) -> AgentContext:
    meta = kwargs.pop("meta", {"run_id": "run-1", "attempt": 1})
    return AgentContext(
        client if client is not None else FakeHost(),
        input_data=kwargs.pop("input_data", {"text": "hi"}),
        meta=meta,
        **kwargs,
    )


@dataclass
class Branded:
    x: int = 1
    __arp_labels__: Any = None


class MemoryTests(unittest.IsolatedAsyncioTestCase):
    async def test_namespace_wire_params_all_ops(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        for ns in ("run", "session", "user", "agent", "team"):
            handle = getattr(ctx.memory, ns)
            await handle.get("k1")
            self.assertEqual(host.calls[-1][0], "memory.get")
            self.assertEqual(host.calls[-1][1]["namespace"], ns)
            self.assertEqual(host.calls[-1][1]["key"], "k1")
            wrote = await handle.put("k1", {"v": 2})
            self.assertEqual(host.calls[-1][1]["namespace"], ns)
            self.assertEqual(wrote.etag, "v8")
            self.assertEqual(wrote["version"], "v8")
            cas = await handle.cas("k1", "v7", {"v": 3})
            self.assertEqual(cas.etag, "v9")
            self.assertEqual(host.calls[-1][1]["expected_version"], "v7")
            self.assertTrue(await handle.delete("k1"))
            listed = await handle.list(prefix="k", limit=5)
            self.assertEqual([e.key for e in listed.entries], ["a", "b"])
            self.assertEqual(listed.next_cursor, "cur-2")
            queried = await handle.query(labels={"kind": "note"}, prefix="notes/", limit=50)
            self.assertEqual(host.calls[-1][1]["namespace"], ns)
            self.assertEqual(len(queried.hits), 1)

    async def test_flat_helpers(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        got = await ctx.memory.get("k", namespace="user")
        assert got is not None
        self.assertEqual(host.calls[-1][1]["namespace"], "user")
        got2 = await ctx.memory.get("agent", "k2")
        assert got2 is not None
        self.assertEqual(host.calls[-1][1]["namespace"], "agent")
        self.assertEqual(host.calls[-1][1]["key"], "k2")
        await ctx.memory.put("team", "k3", {"v": 1})
        self.assertEqual(host.calls[-1][1]["namespace"], "team")
        with self.assertRaises(InvalidArgumentError):
            await ctx.memory.put("k", {"v": 1})  # flat put needs a namespace

    async def test_get_entry_provenance_and_absent(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        got = await ctx.memory.user.get("k1")
        assert got is not None
        self.assertEqual(got.value, {"v": 1})
        self.assertEqual(got.etag, "v7")
        self.assertEqual(got.version, "v7")
        self.assertEqual(got.labels, ["pii"])
        self.assertEqual(got.provenance["namespace"], "user")
        self.assertEqual(got.provenance["key"], "k1")
        self.assertEqual(got["value"], {"v": 1})
        self.assertIsNone(await ctx.memory.user.get("absent"))

    async def test_put_validation_unserializable(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        circular: dict[str, Any] = {}
        circular["self"] = circular
        for bad in (object(), circular, {"x": float("nan")}, {1: "non-str-key"}, {"x": object()}):
            with self.assertRaises(InvalidArgumentError):
                await ctx.memory.run.put("k", bad)
        self.assertEqual(host.calls_for("memory.put"), [])

    async def test_put_ttl_and_labels_union_branded(self) -> None:
        from datetime import timedelta

        host = FakeHost()
        ctx = make_ctx(host)
        branded = Branded(x=5)
        branded.__arp_labels__ = ["tainted"]
        await ctx.memory.session.put(
            "draft:42", branded, ttl=timedelta(hours=24), labels=["pii"]
        )
        params = host.calls_for("memory.put")[-1]
        self.assertEqual(params["ttl_ms"], 24 * 3600 * 1000)
        self.assertEqual(params["labels"], ["pii", "tainted"])
        self.assertEqual(params["value"], {"x": 5})
        await ctx.memory.session.put("k", {"v": 1}, labels={"kind": "note"})
        map_params = host.calls_for("memory.put")[-1]
        self.assertEqual(map_params["memory_labels"], {"kind": "note"})
        self.assertNotIn("labels", map_params)
        with self.assertRaises(InvalidArgumentError):
            await ctx.memory.session.put("k", {"v": 1}, labels=["bogus-label"])
        self.assertEqual(len(host.calls_for("memory.put")), 2)

    async def test_cas_conflict_mapping_both_modes(self) -> None:
        for mode in ("precondition", "subcode"):
            host = FakeHost(cas_conflict_mode=mode)
            ctx = make_ctx(host)
            with self.assertRaises(PreconditionFailedError) as caught:
                await ctx.memory.user.cas("brief.count", "stale", {"count": 1})
            self.assertEqual(caught.exception.code, "precondition_failed")
            self.assertEqual(caught.exception.subcode, "cas_conflict")
            self.assertEqual(caught.exception.details["namespace"], "user")

    async def test_query_predicate_and_provenance(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        result = await ctx.memory.user.query(labels={"kind": "note"}, prefix="notes/", text="hello", limit=50)
        params = host.calls_for("memory.query")[-1]
        predicate = params["predicate"]
        self.assertEqual(predicate["op"], "and")
        fields = {(a.get("field"), a.get("op")) for a in predicate["args"]}
        self.assertIn(("key", "prefix"), fields)
        self.assertIn((None, "contains"), fields)
        self.assertIn(("labels.kind", "eq"), fields)
        hit = result.hits[0]
        self.assertEqual(hit.value, {"title": "T1"})
        self.assertEqual(hit.labels, ["tainted"])
        self.assertEqual(hit.score, 0.9)
        self.assertEqual(hit.provenance["source"], "host:test")
        self.assertEqual(hit.provenance["namespace"], "user")
        self.assertEqual(result.items, result.hits)
        self.assertEqual(result["hits"][0].key, "notes/1")

    async def test_export_user_bundle(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        bundle = await ctx.memory.export_user()
        self.assertEqual(host.calls_for("memory.export")[-1]["namespace"], "user")
        self.assertEqual(bundle.export_id, "exp-1")
        assert bundle.artifact_ref is not None
        self.assertEqual(bundle.artifact_ref["$artifact"], "art-export")
        again = await ctx.memory.user.export_user()
        self.assertEqual(again.export_id, "exp-1")

    async def test_recorded_replay_from_history_and_step_cache(self) -> None:
        host = FakeHost()
        events = [{
            "kind": "step.completed",
            "step_path": "memory.get#0",
            "payload": {"result": {"key": "k", "value": "recorded-val", "version": "vr", "labels": []}},
        }]
        ctx = make_ctx(host, history_events=events)
        got = await ctx.memory.run.get("k")
        assert got is not None
        self.assertEqual(got.value, "recorded-val")
        self.assertEqual(got.etag, "vr")
        self.assertEqual(host.calls_for("memory.get"), [])
        # Second identical call is a new recorded command (memory.get#1).
        got2 = await ctx.memory.run.get("k")
        assert got2 is not None
        self.assertEqual(got2.value, {"v": 1})
        self.assertEqual(len(host.calls_for("memory.get")), 1)

        host2 = FakeHost()
        ctx2 = make_ctx(host2, history_cache={"memory.put#0": {"key": "k", "version": "v9"}})
        wrote = await ctx2.memory.run.put("k", {"v": 1})
        self.assertEqual(wrote.etag, "v9")
        self.assertEqual(host2.calls_for("memory.put"), [])

    async def test_host_metadata_only_history_shape(self) -> None:
        # Runtime-host memory.*.completed payloads omit values (reads)
        # but carry key/version for writes. Writes replay from them;
        # reads fall through to a live fetch rather than returning None.
        host = FakeHost()
        events = [
            {
                "kind": "memory.put.completed", "step_path": "memory.put#0",
                "payload": {"key": "k", "namespace": "run", "version": "v-host", "labels": []},
            },
            {
                "kind": "memory.get.completed", "step_path": "memory.get#0",
                "payload": {"key": "k", "namespace": "run", "version": "v-host", "labels": []},
            },
        ]
        ctx = make_ctx(host, history_events=events)
        wrote = await ctx.memory.run.put("k", {"v": 1})
        self.assertEqual(wrote.etag, "v-host")
        self.assertEqual(host.calls_for("memory.put"), [])
        got = await ctx.memory.run.get("k")
        assert got is not None
        self.assertEqual(got.value, {"v": 1})
        self.assertEqual(len(host.calls_for("memory.get")), 1)

    async def test_checkpoint_mode_does_not_replay_memory(self) -> None:
        host = FakeHost()
        ctx = make_ctx(
            host,
            meta={"run_id": "run-1", "attempt": 1, "execution_mode": "checkpoint"},
            history_cache={"memory.put#0": {"key": "k", "version": "v9"}},
        )
        wrote = await ctx.memory.run.put("k", {"v": 1})
        self.assertEqual(wrote.etag, "v8")
        self.assertEqual(len(host.calls_for("memory.put")), 1)


class ArtifactTests(unittest.IsolatedAsyncioTestCase):
    async def test_put_bytes_wire_and_ref(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        ref = await ctx.artifacts.put(b"hello", content_type="text/plain")
        params = host.calls_for("artifact.put")[-1]
        self.assertEqual(params["content_encoding"], "base64")
        self.assertEqual(params["content"], {"$bytes_base64": base64.b64encode(b"hello").decode("ascii")})
        self.assertEqual(params["content_base64"], base64.b64encode(b"hello").decode("ascii"))
        self.assertEqual(params["media_type"], "text/plain")
        self.assertEqual(ref.sha256, _sha(b"hello"))
        self.assertEqual(ref.bytes, 5)
        self.assertEqual(ref.to_wire(), {"$artifact": ref.artifact_id, "sha256": ref.sha256, "bytes": 5})
        self.assertEqual(ref["$artifact"], ref.artifact_id)
        self.assertEqual(set(ref.to_wire().keys()), {"$artifact", "sha256", "bytes"})

    async def test_put_str_and_get_roundtrip_binary(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        text_ref = await ctx.artifacts.put("héllo")
        params = host.calls_for("artifact.put")[-1]
        self.assertEqual(params["content"], "héllo")
        self.assertEqual(await ctx.artifacts.get(text_ref), "héllo".encode("utf-8"))
        binary = bytes(range(256))
        bin_ref = await ctx.artifacts.put(binary)
        self.assertEqual(await ctx.artifacts.get(bin_ref), binary)

    async def test_put_async_iter_and_sha_guard(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)

        async def chunks() -> Any:
            yield b"ab"
            yield "cd"
            yield b"ef"

        ref = await ctx.artifacts.put(chunks())
        self.assertEqual(ref.sha256, _sha(b"abcdef"))
        self.assertEqual(await ctx.artifacts.get(ref), b"abcdef")
        before = len(host.calls_for("artifact.put"))
        with self.assertRaises(InvalidArgumentError):
            await ctx.artifacts.put(b"hello", sha256="0" * 64)
        self.assertEqual(len(host.calls_for("artifact.put")), before)

    async def test_put_json_content_and_dict_arg_form(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        ref = await ctx.artifacts.put({"a": 1})
        params = host.calls_for("artifact.put")[-1]
        self.assertEqual(params["content"], {"a": 1})
        self.assertEqual(params["media_type"], "application/json")
        self.assertEqual(ref.sha256, _sha(b'{"a":1}'))
        ref2 = await ctx.artifacts.put({"bytes": b"xy", "content_type": "text/plain", "name": "x.txt"})
        params2 = host.calls_for("artifact.put")[-1]
        self.assertEqual(params2["filename"], "x.txt")
        self.assertEqual(ref2.bytes, 2)

    async def test_get_range_offset_length(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        ref = await ctx.artifacts.put(b"0123456789")
        self.assertEqual(await ctx.artifacts.get(ref, offset=2, length=3), b"234")
        range_params = host.calls_for("artifact.get")[-1]
        self.assertEqual(range_params["offset"], 2)
        self.assertEqual(range_params["length"], 3)
        self.assertEqual(range_params["range"], {"start": 2, "end_exclusive": 5})
        self.assertEqual(await ctx.artifacts.get_range(ref, 4, 6), b"45")
        self.assertEqual(await ctx.artifacts.get_range(ref, {"start": 0, "end_exclusive": 2}), b"01")
        with self.assertRaises(InvalidArgumentError):
            await ctx.artifacts.get(ref, offset=-1)

    async def test_get_stream_and_list_delete(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        ref = await ctx.artifacts.put(b"stream-me-" * 10)
        data = b""
        async for chunk in ctx.artifacts.get_stream(ref):
            self.assertIsInstance(chunk, bytes)
            data += chunk
        self.assertEqual(data, b"stream-me-" * 10)
        listing = await ctx.artifacts.list()
        self.assertIn(ref.artifact_id, [i.artifact_id for i in listing.items])
        self.assertTrue(await ctx.artifacts.delete(ref))
        with self.assertRaises(Exception):
            await ctx.artifacts.get(ref)

    async def test_spillover_passthrough_and_follow(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        spill = {"$artifact": "art-spill", "sha256": "b" * 64, "bytes": 42}
        ref = await ctx.artifacts.put(spill)
        params = host.calls_for("artifact.put")[-1]
        self.assertEqual(params["content"], spill)
        self.assertEqual(ref.to_wire(), spill)
        # Local ref helpers: complete refs never hit the wire.
        before = list(host.methods())
        self.assertEqual(await ctx.artifacts.ref(spill), spill)
        self.assertEqual(
            await ctx.artifacts.ref("art-x", sha256="c" * 64, bytes=3),
            {"$artifact": "art-x", "sha256": "c" * 64, "bytes": 3},
        )
        self.assertEqual(host.methods(), before)
        stored = await ctx.artifacts.put(b"real-bytes")
        host.artifacts["art-real"] = host.artifacts[stored.artifact_id]
        host.artifact_meta["art-real"] = dict(host.artifact_meta[stored.artifact_id], artifact_id="art-real")
        self.assertEqual(await ctx.artifacts.get("alias"), b"real-bytes")
        listed = await ctx.artifacts.ref(stored.artifact_id)
        self.assertEqual(listed["$artifact"], stored.artifact_id)

    async def test_artifact_recorded_replay(self) -> None:
        host = FakeHost()
        events = [{
            "kind": "artifact.put.completed",
            "step_path": "artifact.put#0",
            "payload": {"result": {"artifact_id": "art-rec", "sha256": "d" * 64, "bytes": 7}},
        }]
        ctx = make_ctx(host, history_events=events)
        ref = await ctx.artifacts.put(b"whatever")
        self.assertEqual(ref.artifact_id, "art-rec")
        self.assertEqual(host.calls_for("artifact.put"), [])


class UiTests(unittest.IsolatedAsyncioTestCase):
    async def test_builder_shapes_match_schema(self) -> None:
        ctx = make_ctx(FakeHost())
        ui = ctx.ui
        self.assertEqual(ui.markdown("hello", id="m1"), {"id": "m1", "type": "Markdown", "text": "hello"})
        self.assertEqual(ui.code_block("x=1", "python"), {"type": "CodeBlock", "code": "x=1", "language": "python"})
        self.assertEqual(ui.code_diff("@@ -1 +1 @@"), {"type": "CodeDiff", "diff": "@@ -1 +1 @@"})
        self.assertEqual(ui.callout("careful", tone="warning"), {"type": "Callout", "text": "careful", "tone": "warning"})
        self.assertEqual(
            ui.citation_list([{"label": "Docs", "url": "https://example.test/docs"}, "Plain"]),
            {"type": "CitationList", "items": [{"label": "Docs", "url": "https://example.test/docs"}, {"label": "Plain"}]},
        )
        self.assertEqual(ui.metric_card("Latency", 12, unit="ms"), {"type": "MetricCard", "label": "Latency", "value": 12, "unit": "ms"})
        self.assertEqual(
            ui.data_table(["name", "n"], [["a", 1], {"name": "b", "n": None}]),
            {"type": "DataTable", "columns": ["name", "n"], "rows": [["a", 1], ["b", None]]},
        )
        self.assertEqual(
            ui.chart("bar", {"labels": ["a"], "values": [1]}, title="T"),
            {"type": "Chart", "chart_type": "bar", "data": {"labels": ["a"], "values": [1]}, "title": "T"},
        )
        self.assertEqual(
            ui.key_value_list({"k": "v", "n": 2}),
            {"type": "KeyValueList", "items": [{"key": "k", "value": "v"}, {"key": "n", "value": 2}]},
        )
        self.assertEqual(ui.status_badge("Ready", tone="success"), {"type": "StatusBadge", "label": "Ready", "tone": "success"})
        self.assertEqual(
            ui.step_timeline([{"label": "one", "status": "completed", "detail": "ok"}, "two"]),
            {"type": "StepTimeline", "steps": [{"label": "one", "status": "completed", "detail": "ok"}, {"label": "two", "status": "pending"}]},
        )
        self.assertEqual(ui.progress_bar(40, label="half"), {"type": "ProgressBar", "value": 40, "label": "half"})
        self.assertEqual(
            ui.artifact_preview("art-1", media_type="text/plain", name="a.txt"),
            {"type": "ArtifactPreview", "artifact_id": "art-1", "media_type": "text/plain", "name": "a.txt"},
        )
        self.assertEqual(
            ui.artifact_preview(ArtifactRef(artifact_id="art-2", sha256="e" * 64, bytes=3, media_type="image/png")),
            {"type": "ArtifactPreview", "artifact_id": "art-2", "media_type": "image/png"},
        )
        self.assertEqual(
            ui.cost_summary(250, currency="USD", label="run cost"),
            {"type": "CostSummary", "amount_minor": 250, "currency": "USD", "label": "run cost"},
        )
        self.assertEqual(
            ui.action_row([{"id": "ok", "label": "Approve", "style": "primary"}, ("no", "Deny", "danger")]),
            {"type": "ActionRow", "actions": [{"id": "ok", "label": "Approve", "style": "primary"}, {"id": "no", "label": "Deny", "style": "danger"}]},
        )
        self.assertEqual(
            ui.approval_card("ap-1", "Send email?", scopes=["mail.send"]),
            {"type": "ApprovalCard", "approval_id": "ap-1", "prompt": "Send email?", "scopes": ["mail.send"]},
        )
        self.assertEqual(
            ui.inline_form("f1", [{"name": "email", "label": "Email", "type": "text", "required": True}]),
            {"type": "InlineForm", "form_id": "f1", "fields": [{"name": "email", "label": "Email", "type": "text", "required": True}]},
        )

    async def test_builder_validation(self) -> None:
        ctx = make_ctx(FakeHost())
        ui = ctx.ui
        with self.assertRaises(InvalidArgumentError):
            ui.callout("x", tone="bogus")
        with self.assertRaises(InvalidArgumentError):
            ui.progress_bar(101)
        with self.assertRaises(InvalidArgumentError):
            ui.cost_summary(-1)
        with self.assertRaises(InvalidArgumentError):
            ui.cost_summary(5, currency="usd")
        with self.assertRaises(InvalidArgumentError):
            ui.chart("scatter", {})
        with self.assertRaises(InvalidArgumentError):
            ui.metric_card("", 1)

    async def test_render_patch_remove_wire(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        first = ctx.ui.markdown("first", id="c1")
        second = ctx.ui.code_block("x=1", id="c2")
        result = await ctx.ui.render([first, second], render_id="r-1")
        self.assertEqual(result["render_id"], "r-1")
        params = host.calls_for("ui.render")[-1]
        self.assertEqual(params["render_id"], "r-1")
        self.assertEqual(params["ui"], {"ui_schema_version": 1, "components": [first, second]})
        await ctx.ui.render(ctx.ui.markdown("only"))
        self.assertEqual(host.calls_for("ui.render")[-1]["ui"]["components"][0]["text"], "only")
        # patch tracked component, then remove it (full remaining payload)
        await ctx.ui.render([first, second])
        await ctx.ui.patch("c1", {"text": "edited"})
        patch_params = host.calls_for("ui.render")[-1]
        self.assertEqual(patch_params["ops"], [{"op": "update", "id": "c1", "patch": {"text": "edited"}}])
        await ctx.ui.remove("c1")
        remove_params = host.calls_for("ui.render")[-1]
        remaining = remove_params["ui"]["components"]
        self.assertEqual([c["id"] for c in remaining], ["c2"])
        await ctx.ui.render([first], mode="append")
        append_params = host.calls_for("ui.render")[-1]
        self.assertEqual(append_params["ops"][0]["op"], "append")
        # remove of an untracked id falls back to a remove patch op
        await ctx.ui.remove("ghost")
        ghost_params = host.calls_for("ui.render")[-1]
        self.assertEqual(ghost_params["ops"][0]["patch"], {"removed": True})

    async def test_publish_and_progress_schedule(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        ctx.ui.publish(ctx.ui.markdown("live", id="live-1"))
        component = ctx.ui.progress(fraction=0.5, label="working")
        self.assertEqual(component["value"], 50.0)
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        methods = [m for m, _p in host.notifications]
        self.assertEqual(methods, ["ui.render", "ui.render"])

    async def test_notify_user_wire(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        result = await ctx.ui.notify_user("Done", severity="success")
        self.assertEqual(result.notification_id, "note-1")
        params = host.calls_for("notify.user")[-1]
        self.assertEqual(params, {"message": "Done", "severity": "success"})
        via_ctx = await ctx.notify(title="Hi", body="Body text")
        self.assertEqual(via_ctx.message, "Body text")
        with self.assertRaises(InvalidArgumentError):
            await ctx.ui.notify_user("x", severity="bogus")


class SecretTests(unittest.IsolatedAsyncioTestCase):
    async def test_handle_opaque_and_tool_slot_serialization(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        handle = await ctx.secrets.get("crm/api_key")
        assert handle is not None
        self.assertIsInstance(handle, SecretHandle)
        self.assertEqual(handle.handle_id, "handle-123")
        self.assertEqual(handle.id, "handle-123")
        self.assertEqual(handle.to_wire(), {"$secret_ref": "handle-123"})
        self.assertNotIn("handle-123", repr(handle))
        self.assertNotIn("handle-123", str(handle))
        self.assertFalse(hasattr(handle, "value"))
        self.assertFalse(hasattr(handle, "present"))
        params_wire = host.calls_for("secret.get")[-1]
        self.assertEqual(params_wire["secret_name"], "crm/api_key")
        ref = ArtifactRef(artifact_id="art-9", sha256="f" * 64, bytes=9)
        await ctx.tools.call("crm.sync", {"auth": handle, "nested": [{"k": handle}], "file": ref})
        tool_params = host.calls_for("tool.call")[-1]
        self.assertEqual(tool_params["args"]["auth"], {"$secret_ref": "handle-123"})
        self.assertEqual(tool_params["args"]["nested"][0]["k"], {"$secret_ref": "handle-123"})
        self.assertEqual(tool_params["args"]["file"], {"$artifact": "art-9", "sha256": "f" * 64, "bytes": 9})

    async def test_exposure_raises_in_log_ui_model(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        handle = await ctx.secrets.get("crm/api_key")
        assert handle is not None
        with self.assertRaises(TaintViolationError):
            ctx.log("info", "hello", {"auth": handle})
        with self.assertRaises(TaintViolationError):
            ctx.log("info", handle)  # type: ignore[arg-type]
        with self.assertRaises(TaintViolationError):
            ctx.ui.markdown(handle)  # type: ignore[arg-type]
        with self.assertRaises(TaintViolationError):
            ctx.ui.metric_card("k", handle)  # type: ignore[arg-type]
        with self.assertRaises(TaintViolationError):
            await ctx.model.generate(prompt=handle)  # type: ignore[arg-type]
        with self.assertRaises(TaintViolationError):
            await ctx.model.embed(inputs=[handle])  # type: ignore[arg-type]
        with self.assertRaises(TaintViolationError):
            await ctx.ui.render([{"type": "Markdown", "text": {"$secret_ref": "handle-123"}}])
        with self.assertRaises(TaintViolationError):
            ctx.validate_output({"auth": handle})

    async def test_denied_required_and_optional_and_leaky_result(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        with self.assertRaises(SecretDeniedError):
            await ctx.secrets.get("denied")
        self.assertIsNone(await ctx.secrets.get("denied", required=False))
        with self.assertRaises(ProtocolError) as caught:
            await ctx.secrets.get("leaky")
        self.assertNotIn("rawsecretvalue", str(caught.exception))


class ContextTests(unittest.IsolatedAsyncioTestCase):
    async def test_add_pin_order_and_estimate_usage_no_client(self) -> None:
        ctx = AgentContext(None, input_data={}, meta={"run_id": "run-1"})
        await ctx.context.add({"role": "user", "content": "evictable one"})
        await ctx.context.add({"role": "system", "content": "pinned instructions here", "pinned": True})
        await ctx.context.pin("another pinned segment")
        await ctx.context.evictable("second evictable segment")
        messages = ctx.context.messages()
        self.assertEqual([m.pinned for m in messages], [True, True, False, False])
        self.assertEqual(messages[0].content, "pinned instructions here")
        usage = ctx.context.usage_sync()
        self.assertTrue(usage["estimate"])
        self.assertEqual(usage["source"], "estimate")
        self.assertEqual(usage["tokens"], sum(max(1, len(m.content) // 4) for m in messages))
        counted = await ctx.context.count_tokens("x" * 40)
        self.assertEqual(counted.tokens, 10)
        self.assertTrue(counted.estimate)
        self.assertEqual(counted.source, "estimate")

    async def test_wire_token_counts_labelled_wire(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        await ctx.context.add("a" * 20)
        usage = await ctx.context.usage()
        self.assertFalse(usage["estimate"])
        self.assertEqual(usage["source"], "wire")
        self.assertEqual(usage["tokens"], 10)  # fake: len//2
        self.assertEqual(len(host.calls_for("model.count_tokens")), 1)

    async def test_compact_summarize_offloads_first(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        await ctx.context.add({"role": "system", "content": "instructions", "pinned": True})
        await ctx.context.add({"role": "user", "content": "first turn with a great deal of detailed padding padding padding"})
        await ctx.context.add({"role": "assistant", "content": "second turn with a great deal of detailed padding padding padding"})
        await ctx.context.add({"role": "user", "content": "latest turn"})
        result = await ctx.context.compact("summarize_older_turns")
        self.assertGreater(result.before_tokens, result.after_tokens)
        assert result.artifact_ref is not None
        self.assertIn("$artifact", result.artifact_ref)
        methods = host.methods()
        self.assertLess(methods.index("artifact.put"), methods.index("model.generate"))
        contents = [m.content for m in ctx.context.messages()]
        self.assertIn("instructions", contents)
        self.assertIn("latest turn", contents)
        self.assertTrue(any("SUMMARY TEXT" in c for c in contents))
        self.assertTrue(any("offloaded to artifact" in c for c in contents))
        self.assertEqual(result.evicted_segment_ids, ["segment-1", "segment-2"])
        stored = host.artifacts[result.artifact_ref["$artifact"]]
        self.assertIn(b"first turn", stored)
        self.assertIn(b"second turn", stored)

    async def test_compact_sliding_window_and_recorded_replay(self) -> None:
        host = FakeHost()
        ctx = make_ctx(host)
        await ctx.context.add({"role": "system", "content": "keep me", "pinned": True})
        await ctx.context.add("old one")
        await ctx.context.add("newest")
        result = await ctx.context.compact("sliding_window")
        self.assertEqual(host.calls_for("model.generate"), [])
        contents = [m.content for m in ctx.context.messages()]
        self.assertEqual(contents, ["keep me", "newest"])
        self.assertIsNotNone(result.artifact_ref)

        host2 = FakeHost()
        record = {
            "before_tokens": 30, "after_tokens": 9,
            "artifact_ref": {"$artifact": "art-rec", "sha256": "a" * 64, "bytes": 5},
            "evicted_segment_ids": ["segment-1"],
            "summary": "RECORDED SUMMARY", "policy": "summarize_older_turns",
            "estimate": False, "source": "wire",
        }
        ctx2 = make_ctx(host2, history_cache={"context.compact#0": record})
        await ctx2.context.add({"role": "system", "content": "keep me", "pinned": True})
        await ctx2.context.add("old one")
        await ctx2.context.add("newest")
        replayed = await ctx2.context.compact("summarize_older_turns")
        self.assertEqual(host2.calls, [])
        self.assertEqual(replayed.before_tokens, 30)
        self.assertEqual(replayed.after_tokens, 9)
        contents2 = [m.content for m in ctx2.context.messages()]
        self.assertIn("RECORDED SUMMARY", contents2)
        self.assertNotIn("old one", contents2)
        with self.assertRaises(InvalidArgumentError):
            await ctx2.context.compact("bogus-policy")

    async def test_context_with_definition_tiers(self) -> None:
        agent = define_agent(id="com.example.ctx", tiers=["fast"])(lambda ctx: None)
        host = FakeHost()
        ctx = make_ctx(host, definition=agent)
        self.assertEqual(ctx.context.tier, "fast")
        ctx.context.set_budget(100)
        await ctx.context.add("x" * 40)
        usage = await ctx.context.usage()
        self.assertEqual(usage["budget_tokens"], 100)
        self.assertEqual(usage["remaining_tokens"], 80)


if __name__ == "__main__":
    unittest.main()
