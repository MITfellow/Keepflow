"""agentstore-test harness self-tests (unittest, stdlib only).

Drives real ``agentstore_agent.serve()`` agents against the harness
FakeHost over in-memory transports. Run from packages/test-py:
``python -m unittest discover -s tests``.
"""

from __future__ import annotations

import asyncio
import sys
import unittest
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sdk-py" / "src"))

from agentstore_agent import ApprovalDeniedError, define_agent, define_tool  # noqa: E402
from agentstore_test import TestHarness, scripted_model, verify_crash_resilience  # noqa: E402

EchoFirst = define_tool(name="echo.first", idempotency="idempotent")
EchoSecond = define_tool(name="echo.second", idempotency="idempotent")
SummarizeTool = define_tool(name="text.summarize", idempotency="idempotent_with_key")


@define_agent(id="com.example.hello", version="1.0.0", tiers=["fast"])
async def hello_agent(ctx: Any) -> dict[str, Any]:
    result = await ctx.model.generate(tier="fast", prompt=f"say:{ctx.input['text']}")
    text = result.text if hasattr(result, "text") else str(result)
    return {"echo": text}


@define_agent(
    id="com.example.tool-retry", version="1.0.0", tools=[SummarizeTool]
)
async def tool_retry_agent(ctx: Any) -> dict[str, Any]:
    out = await ctx.step(
        "summarize",
        lambda c: c.tools.call(
            SummarizeTool, {"text": ctx.input["text"]}, idempotency_key="send-1"
        ),
        retry={"max_attempts": 3},
    )
    return {"summary": out["summary"]}


@define_agent(id="com.example.approver", version="1.0.0")
async def approver_agent(ctx: Any) -> dict[str, Any]:
    try:
        res = await ctx.approval.request(
            key="send:1", title="Send this?", preview="hello body", timeout_ms=60000
        )
        return {"outcome": "approved", "decision": res.decision}
    except ApprovalDeniedError:
        return {"outcome": "denied", "decision": "denied"}


@define_agent(id="com.example.sleeper", version="1.0.0")
async def sleeper_agent(ctx: Any) -> dict[str, Any]:
    before = ctx.now()
    await ctx.sleep(60000)
    return {"delta_ms": int((ctx.now() - before).total_seconds() * 1000)}


@define_agent(
    id="com.example.crash-agent",
    version="1.0.0",
    tools=[EchoFirst, EchoSecond],
)
async def crash_agent(ctx: Any) -> dict[str, Any]:
    first = await ctx.step(
        "first", lambda c: c.tools.call(EchoFirst, {"text": ctx.input["text"]})
    )
    await ctx.sleep(50)
    second = await ctx.step(
        "second", lambda c: c.tools.call(EchoSecond, {"n": ctx.input["n"]})
    )
    return {"echo": first["echo"], "doubled": second["result"]}


async def _until(predicate: Any, ticks: int = 500) -> None:
    for _ in range(ticks):
        if predicate():
            return
        await asyncio.sleep(0.001)
    raise AssertionError("condition not reached")


class HarnessTests(unittest.IsolatedAsyncioTestCase):
    async def test_hello_run_with_scripted_model(self) -> None:
        harness = TestHarness(hello_agent, model=scripted_model(["hello-out"]))
        result = await harness.run({"text": "hi"})
        self.assertIsNone(result.error)
        self.assertEqual(result.output, {"echo": "hello-out"})
        self.assertEqual(len(result.model_calls), 1)

    async def test_tool_fault_retry_succeeds_with_same_key(self) -> None:
        harness = TestHarness(
            tool_retry_agent,
            tools={"text.summarize": {"fail_times": 2, "result": {"summary": "done"}}},
        )
        result = await harness.run({"text": "hello"})
        self.assertIsNone(result.error)
        self.assertEqual(result.output, {"summary": "done"})
        calls = [c for c in result.tool_calls if c["tool_id"] == "text.summarize"]
        self.assertEqual(len(calls), 3)
        keys = {c["idempotency_key"] for c in calls}
        self.assertEqual(len(keys), 1)
        self.assertNotIn(None, keys)
        harness.assert_same_key_across_retries(result.tool_calls, "text.summarize")

    async def test_approval_deny_and_auto_approve(self) -> None:
        denied = await TestHarness(approver_agent, approvals="deny").run({"text": "x"})
        self.assertIsNone(denied.error)
        self.assertEqual(denied.output, {"outcome": "denied", "decision": "denied"})

        seen: list[str] = []

        def on_approval(key: str, req: dict[str, Any]) -> str:
            seen.append(key)
            return "approve"

        approved = await TestHarness(approver_agent, approvals=on_approval).run({"text": "x"})
        self.assertIsNone(approved.error)
        self.assertEqual(approved.output, {"outcome": "approved", "decision": "approved"})
        self.assertEqual(seen, ["send:1"])

    async def test_virtual_sleep_resolves_on_manual_advance(self) -> None:
        harness = TestHarness(sleeper_agent)
        task = asyncio.ensure_future(harness.run({"text": "x"}, auto_advance=False))
        await _until(lambda: harness.host is not None and len(harness.host.pending_timer_ids()) == 1)
        await harness.clock.advance(60000)
        result = await asyncio.wait_for(task, timeout=5)
        self.assertIsNone(result.error)
        self.assertEqual(result.output, {"delta_ms": 60000})

    async def test_crash_resilience_small_agent(self) -> None:
        # Bound (documented in verify_crash_resilience): every_event refuses
        # N > max_exhaustive=12 for this minimal harness. The crash agent's
        # clean history is 4 events (tool, timer.start, timer.fired, tool).
        report = await verify_crash_resilience(
            crash_agent,
            {"text": "hi", "n": 21},
            harness_kwargs={
                "tools": {
                    "echo.first": {"result": {"echo": "first:hi"}},
                    "echo.second": {"result": {"result": 42}},
                }
            },
        )
        self.assertEqual(report.clean_output, {"echo": "first:hi", "doubled": 42})
        self.assertLessEqual(report.event_count, 12)
        self.assertEqual(len(report.results), report.event_count)
        self.assertTrue(all(r.passed for r in report.results))


if __name__ == "__main__":
    unittest.main()
