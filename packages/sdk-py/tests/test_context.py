"""AgentContext unit tests with a fake client (no wire).

Covers: dataclass/schema input conversion, generated-validator models,
step execution + decorator form, tools.call declaration/fingerprint
rules, model.object bounded repair, tier declaration, M3+ stubs, and
stream credit receiving over a real in-memory endpoint pair.
"""

from __future__ import annotations

import asyncio
import importlib.util
import sys
import unittest
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from agentstore_agent import AgentContext, define_agent, define_tool
from agentstore_agent.errors import (
    AgentValidationError,
    CancelledArpError,
    IdempotencyKeyRequiredError,
    ModelOutputInvalidError,
    ModelTierNotDeclaredError,
    PermissionDeniedError,
    QuotaExceededError,
    ToolNotDeclaredError,
    UnsupportedError,
)
from agentstore_agent.transport import Endpoint, in_memory_pair


@dataclass
class In:
    text: str


@dataclass
class Out:
    summary: str
    bullets: list


class FakeClient:
    """Records requests; responder callable returns canned results."""

    def __init__(self, responder: Any = None) -> None:
        self.calls: list[tuple[str, dict[str, Any], dict[str, Any]]] = []
        self.notifications: list[tuple[str, dict[str, Any]]] = []
        self._responder = responder

    async def request(self, method: str, params: Optional[dict[str, Any]] = None, **kwargs: Any) -> Any:
        self.calls.append((method, dict(params or {}), dict(kwargs)))
        if self._responder is not None:
            return self._responder(method, dict(params or {}), len(self.calls))
        return {}

    async def notify(self, method: str, params: Optional[dict[str, Any]] = None, **kwargs: Any) -> None:
        self.notifications.append((method, dict(params or {})))

    async def collect_stream(self, stream_id: str) -> list[Any]:
        return []


def make_ctx(client: Any = None, **kwargs: Any) -> AgentContext:
    return AgentContext(
        client if client is not None else FakeClient(),
        input_data=kwargs.pop("input_data", {"text": "hi"}),
        meta={"run_id": "run-1", "attempt": 1},
        **kwargs,
    )


class InputModelTests(unittest.TestCase):
    def test_dataclass_input(self) -> None:
        ctx = make_ctx(input_model=In)
        self.assertIsInstance(ctx.input, In)
        self.assertEqual(ctx.input.text, "hi")

    def test_dataclass_input_missing_field(self) -> None:
        with self.assertRaises(AgentValidationError):
            make_ctx(input_model=In, input_data={})

    def test_plain_dict_input(self) -> None:
        ctx = make_ctx()
        self.assertEqual(ctx.input, {"text": "hi"})

    def test_json_schema_input(self) -> None:
        schema = {
            "type": "object",
            "required": ["text"],
            "properties": {"text": {"type": "string", "minLength": 1}},
            "additionalProperties": False,
        }
        self.assertEqual(make_ctx(input_model=schema).input, {"text": "hi"})
        with self.assertRaises(AgentValidationError):
            make_ctx(input_model=schema, input_data={"text": ""})
        with self.assertRaises(AgentValidationError):
            make_ctx(input_model=schema, input_data={"text": "x", "extra": 1})

    def test_generated_validator_model(self) -> None:
        path = (
            Path(__file__).resolve().parents[2]
            / "arp-spec" / "src" / "generated-py" / "common.py"
        )
        spec = importlib.util.spec_from_file_location("arp_common_ctx", path)
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        sys.modules["arp_common_ctx"] = module
        spec.loader.exec_module(module)
        good = {
            "seq": 1,
            "run_id": None,
            "attempt": None,
            "step_path": "",
            "trace": {"traceparent": "00-00000000000000000000000000000001-0000000000000001-01"},
            "deadline": None,
            "idempotency_key": None,
            "labels": [],
        }
        ctx = make_ctx(input_model=module.Meta, input_data=good)
        self.assertIsInstance(ctx.input, module.Meta)
        bad = dict(good)
        del bad["seq"]
        with self.assertRaises(AgentValidationError):
            make_ctx(input_model=module.Meta, input_data=bad)


class AnchorExtractionTests(unittest.TestCase):
    def test_ts_host_anchor_keys(self) -> None:
        from datetime import datetime, timezone

        from agentstore_agent.context import extract_anchor

        expected = datetime(2026, 12, 9, 12, 0, tzinfo=timezone.utc)
        self.assertEqual(
            extract_anchor({"run_started_at": "2026-12-09T12:00:00Z"}), expected
        )
        self.assertEqual(
            extract_anchor(
                {"replay_info": {"event_time": "2026-12-09T12:00:00Z"}}
            ),
            expected,
        )
        self.assertEqual(
            extract_anchor(
                None,
                None,
                [{"kind": "run.started", "recorded_at": "2026-12-09T12:00:00Z"}],
            ),
            expected,
        )


class DefineAgentFormTests(unittest.IsolatedAsyncioTestCase):
    async def test_forms(self) -> None:
        @define_agent(id="com.example.a", version="1.0.0", input=In, output=Out)
        async def via_decorator(ctx: Any) -> Any:
            return Out(summary="s", bullets=[])

        @define_agent("com.example.b", version="2.0.0")
        async def via_positional(ctx: Any) -> Any:
            return {}

        async def plain(ctx: Any) -> Any:
            return {}

        functional = define_agent(id="com.example.c", input=In)(plain)
        bare_target = define_agent(plain)

        ctx = make_ctx(definition=via_decorator)
        self.assertEqual((await via_decorator.run_with(ctx)).summary, "s")
        self.assertEqual(via_positional.id, "com.example.b")
        self.assertEqual(via_positional.version, "2.0.0")
        self.assertEqual(functional.id, "com.example.c")
        self.assertIs(functional.run, plain)
        self.assertEqual(bare_target.version, "0.1.0")

    async def test_step_call_and_decorator_forms(self) -> None:
        ctx = make_ctx()
        calls: list[str] = []

        async def work() -> str:
            calls.append("work")
            return "done"

        self.assertEqual(await ctx.step("fetch", work), "done")

        @ctx.step("fetch2")
        async def decorated() -> str:
            calls.append("decorated")
            return "also"

        self.assertEqual(await decorated(), "also")
        self.assertEqual(calls, ["work", "decorated"])
        self.assertEqual(ctx.current_step_path(), "")


class ToolsCallTests(unittest.IsolatedAsyncioTestCase):
    async def test_fingerprint_key_stable_and_tool_result(self) -> None:
        client = FakeClient(lambda method, params, n: {"result": {"summary": "s"}})
        ctx = make_ctx(client)
        result = await ctx.tools.call("text.summarize", {"text": "hi"})
        self.assertEqual(result, {"summary": "s"})
        method, params, kwargs = client.calls[0]
        self.assertEqual(method, "tool.call")
        self.assertEqual(params["tool_id"], "text.summarize")
        key1 = kwargs["idempotency_key"]
        self.assertEqual(len(key1), 64)
        await ctx.tools.call("text.summarize", {"text": "hi"})
        self.assertEqual(client.calls[1][2]["idempotency_key"], key1)

    async def test_idempotent_with_key_requires_key(self) -> None:
        ref = define_tool(
            name="payments.charge", idempotency="idempotent_with_key"
        )
        ctx = make_ctx()
        with self.assertRaises(IdempotencyKeyRequiredError):
            await ctx.tools.call(ref, {"order_id": "o1"})

    async def test_undeclared_tool_denied_before_wire(self) -> None:
        declared = define_tool(name="declared.tool")
        agent = define_agent(id="com.example.x", tools=[declared], input=In)(lambda ctx: None)
        client = FakeClient()
        ctx = make_ctx(client, definition=agent)
        with self.assertRaises(ToolNotDeclaredError):
            await ctx.tools.call("other.tool", {})
        self.assertEqual(client.calls, [])


class ModelObjectTests(unittest.IsolatedAsyncioTestCase):
    async def test_repair_then_success(self) -> None:
        def responder(method: str, params: dict[str, Any], n: int) -> Any:
            if n == 1:
                return {"content": "not json at all"}
            return {"content": '{"summary": "s", "bullets": ["b"]}'}

        client = FakeClient(responder)
        ctx = make_ctx(client)
        schema = {
            "type": "object",
            "required": ["summary", "bullets"],
            "properties": {
                "summary": {"type": "string"},
                "bullets": {"type": "array", "items": {"type": "string"}},
            },
        }
        out = await ctx.model.object(tier="fast", schema=schema, prompt="summarize")
        self.assertEqual(out, {"summary": "s", "bullets": ["b"]})
        self.assertEqual(len(client.calls), 2)
        # Repair carries the schema on the wire for host assist.
        self.assertEqual(client.calls[0][1]["response_schema"], schema)
        self.assertEqual(client.calls[0][1]["model"], "fast")
        repair_messages = client.calls[1][1]["messages"]
        self.assertIn("did not match", repair_messages[-1]["content"])

    async def test_repair_exhaustion(self) -> None:
        client = FakeClient(lambda method, params, n: {"content": '{"wrong": 1}'})
        ctx = make_ctx(client)
        schema = {
            "type": "object",
            "required": ["summary"],
            "properties": {"summary": {"type": "string"}},
        }
        with self.assertRaises(ModelOutputInvalidError) as caught:
            await ctx.model.object(
                tier="fast", schema=schema, prompt="x", max_repair_attempts=2
            )
        self.assertEqual(len(client.calls), 3)  # 1 initial + 2 repairs
        self.assertTrue(caught.exception.paths)

    async def test_undeclared_tier_denied(self) -> None:
        agent = define_agent(id="com.example.y", tiers=["fast"], input=In)(lambda ctx: None)
        ctx = make_ctx(FakeClient(), definition=agent)
        with self.assertRaises(ModelTierNotDeclaredError):
            await ctx.model.generate(tier="balanced", prompt="x")


class StubAndLogTests(unittest.IsolatedAsyncioTestCase):
    async def test_m3_stubs_raise_unsupported(self) -> None:
        # M3+M4 surfaces are implemented (memory/artifacts/secrets/context
        # are covered in test_m4.py); input-request and child spawn remain
        # honest UnsupportedError stubs (M5+).
        def responder(method: str, params: dict[str, Any], n: int) -> Any:
            if method == "secret.get":
                return {"handle_id": "handle-1", "labels": ["secret"]}
            if method.startswith("memory."):
                return {"key": params.get("key"), "version": "v1", "value": {"v": 1}, "labels": []}
            if method == "artifact.put":
                import hashlib

                return {"artifact_id": "art-1", "sha256": hashlib.sha256(b"{}").hexdigest(), "bytes": 2}
            return {}

        client = FakeClient(responder)
        ctx = make_ctx(client)
        got = await ctx.memory.user.get("key")
        self.assertIsNotNone(got)
        assert got is not None
        self.assertEqual(got.value, {"v": 1})
        wrote = await ctx.memory.run.put("key", {"v": 1})
        self.assertEqual(wrote.etag, "v1")
        ref = await ctx.artifacts.put({})
        self.assertEqual(ref.artifact_id, "art-1")
        handle = await ctx.secrets.get("crm/api_key")
        self.assertIsNotNone(handle)
        assert handle is not None
        self.assertEqual(handle.to_wire(), {"$secret_ref": "handle-1"})
        methods = [m for m, _p, _k in client.calls]
        self.assertEqual(methods, ["memory.get", "memory.put", "artifact.put", "secret.get"])
        with self.assertRaises(UnsupportedError):
            await ctx.request_input(key="k")
        # M5: spawn_child is wire-backed; an unpinned ref fails pre-wire.
        with self.assertRaises(AgentValidationError):
            await ctx.spawn_child("child")
        # checkpoint is legal only in checkpoint mode (App.C).
        with self.assertRaises(PermissionDeniedError):
            await ctx.checkpoint({"cursor": "1"})
        async with ctx.scope():
            pass
        self.assertEqual(ctx.patched("anything"), False)

    async def test_log_schedules_notification(self) -> None:
        client = FakeClient()
        ctx = make_ctx(client)
        ctx.log("info", "hello", {"answer": 42})
        ctx.metrics.emit("metric.name", 1, labels={"outcome": "ok"})
        ctx.status.set({"title": "working", "detail": "step 1"})
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        methods = [m for m, _ in client.notifications]
        self.assertEqual(methods, ["log", "metric", "status.set"])
        self.assertEqual(client.notifications[0][1]["message"], "hello")


class StreamCreditTests(unittest.IsolatedAsyncioTestCase):
    async def test_orphan_chunks_replayed_on_register(self) -> None:
        agent_side, host_side = in_memory_pair()
        agent_ep = Endpoint(agent_side)
        host_ep = Endpoint(host_side)
        await agent_ep.start()
        await host_ep.start()
        try:
            await host_ep.notify(
                "stream.chunk",
                {"stream_id": "s1", "chunk_seq": 0, "data": "a"},
            )
            await host_ep.notify(
                "stream.chunk",
                {"stream_id": "s1", "chunk_seq": 1, "data": "b"},
            )
            await host_ep.notify(
                "stream.end", {"stream_id": "s1", "reason": "completed", "chunk_count": 2}
            )
            await asyncio.sleep(0)
            receiver = agent_ep.register_stream("s1", initial_chunks=4, initial_bytes=1024)
            self.assertEqual(await asyncio.wait_for(receiver.collect(), 5), ["a", "b"])
        finally:
            await agent_ep.close()
            await host_ep.close()

    async def test_zero_credit_chunk_is_quota_error(self) -> None:
        agent_side, host_side = in_memory_pair()
        agent_ep = Endpoint(agent_side)
        host_ep = Endpoint(host_side)
        await agent_ep.start()
        await host_ep.start()
        try:
            receiver = agent_ep.register_stream(
                "s2", initial_chunks=0, initial_bytes=0
            )
            # Host side registers a receiver so the consumer's
            # stream.cancel is routed (not orphan-buffered) and observed.
            host_receiver = host_ep.register_stream(
                "s2", initial_chunks=4, initial_bytes=1024
            )
            await host_ep.notify(
                "stream.chunk",
                {"stream_id": "s2", "chunk_seq": 0, "data": "too much"},
            )
            with self.assertRaises(QuotaExceededError):
                await asyncio.wait_for(receiver.collect(), 5)
            # Consumer must cancel the abusive stream.
            with self.assertRaises(CancelledArpError):
                await asyncio.wait_for(host_receiver.collect(), 5)
        finally:
            await agent_ep.close()
            await host_ep.close()


class M5MultiAgentTests(unittest.IsolatedAsyncioTestCase):
    DIGEST = "a" * 64
    PIN = {"agent_id": "com.example.child", "agent_version": "1.2.3", "content_digest": DIGEST}

    def _responder(self, method: str, params: dict[str, Any], n: int) -> Any:
        if method == "run.spawn_child":
            return {"child_run_id": "child-1", "run_id": "child-1"}
        if method == "agent.call":
            return {"output": {"done": True}}
        if method == "budget.reserve":
            return {"reservation_id": "res-1", "amount_minor": params.get("amount_minor")}
        if method == "budget.query":
            return {"budget_snapshot": {"remaining_minor": 99500, "currency": "USD"}}
        if method == "budget.release":
            return {"released": True}
        if method == "budget.split":
            return {"ok": True}
        return {}

    async def test_spawn_child_exact_pin_wire_and_handle(self) -> None:
        client = FakeClient(self._responder)
        ctx = make_ctx(client)
        handle = await ctx.spawn_child(dict(self.PIN), {"task": "x"}, budget_minor=250, scopes=["web.fetch"])
        self.assertEqual(handle.child_run_id, "child-1")
        method, params, _kw = client.calls[-1]
        self.assertEqual(method, "run.spawn_child")
        self.assertEqual(params["agent_ref"], self.PIN)
        self.assertEqual(params["agent_id"], "com.example.child")
        self.assertEqual(params["budget_cap_minor"], 250)
        self.assertEqual(params["scopes"], ["web.fetch"])
        self.assertEqual(params["input"], {"task": "x"})

    async def test_spawn_child_unpinned_rejected_pre_wire(self) -> None:
        client = FakeClient(self._responder)
        ctx = make_ctx(client)
        with self.assertRaises(AgentValidationError):
            await ctx.spawn_child({"agent_id": "com.example.child"})
        self.assertEqual(client.calls, [])

    async def test_call_agent_exact_pin_returns_output(self) -> None:
        client = FakeClient(self._responder)
        ctx = make_ctx(client)
        out = await ctx.call_agent(dict(self.PIN), {"q": 1}, budget_minor=100)
        self.assertEqual(out, {"done": True})
        method, params, _kw = client.calls[-1]
        self.assertEqual(method, "agent.call")
        self.assertEqual(params["budget_cap_minor"], 100)

    async def test_budget_reserve_release_query_split(self) -> None:
        client = FakeClient(self._responder)
        ctx = make_ctx(client)
        reservation = await ctx.budget.reserve(500, "tool")
        self.assertEqual(reservation["reservation_id"], "res-1")
        await reservation["release"]()
        snap = await ctx.budget.query()
        self.assertEqual(snap["remaining_minor"], 99500)
        remaining = await ctx.budget.remaining()
        self.assertEqual(remaining, 99500)
        await ctx.budget.split("child-9", 250)
        methods = [m for m, _p, _k in client.calls]
        self.assertEqual(methods, ["budget.reserve", "budget.release", "budget.query", "budget.query", "budget.split"])


if __name__ == "__main__":
    unittest.main()
