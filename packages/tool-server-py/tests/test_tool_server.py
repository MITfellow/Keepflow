"""Dispatch tests: tiers/replay, dry-run, validation, deadline, progress."""

from __future__ import annotations

import asyncio
import sys
import time
import unittest
from dataclasses import dataclass
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from agentstore_tool_server import (
    IdempotencyStore,
    ToolContext,
    ToolServer,
    define_tool,
)


@dataclass
class EchoIn:
    text: str
    loud: bool = False


class TierReplayTests(unittest.IsolatedAsyncioTestCase):
    async def test_idempotent_replays_with_key(self) -> None:
        counts = {"n": 0}

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            counts["n"] += 1
            return {"n": counts["n"]}

        tool = define_tool(name="t.idem", handler=handler, idempotency="idempotent")
        server = ToolServer([tool])
        req = {"tool_id": "t.idem", "args": {}, "idempotency_key": "k1"}
        first = await server.call(req)
        second = await server.call(req)
        self.assertTrue(first["ok"])
        self.assertFalse(first["replayed"])
        self.assertTrue(second["ok"])
        self.assertTrue(second["replayed"])
        self.assertEqual(second["result"], {"n": 1})
        self.assertEqual(counts["n"], 1)

    async def test_same_key_different_args_executes_again(self) -> None:
        # L-6: args fingerprint mixes into the effective store key, so the
        # same caller key with different arguments must not replay; the
        # same arguments in different key order still replay.
        counts = {"n": 0}

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            counts["n"] += 1
            return {"n": counts["n"], "echo": args.get("text")}

        tool = define_tool(name="t.fp", handler=handler, idempotency="idempotent")
        server = ToolServer([tool])
        first = await server.call({"tool_id": "t.fp", "args": {"text": "a"}, "idempotency_key": "k"})
        other = await server.call({"tool_id": "t.fp", "args": {"text": "b"}, "idempotency_key": "k"})
        self.assertFalse(other["replayed"])
        self.assertEqual(other["result"], {"n": 2, "echo": "b"})
        again = await server.call({"tool_id": "t.fp", "args": {"text": "a"}, "idempotency_key": "k"})
        self.assertTrue(again["replayed"])
        self.assertEqual(again["result"], first["result"])
        self.assertEqual(counts["n"], 2)

    async def test_idempotent_without_key_executes_each_time(self) -> None:
        counts = {"n": 0}

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            counts["n"] += 1
            return {"n": counts["n"]}

        server = ToolServer([define_tool(name="t.nokey", handler=handler)])
        await server.call({"tool_id": "t.nokey", "args": {}})
        await server.call({"tool_id": "t.nokey", "args": {}})
        self.assertEqual(counts["n"], 2)

    async def test_idempotent_with_key_requires_key(self) -> None:
        counts = {"n": 0}

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            counts["n"] += 1
            return {"n": counts["n"]}

        tool = define_tool(
            name="t.keyed", handler=handler, idempotency="idempotent_with_key"
        )
        server = ToolServer([tool])
        missing = await server.call({"tool_id": "t.keyed", "args": {}})
        self.assertFalse(missing["ok"])
        self.assertEqual(missing["error"]["code"], "idempotency_key_required")
        self.assertEqual(counts["n"], 0)
        req = {"tool_id": "t.keyed", "args": {}, "idempotency_key": "k9"}
        await server.call(req)
        replay = await server.call(req)
        self.assertTrue(replay["replayed"])
        self.assertEqual(counts["n"], 1)

    async def test_non_idempotent_always_executes_and_counts_stats(self) -> None:
        counts = {"n": 0}

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            counts["n"] += 1
            return {"n": counts["n"]}

        tool = define_tool(
            name="t.onceonly", handler=handler, idempotency="non_idempotent"
        )
        server = ToolServer([tool])
        req = {"tool_id": "t.onceonly", "args": {}, "idempotency_key": "same"}
        await server.call(req)
        second = await server.call(req)
        self.assertEqual(counts["n"], 2)
        self.assertFalse(second["replayed"])
        stats = server.stats()["t.onceonly"]
        self.assertEqual(stats["executions"], 2)
        self.assertEqual(stats["replays"], 0)

    async def test_idempotency_ttl_expiry_with_injected_clock(self) -> None:
        now = [1000.0]
        counts = {"n": 0}

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            counts["n"] += 1
            return {"n": counts["n"]}

        tool = define_tool(name="t.ttl", handler=handler, idempotency="idempotent")
        server = ToolServer(
            [tool], clock=lambda: now[0], idempotency_ttl_s=10.0
        )
        req = {"tool_id": "t.ttl", "args": {}, "idempotency_key": "k"}
        await server.call(req)
        replay = await server.call(req)
        self.assertTrue(replay["replayed"])
        self.assertEqual(counts["n"], 1)
        now[0] += 11.0
        fresh = await server.call(req)
        self.assertFalse(fresh["replayed"])
        self.assertEqual(counts["n"], 2)


class DryRunTests(unittest.IsolatedAsyncioTestCase):
    async def test_mutating_tool_without_dry_handler_is_simulated(self) -> None:
        counts = {"n": 0}

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            counts["n"] += 1
            return {"real": True}

        tool = define_tool(name="t.write", handler=handler, risk="write")
        server = ToolServer([tool])
        env = await server.call(
            {"tool_id": "t.write", "args": {}, "dry_run": True}
        )
        self.assertTrue(env["ok"])
        self.assertTrue(env["dry_run"])
        self.assertEqual(env["result"], {"dry_run": True})
        self.assertEqual(counts["n"], 0)

    async def test_read_tool_executes_in_dry_run_with_ctx_flag(self) -> None:
        seen: list[bool] = []

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            seen.append(ctx.dry_run)
            return {"value": 3}

        tool = define_tool(name="t.read", handler=handler, risk="read")
        server = ToolServer([tool])
        env = await server.call({"tool_id": "t.read", "args": {}, "dry_run": True})
        self.assertEqual(env["result"], {"value": 3})
        self.assertEqual(seen, [True])

    async def test_dry_run_handler_preferred_and_real_not_run(self) -> None:
        counts = {"real": 0, "dry": 0}

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            counts["real"] += 1
            return {"real": True}

        async def dry(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            counts["dry"] += 1
            return {"preview": args.get("x")}

        tool = define_tool(
            name="t.preview", handler=handler, risk="write", dry_run=dry
        )
        server = ToolServer([tool])
        env = await server.call(
            {"tool_id": "t.preview", "args": {"x": 7}, "dry_run": True}
        )
        self.assertEqual(env["result"], {"preview": 7})
        self.assertEqual(counts, {"real": 0, "dry": 1})

    async def test_dry_run_does_not_populate_idempotency_store(self) -> None:
        counts = {"n": 0}

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            counts["n"] += 1
            return {"n": counts["n"]}

        tool = define_tool(name="t.drykey", handler=handler, risk="read")
        server = ToolServer([tool])
        req = {"tool_id": "t.drykey", "args": {}, "idempotency_key": "k"}
        dry_env = await server.call({**req, "dry_run": True})
        self.assertTrue(dry_env["ok"])
        real_env = await server.call(req)
        self.assertFalse(real_env["replayed"])
        self.assertEqual(counts["n"], 2)


class ValidationAndErrorTests(unittest.IsolatedAsyncioTestCase):
    async def test_unknown_tool_not_found(self) -> None:
        server = ToolServer([])
        env = await server.call({"tool_id": "nope", "args": {}})
        self.assertFalse(env["ok"])
        self.assertEqual(env["error"]["code"], "not_found")
        self.assertEqual(env["tool_id"], "nope")

    async def test_missing_tool_name_invalid_request(self) -> None:
        server = ToolServer([])
        env = await server.call({"args": {}})
        self.assertFalse(env["ok"])
        self.assertEqual(env["error"]["code"], "invalid_request")

    async def test_non_dict_args_validation_error_handler_not_run(self) -> None:
        counts = {"n": 0}

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            counts["n"] += 1
            return {}

        server = ToolServer([define_tool(name="t.args", handler=handler)])
        for bad in (["x"], "text", 3):
            env = await server.call({"tool_id": "t.args", "args": bad})
            self.assertEqual(env["error"]["code"], "invalid_argument")
        self.assertEqual(counts["n"], 0)

    async def test_dataclass_required_field_validation(self) -> None:
        counts = {"n": 0}

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            counts["n"] += 1
            return {"text": args["text"]}

        tool = define_tool(name="t.dc", handler=handler, input=EchoIn)
        server = ToolServer([tool])
        bad = await server.call({"tool_id": "t.dc", "args": {"loud": True}})
        self.assertEqual(bad["error"]["code"], "invalid_argument")
        self.assertIn("text", bad["error"]["message"])
        good = await server.call({"tool_id": "t.dc", "args": {"text": "hi"}})
        self.assertTrue(good["ok"])
        self.assertEqual(counts["n"], 1)

    async def test_dict_schema_required_and_additional_properties(self) -> None:
        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            return {"ok": True}

        schema = {
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
            "additionalProperties": False,
        }
        tool = define_tool(name="t.schema", handler=handler, input=schema)
        server = ToolServer([tool])
        missing = await server.call({"tool_id": "t.schema", "args": {}})
        self.assertEqual(missing["error"]["code"], "invalid_argument")
        extra = await server.call(
            {"tool_id": "t.schema", "args": {"text": "x", "bogus": 1}}
        )
        self.assertEqual(extra["error"]["code"], "invalid_argument")
        self.assertIn("bogus", extra["error"]["message"])

    async def test_handler_exception_is_tool_failed(self) -> None:
        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            raise RuntimeError("kaboom")

        server = ToolServer([define_tool(name="t.boom", handler=handler)])
        env = await server.call({"tool_id": "t.boom", "args": {}})
        self.assertFalse(env["ok"])
        self.assertEqual(env["error"]["code"], "tool_failed")
        self.assertEqual(env["error"]["error_type"], "RuntimeError")
        self.assertIn("kaboom", env["error"]["message"])

    async def test_non_dict_handler_result_is_tool_failed(self) -> None:
        async def handler(ctx: ToolContext, args: dict[str, Any]) -> Any:
            return ["not", "a", "dict"]

        server = ToolServer([define_tool(name="t.list", handler=handler)])
        env = await server.call({"tool_id": "t.list", "args": {}})
        self.assertEqual(env["error"]["code"], "tool_failed")


class DeadlineAndProgressTests(unittest.IsolatedAsyncioTestCase):
    async def test_deadline_exceeded_cancels_handler(self) -> None:
        cancelled: list[bool] = []

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            try:
                await asyncio.sleep(30)
            except asyncio.CancelledError:
                cancelled.append(True)
                raise
            return {}

        tool = define_tool(name="t.slow", handler=handler, timeout_ms=50)
        server = ToolServer([tool])
        started = time.monotonic()
        env = await server.call({"tool_id": "t.slow", "args": {}})
        elapsed = time.monotonic() - started
        self.assertFalse(env["ok"])
        self.assertEqual(env["error"]["code"], "deadline_exceeded")
        self.assertTrue(env["error"]["retryable"])
        self.assertEqual(cancelled, [True])
        self.assertLess(elapsed, 5.0)
        self.assertEqual(server.stats()["t.slow"]["deadline_exceeded"], 1)

    async def test_request_deadline_wins_over_tool_timeout(self) -> None:
        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            await asyncio.sleep(30)
            return {}

        tool = define_tool(name="t.slow2", handler=handler, timeout_ms=60000)
        server = ToolServer([tool])
        env = await server.call(
            {"tool_id": "t.slow2", "args": {}, "deadline_ms": 50}
        )
        self.assertEqual(env["error"]["code"], "deadline_exceeded")

    async def test_ctx_deadline_and_key_visible_to_handler(self) -> None:
        seen: dict[str, Any] = {}

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            seen["deadline"] = ctx.deadline
            seen["key"] = ctx.idempotency_key
            seen["labels"] = list(ctx.labels)
            seen["timeout_ms"] = ctx.timeout_ms
            return {}

        tool = define_tool(name="t.ctx", handler=handler, timeout_ms=5000)
        server = ToolServer([tool])
        before = time.time() * 1000.0
        await server.call(
            {
                "tool_id": "t.ctx",
                "args": {},
                "idempotency_key": "kk",
                "labels": ["tainted"],
            }
        )
        self.assertIsInstance(seen["deadline"], float)
        self.assertGreater(seen["deadline"], before)
        self.assertLessEqual(seen["deadline"], before + 6000.0)
        self.assertEqual(seen["key"], "kk")
        self.assertEqual(seen["labels"], ["tainted"])
        self.assertEqual(seen["timeout_ms"], 5000.0)

    async def test_absolute_deadline_in_past_exceeded(self) -> None:
        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            await asyncio.sleep(30)
            return {}

        server = ToolServer([define_tool(name="t.abs", handler=handler)])
        past_ms = time.time() * 1000.0 - 1000.0
        env = await server.call(
            {"tool_id": "t.abs", "args": {}, "deadline": past_ms}
        )
        self.assertEqual(env["error"]["code"], "deadline_exceeded")

    async def test_absolute_iso_deadline_allows_fast_handler(self) -> None:
        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            return {"fast": True}

        server = ToolServer([define_tool(name="t.abs2", handler=handler)])
        future_iso = time.strftime(
            "%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 3600)
        )
        env = await server.call(
            {"tool_id": "t.abs2", "args": {}, "deadline": future_iso}
        )
        self.assertTrue(env["ok"])
        self.assertEqual(env["result"], {"fast": True})

    async def test_progress_order_in_envelope_and_callback(self) -> None:
        streamed: list[tuple[str, Any]] = []

        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            ctx.progress("first")
            ctx.progress({"step": 2})
            ctx.progress("third")
            return {"done": True}

        tool = define_tool(name="t.prog", handler=handler)
        server = ToolServer(
            [tool],
            on_progress=lambda tool_id, msg: streamed.append((tool_id, msg)),
        )
        env = await server.call({"tool_id": "t.prog", "args": {}})
        self.assertEqual(env["progress"], ["first", {"step": 2}, "third"])
        self.assertEqual(
            streamed,
            [("t.prog", "first"), ("t.prog", {"step": 2}), ("t.prog", "third")],
        )


class DefineToolFormTests(unittest.TestCase):
    def test_decorator_forms(self) -> None:
        @define_tool(name="t.decorated", input=EchoIn)
        async def decorated(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            return {}

        self.assertEqual(decorated.name, "t.decorated")
        self.assertIsNotNone(decorated.handler)
        self.assertIs(decorated.input_spec, EchoIn)

        @define_tool
        async def bare(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            return {}

        self.assertEqual(bare.name, "bare")
        self.assertIsNotNone(bare.handler)

    def test_invalid_declarations_rejected(self) -> None:
        with self.assertRaises(TypeError):
            define_tool()
        with self.assertRaises(ValueError):
            define_tool(name="t.bad", idempotency="sometimes")
        with self.assertRaises(ValueError):
            define_tool(name="t.bad2", risk="spicy")
        with self.assertRaises(ValueError):
            define_tool(name="t.bad3", taint_returns="mystery")

    def test_duplicate_registration_rejected(self) -> None:
        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            return {}

        tool = define_tool(name="t.dup", handler=handler)
        server = ToolServer([tool])
        with self.assertRaises(ValueError):
            server.register(tool)

    def test_tool_def_dict_and_dataclass_schema(self) -> None:
        async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
            return {}

        tool = define_tool(
            name="t.meta",
            handler=handler,
            input=EchoIn,
            risk="read",
            taint_returns="pii",
            timeout_ms=250,
        )
        as_dict = tool.to_dict()
        self.assertEqual(as_dict["idempotency"], "idempotent")
        self.assertEqual(as_dict["taint_returns"], "pii")
        self.assertEqual(as_dict["input_schema"]["required"], ["text"])
        self.assertEqual(
            as_dict["input_schema"]["properties"]["text"], {"type": "string"}
        )
        self.assertEqual(
            as_dict["input_schema"]["properties"]["loud"], {"type": "boolean"}
        )


class IdempotencyStoreTests(unittest.TestCase):
    def test_put_get_expiry_and_copy_isolation(self) -> None:
        now = [0.0]
        store = IdempotencyStore(ttl_s=5.0, clock=lambda: now[0])
        store.put("t", "k", {"v": [1]})
        got = store.get("t", "k")
        self.assertEqual(got, {"v": [1]})
        assert got is not None
        got["v"].append(2)
        self.assertEqual(store.get("t", "k"), {"v": [1]})
        now[0] = 6.0
        self.assertIsNone(store.get("t", "k"))
        self.assertEqual(len(store), 0)


if __name__ == "__main__":
    unittest.main()
