"""M3 semantics tests with fake transports/clocks (no real long sleeps).

Covers: timer.start wire + replay, wait_for group races with loser
cancellation, approval deny/expire/timeout mapping, saga LIFO + failure
subcode, parallel declared-order under reversed completion, scope
timeout child cancellation, shield completion under outer cancel,
patched markers, checkpoint save/resume, and continue_as_new.
"""

from __future__ import annotations

import asyncio
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from agentstore_agent import (
    AgentContext,
    ApprovalResult,
    ContinueAsNewSignal,
    define_agent,
    define_signal,
)
from agentstore_agent.errors import (
    AgentStoreError,
    AgentValidationError,
    ApprovalDeniedError,
    ApprovalExpiredError,
    ApprovalTimeoutError,
    PermissionDeniedError,
    SagaIncompleteError,
    StepFailedError,
    StepTimeoutError,
    WaitTimeoutError,
    error_body_from_wire,
)

ANCHOR = datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)


class FakeClient:
    """Records requests; responder(method, params, n) -> result or raises."""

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

    def methods(self) -> list[str]:
        return [m for m, _p, _k in self.calls]

    def params_for(self, method: str) -> list[dict[str, Any]]:
        return [p for m, p, _k in self.calls if m == method]


def make_ctx(client: Any = None, **kwargs: Any) -> AgentContext:
    meta = kwargs.pop("meta", {"run_id": "run-1", "attempt": 1})
    return AgentContext(
        client if client is not None else FakeClient(),
        input_data=kwargs.pop("input_data", {"text": "hi"}),
        meta=meta,
        anchor=kwargs.pop("anchor", ANCHOR),
        **kwargs,
    )


async def _until(predicate: Any, ticks: int = 100) -> None:
    for _ in range(ticks):
        if predicate():
            return
        await asyncio.sleep(0)
    raise AssertionError("condition not reached after yields")


class SleepTests(unittest.IsolatedAsyncioTestCase):
    async def test_sleep_wire_delay_ms_authoritative(self) -> None:
        def responder(method: str, params: dict[str, Any], n: int) -> Any:
            return {"timer_id": params.get("timer_id"), "status": "completed", "fired_at": "2026-12-09T12:00:05Z"}

        client = FakeClient(responder)
        ctx = make_ctx(client)
        await ctx.sleep(5000)
        self.assertEqual(client.methods(), ["timer.start"])
        self.assertEqual(client.calls[0][1]["delay_ms"], 5000)
        self.assertEqual(ctx.now(), datetime(2026, 12, 9, 12, 0, 5, tzinfo=timezone.utc))

    async def test_sleep_until_past_and_zero_emit_no_timer(self) -> None:
        client = FakeClient()
        ctx = make_ctx(client)
        await ctx.sleep(0)
        await ctx.sleep_until(ANCHOR - timedelta(seconds=1))
        self.assertEqual(client.calls, [])

    async def test_sleep_until_uses_anchored_now(self) -> None:
        client = FakeClient(lambda m, p, n: {"status": "completed", "fired_at": "2026-12-09T12:00:02Z"})
        ctx = make_ctx(client)
        await ctx.sleep_until(ANCHOR + timedelta(seconds=2))
        self.assertEqual(client.calls[0][1]["delay_ms"], 2000)
        self.assertEqual(client.calls[0][1]["wake_at"], "2026-12-09T12:00:02Z")

    async def test_sleep_replay_from_history_no_wire_no_wait(self) -> None:
        client = FakeClient()
        ctx = make_ctx(
            client,
            history_events=[
                {
                    "kind": "timer.fired",
                    "step_path": "timer#0",
                    "payload": {"timer_id": "t-1", "fired_at": "2026-12-09T12:01:00Z"},
                }
            ],
        )
        await asyncio.wait_for(ctx.sleep(60000), timeout=5)
        self.assertEqual(client.calls, [])
        self.assertEqual(ctx.now(), datetime(2026, 12, 9, 12, 1, 0, tzinfo=timezone.utc))

    async def test_sleep_pending_resolves_on_timer_fired_injection(self) -> None:
        def responder(method: str, params: dict[str, Any], n: int) -> Any:
            return {"timer_id": "srv-timer-9", "status": "pending"}

        client = FakeClient(responder)
        ctx = make_ctx(client)
        task = asyncio.ensure_future(ctx.sleep(5000))
        await _until(lambda: len(client.calls) == 1)
        ctx.deliver_notification(
            "timer.fired",
            {"timer_id": "srv-timer-9", "fired_at": "2026-12-09T12:00:05Z"},
        )
        await asyncio.wait_for(task, timeout=5)
        self.assertEqual(ctx.now(), datetime(2026, 12, 9, 12, 0, 5, tzinfo=timezone.utc))


def _race_responder(method: str, params: dict[str, Any], n: int) -> Any:
    if method == "signal.wait":
        return {"wait_id": params.get("wait_id"), "status": "pending"}
    if method == "timer.start":
        return {"timer_id": params.get("timer_id"), "wait_id": params.get("wait_id"), "status": "pending"}
    return {}


class WaitTests(unittest.IsolatedAsyncioTestCase):
    async def test_race_signal_wins_timeout_loser_cancelled(self) -> None:
        client = FakeClient(_race_responder)
        ctx = make_ctx(client)
        ref = define_signal("invoice.paid")
        task = asyncio.ensure_future(ctx.wait_for(ref, timeout=60000))
        await _until(lambda: len(client.calls) >= 2)
        signal_params = client.params_for("signal.wait")[0]
        timer_params = client.params_for("timer.start")[0]
        self.assertEqual(signal_params["group_id"], timer_params["group_id"])
        ctx.deliver_notification(
            "signal.deliver",
            {
                "wait_id": signal_params["wait_id"],
                "signal_name": "invoice.paid",
                "payload": {"invoice_id": "inv-1"},
            },
        )
        result = await asyncio.wait_for(task, timeout=5)
        self.assertEqual(result.source_kind, "signal")
        self.assertEqual(result.source_id, "invoice.paid")
        self.assertEqual(result.value, {"invoice_id": "inv-1"})
        self.assertIn("wait.cancel", client.methods())
        cancel_params = client.params_for("wait.cancel")
        self.assertEqual(cancel_params[0]["wait_id"], timer_params["wait_id"])
        self.assertIn("timer.cancel", client.methods())

    async def test_race_timeout_wins_signal_loser_cancelled(self) -> None:
        client = FakeClient(_race_responder)
        ctx = make_ctx(client)
        task = asyncio.ensure_future(ctx.wait_for(ctx.signal("invoice.paid"), timeout=60000))
        await _until(lambda: len(client.calls) >= 2)
        timer_params = client.params_for("timer.start")[0]
        signal_params = client.params_for("signal.wait")[0]
        ctx.deliver_notification(
            "timer.fired",
            {"timer_id": timer_params["timer_id"], "fired_at": "2026-12-09T12:01:00Z"},
        )
        result = await asyncio.wait_for(task, timeout=5)
        self.assertEqual(result.source_kind, "timeout")
        cancel_params = client.params_for("wait.cancel")
        self.assertTrue(any(p["wait_id"] == signal_params["wait_id"] for p in cancel_params))

    async def test_signal_wait_for_timeout_raises_wait_timeout(self) -> None:
        client = FakeClient(_race_responder)
        ctx = make_ctx(client)
        ref = define_signal("invoice.paid")
        task = asyncio.ensure_future(ctx.signal.wait_for(ref, timeout=60000))
        await _until(lambda: len(client.calls) >= 2)
        timer_params = client.params_for("timer.start")[0]
        ctx.deliver_notification(
            "timer.fired",
            {"timer_id": timer_params["timer_id"], "fired_at": "2026-12-09T12:01:00Z"},
        )
        with self.assertRaises(WaitTimeoutError):
            await asyncio.wait_for(task, timeout=5)

    async def test_wait_replay_buffered_signal_no_wire(self) -> None:
        client = FakeClient()
        ctx = make_ctx(
            client,
            history_events=[
                {
                    "kind": "signal.deliver",
                    "payload": {"signal_name": "invoice.paid", "payload": {"invoice_id": "inv-9"}},
                }
            ],
        )
        result = await ctx.wait_for(define_signal("invoice.paid"))
        self.assertEqual(result.value, {"invoice_id": "inv-9"})
        self.assertEqual(client.calls, [])

    async def test_signal_validator_rejects_replay_payload(self) -> None:
        def validator(payload: Any) -> Any:
            return payload if isinstance(payload, dict) else False

        client = FakeClient()
        ctx = make_ctx(
            client,
            history_events=[
                {"kind": "signal.deliver", "payload": {"signal_name": "bad.sig", "payload": "nope"}}
            ],
        )
        with self.assertRaises(AgentValidationError):
            await ctx.wait_for(define_signal("bad.sig", validator=validator))

    async def test_child_await_replay_and_live(self) -> None:
        replay = make_ctx(
            FakeClient(),
            history_events=[
                {
                    "kind": "child.completed",
                    "payload": {"child_run_id": "child-1", "outcome": "completed", "result": {"answer": 42}},
                }
            ],
        )
        self.assertEqual(await replay.child("child-1").result(), {"answer": 42})

        def responder(method: str, params: dict[str, Any], n: int) -> Any:
            return {"child_run_id": params.get("child_run_id"), "status": "pending"}

        client = FakeClient(responder)
        ctx = make_ctx(client)
        task = asyncio.ensure_future(ctx.child("child-2").result())
        await _until(lambda: len(client.calls) == 1)
        ctx.deliver_notification(
            "child.completed",
            {"child_run_id": "child-2", "outcome": "completed", "result": {"answer": 7}},
        )
        self.assertEqual(await asyncio.wait_for(task, timeout=5), {"answer": 7})


class ApprovalTests(unittest.IsolatedAsyncioTestCase):
    async def test_approved_and_actions_passthrough(self) -> None:
        client = FakeClient(lambda m, p, n: {"decision": "approved", "action_id": "act-1"})
        ctx = make_ctx(client)
        actions = [{"id": "go", "label": "Send", "kind": "approve"}]
        result = await ctx.approval.request(
            key="send:1",
            title="Send this?",
            risk="medium",
            actions=actions,
            timeout=timedelta(minutes=2),
            on_timeout="reject",
        )
        self.assertEqual(result.decision, "approved")
        self.assertEqual(result.action_id, "act-1")
        self.assertEqual(result.actions, actions)
        params = client.params_for("approval.request")[0]
        self.assertEqual(params["actions"], actions)
        self.assertEqual(params["timeout_ms"], 120000)

    async def test_denied_raises_and_return_mode(self) -> None:
        client = FakeClient(lambda m, p, n: {"decision": "denied"})
        ctx = make_ctx(client)
        with self.assertRaises(ApprovalDeniedError):
            await ctx.approval.request(key="k1", title="T", on_timeout="reject")
        result = await ctx.approval.request(key="k2", title="T", on_timeout="reject", on_deny="return")
        self.assertEqual(result.decision, "denied")

    async def test_expired_and_timeout_mapping(self) -> None:
        expired_ctx = make_ctx(FakeClient(lambda m, p, n: {"decision": "expired"}))
        with self.assertRaises(ApprovalExpiredError):
            await expired_ctx.approval.request(key="ke", title="T", on_timeout="reject")

        timeout_ctx = make_ctx(FakeClient(lambda m, p, n: {"decision": "timed_out"}))
        with self.assertRaises(ApprovalTimeoutError):
            await timeout_ctx.approval.request(key="kt", title="T", on_timeout="reject")

        return_ctx = make_ctx(FakeClient(lambda m, p, n: {"decision": "timed_out"}))
        result = await return_ctx.approval.request(key="kt", title="T", on_timeout="return_timeout")
        self.assertIsInstance(result, ApprovalResult)
        self.assertEqual(result.decision, "timed_out")

        # Legacy spellings accepted at the edge.
        legacy_ctx = make_ctx(FakeClient(lambda m, p, n: {"decision": "timed_out"}))
        legacy = await legacy_ctx.approval.request(key="kt", title="T", on_timeout="deny")
        self.assertEqual(legacy.decision, "timed_out")

    async def test_wire_timeout_error_return_mode(self) -> None:
        def responder(method: str, params: dict[str, Any], n: int) -> Any:
            raise ApprovalTimeoutError("approval timed out", details={"subcode": "approval_timeout"})

        ctx = make_ctx(FakeClient(responder))
        result = await ctx.approval.request(key="kw", title="T", on_timeout="return_timeout")
        self.assertEqual(result.decision, "timed_out")

    async def test_pending_approval_resolves_on_notification(self) -> None:
        def responder(method: str, params: dict[str, Any], n: int) -> Any:
            return {"approval_id": params.get("approval_id"), "status": "pending"}

        client = FakeClient(responder)
        ctx = make_ctx(client)
        task = asyncio.ensure_future(ctx.approval.request(key="kp", title="T", on_timeout="reject"))
        await _until(lambda: len(client.calls) == 1)
        ctx.deliver_notification(
            "approval.resolved",
            {"approval_id": "kp", "decision": "approved", "action_id": "a9"},
        )
        result = await asyncio.wait_for(task, timeout=5)
        self.assertEqual(result.decision, "approved")
        self.assertEqual(result.action_id, "a9")


class SagaTests(unittest.IsolatedAsyncioTestCase):
    async def test_saga_lifo_and_register_wire(self) -> None:
        client = FakeClient()
        ctx = make_ctx(client)
        order: list[str] = []

        async def comp_a() -> None:
            order.append("a")

        async def comp_b() -> None:
            order.append("b")

        await ctx.saga.add("a", comp_a)
        await ctx.saga.add("b", comp_b)
        self.assertEqual(client.methods(), ["saga.register", "saga.register"])
        await ctx.saga.run_compensations()
        self.assertEqual(order, ["b", "a"])
        self.assertEqual(len(ctx.saga), 0)

    async def test_saga_failure_subcode_and_continues_stack(self) -> None:
        ctx = make_ctx(FakeClient())
        order: list[str] = []

        async def comp_a() -> None:
            order.append("a")

        async def comp_b() -> None:
            order.append("b")
            raise ValueError("boom")

        await ctx.saga.add("a", comp_a)
        await ctx.saga.add("b", comp_b)
        with self.assertRaises(SagaIncompleteError) as caught:
            await ctx.saga.run_compensations()
        self.assertEqual(order, ["b", "a"])
        self.assertEqual(caught.exception.subcode, "saga_incomplete")
        self.assertEqual(caught.exception.details["failed"], ["b"])

    async def test_saga_scope_rolls_back_on_error(self) -> None:
        ctx = make_ctx(FakeClient())
        order: list[str] = []

        async def comp() -> None:
            order.append("comp")

        with self.assertRaisesRegex(ValueError, "body failed"):
            async with ctx.saga.scope():
                await ctx.saga.add("x", comp)
                raise ValueError("body failed")
        self.assertEqual(order, ["comp"])

    async def test_saga_call_form_registers_after_success(self) -> None:
        ctx = make_ctx(FakeClient())
        seen: list[str] = []

        async def book() -> str:
            return "res-1"

        async def release(result: Any = None) -> None:
            seen.append(str(result))

        result = await ctx.saga("reserve", book, compensate=release)
        self.assertEqual(result, "res-1")
        await ctx.saga.run_compensations()
        self.assertEqual(seen, ["res-1"])


class ParallelTests(unittest.IsolatedAsyncioTestCase):
    async def test_parallel_declared_order_under_reversed_completion(self) -> None:
        ctx = make_ctx(FakeClient())
        gate = asyncio.Event()

        async def branch0() -> str:
            await gate.wait()
            return "first"

        async def branch1() -> str:
            gate.set()
            return "second"

        async def branch2() -> str:
            return "third"

        results = await ctx.parallel(branch0, branch1, branch2)
        self.assertEqual(results, ["first", "second", "third"])

    async def test_parallel_items_form(self) -> None:
        ctx = make_ctx(FakeClient())

        async def double(item: int) -> int:
            return item * 2

        self.assertEqual(await ctx.parallel([1, 2, 3], double), [2, 4, 6])

    async def test_parallel_concurrency_cap(self) -> None:
        ctx = make_ctx(FakeClient())
        release = asyncio.Event()
        active = 0
        peak = 0

        def make_branch(i: int) -> Any:
            async def branch() -> int:
                nonlocal active, peak
                active += 1
                peak = max(peak, active)
                try:
                    await release.wait()
                    return i
                finally:
                    active -= 1

            return branch

        task = asyncio.ensure_future(
            ctx.parallel(make_branch(0), make_branch(1), make_branch(2), make_branch(3), concurrency=2)
        )
        await _until(lambda: peak == 2)
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        self.assertEqual(peak, 2)
        release.set()
        self.assertEqual(await asyncio.wait_for(task, timeout=5), [0, 1, 2, 3])

    async def test_parallel_fail_fast_earliest_declared_in_batch(self) -> None:
        ctx = make_ctx(FakeClient())

        async def fail0() -> None:
            raise ValueError("declared-first")

        async def fail1() -> None:
            raise RuntimeError("declared-second")

        with self.assertRaisesRegex(ValueError, "declared-first"):
            await ctx.parallel(fail0, fail1)

    async def test_parallel_no_fail_fast_returns_exceptions_in_slots(self) -> None:
        ctx = make_ctx(FakeClient())

        async def ok() -> str:
            return "ok"

        async def bad() -> None:
            raise ValueError("bad")

        results = await ctx.parallel(ok, bad, fail_fast=False)
        self.assertEqual(results[0], "ok")
        self.assertIsInstance(results[1], ValueError)

    async def test_race_and_any_cancel_losers(self) -> None:
        ctx = make_ctx(FakeClient())
        cancelled = asyncio.Event()

        async def loser() -> str:
            try:
                await asyncio.Event().wait()
                return "loser"
            except asyncio.CancelledError:
                cancelled.set()
                raise

        async def winner() -> str:
            return "winner"

        self.assertEqual(await ctx.race(loser, winner), "winner")
        self.assertTrue(cancelled.is_set())

        async def failing() -> None:
            raise ValueError("nope")

        self.assertEqual(await ctx.any(failing, winner), "winner")
        self.assertEqual(await ctx.all(winner, winner), ["winner", "winner"])


class ScopeShieldTests(unittest.IsolatedAsyncioTestCase):
    async def test_scope_timeout_cancels_children(self) -> None:
        ctx = make_ctx(FakeClient())
        started = asyncio.Event()
        cancelled = asyncio.Event()

        async def child() -> None:
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise

        with self.assertRaises(StepTimeoutError):
            async with ctx.scope(timeout=timedelta(milliseconds=20)):
                ctx.spawn(child)
                await started.wait()
                await asyncio.Event().wait()
        self.assertTrue(cancelled.is_set())

    async def test_scope_exit_cancels_dangling_child(self) -> None:
        ctx = make_ctx(FakeClient())
        cancelled = asyncio.Event()

        async def child() -> None:
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise

        async with ctx.scope():
            ctx.spawn(child)
            await asyncio.sleep(0)
        self.assertTrue(cancelled.is_set())

    async def test_shield_fn_completes_under_outer_cancel(self) -> None:
        ctx = make_ctx(FakeClient())
        release = asyncio.Event()
        done = asyncio.Event()

        async def cleanup() -> str:
            await release.wait()
            done.set()
            return "cleaned"

        async def protected() -> str:
            return await ctx.shield(cleanup)

        task = asyncio.ensure_future(protected())
        await _until(lambda: len(ctx._background_tasks) > 0)
        await asyncio.sleep(0)
        task.cancel()
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        release.set()
        with self.assertRaises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=5)
        self.assertTrue(done.is_set())

    async def test_shield_context_manager_step_completes_under_cancel(self) -> None:
        ctx = make_ctx(FakeClient())
        release = asyncio.Event()
        done = asyncio.Event()

        async def work() -> str:
            await release.wait()
            done.set()
            return "ok"

        async def protected() -> str:
            async with ctx.shield():
                return await ctx.step("cleanup", work)

        task = asyncio.ensure_future(protected())
        await _until(lambda: done.is_set() is False and len(ctx._background_tasks) > 0)
        await asyncio.sleep(0)
        task.cancel()
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        release.set()
        with self.assertRaises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=5)
        self.assertTrue(done.is_set())


class PatchedCheckpointContinueTests(unittest.IsolatedAsyncioTestCase):
    async def test_patched_from_run_context_and_marker_flush_order(self) -> None:
        client = FakeClient()
        ctx = make_ctx(client, meta={"run_id": "r", "attempt": 1, "patched_set": ["v2"]})
        self.assertTrue(ctx.patched("v2"))
        self.assertFalse(ctx.patched("v1"))

        async def work() -> str:
            return "done"

        self.assertEqual(await ctx.step("work", work), "done")
        self.assertEqual(client.methods()[:2], ["patch.marker", "patch.marker"])
        self.assertEqual(client.params_for("patch.marker")[0]["patch_id"], "v2")
        self.assertEqual(client.params_for("patch.marker")[0]["patched"], True)

    async def test_patched_replay_recorded_marker_wins(self) -> None:
        client = FakeClient()
        ctx = make_ctx(
            client,
            meta={"run_id": "r", "attempt": 1, "patched_set": ["v2"]},
            history_events=[
                {"kind": "patch.marker", "payload": {"patch_id": "v2", "patched": False}}
            ],
        )
        self.assertFalse(ctx.patched("v2"))

        async def work() -> str:
            return "done"

        await ctx.step("work", work)
        self.assertEqual(client.params_for("patch.marker"), [])

    async def test_checkpoint_save_wire_and_resume(self) -> None:
        client = FakeClient(lambda m, p, n: {"checkpoint_id": "cp-1"})
        ctx = make_ctx(client, meta={"run_id": "r", "attempt": 1, "execution_mode": "checkpoint"})
        state = await ctx.checkpoint({"cursor": "2"})
        self.assertEqual(state, {"cursor": "2"})
        self.assertEqual(client.methods(), ["checkpoint.save"])
        self.assertEqual(client.params_for("checkpoint.save")[0]["payload"], {"cursor": "2"})
        self.assertEqual(ctx.last_checkpoint, {"cursor": "2"})

        resume_client = FakeClient()
        resumed = make_ctx(
            resume_client,
            meta={"run_id": "r", "attempt": 2, "execution_mode": "checkpoint"},
            checkpoint_state={"cursor": "1"},
        )
        restored = await resumed.checkpoint({"cursor": "9"})
        self.assertEqual(restored, {"cursor": "1"})
        self.assertEqual(resume_client.calls, [])

    async def test_checkpoint_mode_disables_step_memoization(self) -> None:
        calls: list[str] = []

        async def work() -> str:
            calls.append("ran")
            return "fresh"

        durable = make_ctx(FakeClient(), history_cache={"work#0": "recorded"})
        self.assertEqual(await durable.step("work", work), "recorded")
        self.assertEqual(calls, [])

        agent = define_agent(id="com.example.ckpt", execution_mode="checkpoint")(lambda c: None)
        checkpoint_ctx = make_ctx(
            FakeClient(),
            definition=agent,
            history_cache={"work#0": "recorded"},
        )
        self.assertEqual(checkpoint_ctx.execution_mode, "checkpoint")
        self.assertEqual(await checkpoint_ctx.step("work", work), "fresh")
        self.assertEqual(calls, ["ran"])

    async def test_checkpoint_in_durable_mode_denied(self) -> None:
        ctx = make_ctx(FakeClient())
        with self.assertRaises(PermissionDeniedError):
            await ctx.checkpoint({"cursor": "1"})

    async def test_continue_as_new_wire_and_signal(self) -> None:
        client = FakeClient(lambda m, p, n: {"new_run_id": "run-2"})
        ctx = make_ctx(client)
        with self.assertRaises(ContinueAsNewSignal) as caught:
            await ctx.continue_as_new({"phase": "deliver"}, carry_memory=True)
        self.assertEqual(caught.exception.state, {"phase": "deliver"})
        self.assertEqual(caught.exception.new_run_id, "run-2")
        self.assertTrue(caught.exception.carry_memory)
        self.assertFalse(caught.exception.carry_budget)
        params = client.params_for("run.continue_as_new")[0]
        self.assertEqual(params["carry"], {"memory": True, "budget": False})
        self.assertEqual(params["state"], {"phase": "deliver"})

    async def test_continue_as_new_inside_step_rejected(self) -> None:
        ctx = make_ctx(FakeClient())

        async def bad() -> None:
            await ctx.continue_as_new({"x": 1})

        with self.assertRaises(AgentValidationError):
            await ctx.step("bad", bad)


class ErrorMappingTests(unittest.TestCase):
    def test_subcode_maps_to_typed_class_preserving_code(self) -> None:
        timeout_err = error_body_from_wire(
            {"code": "approval_expired", "message": "x", "details": {"subcode": "approval_timeout"}}
        )
        self.assertIsInstance(timeout_err, ApprovalTimeoutError)
        self.assertEqual(timeout_err.code, "approval_expired")
        self.assertEqual(timeout_err.subcode, "approval_timeout")

        saga_err = error_body_from_wire(
            {"code": "internal", "message": "x", "details": {"subcode": "saga_incomplete"}}
        )
        self.assertIsInstance(saga_err, SagaIncompleteError)
        self.assertEqual(saga_err.subcode, "saga_incomplete")

        wait_err = error_body_from_wire(
            {"code": "deadline_exceeded", "message": "x", "details": {"subcode": "wait_timeout"}}
        )
        self.assertIsInstance(wait_err, WaitTimeoutError)

    def test_saga_incomplete_defaults(self) -> None:
        err = SagaIncompleteError("incomplete")
        self.assertEqual(err.code, "internal")
        self.assertEqual(err.subcode, "saga_incomplete")
        self.assertIsInstance(err, AgentStoreError)


if __name__ == "__main__":
    unittest.main()
