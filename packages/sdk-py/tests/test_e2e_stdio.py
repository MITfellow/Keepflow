"""Hermetic end-to-end tests over an in-memory duplex pair.

The fake host below is a *test double* (labelled as such): a Python
Endpoint speaking the real handshake/tool-call/run lifecycle so the
agentserve loop, correlation, seq tracking and replay memoization are
exercised against the production code paths. The cross-language
process gate (Python agent subprocess <-> TS host via stdio) is wired
centrally by the coordinator from examples/hello_agent.py.
"""

from __future__ import annotations

import asyncio
import sys
import unittest
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from agentstore_agent import define_agent, define_tool, serve
from agentstore_agent.prng import create_det_random
from agentstore_agent.transport import Endpoint, in_memory_pair

RUN_ID = "00000000-0000-0000-0000-000000000001"
ANCHOR_ISO = "2026-12-09T12:00:00Z"


@dataclass
class In:
    text: str


@dataclass
class Out:
    summary: str


TOOL = define_tool(
    name="text.summarize", input=In, output=Out, idempotency="idempotent"
)


def make_agent(seen: Optional[dict[str, Any]] = None) -> Any:
    @define_agent(
        id="com.example.summarizer",
        version="1.0.0",
        input=In,
        output=Out,
        tiers=["fast"],
        tools=[TOOL],
    )
    async def summarizer(ctx: Any) -> Out:
        if seen is not None:
            seen["now"] = ctx.now()
            seen["random"] = ctx.random()
        result = await ctx.step(
            "summarize",
            lambda: ctx.tools.call(TOOL, {"text": ctx.input.text}),
        )
        summary = result["summary"] if isinstance(result, dict) else result.summary
        return Out(summary=summary)

    return summarizer


def run_context(attempt: int = 1, is_replay: bool = False) -> dict[str, Any]:
    return {
        "run_id": RUN_ID,
        "attempt": attempt,
        "agent_id": "com.example.summarizer",
        "agent_version": "1.0.0",
        "source": "developer_test",
        "dry_run": False,
        "locale": "en-US",
        "timezone": "UTC",
        "granted_scopes": [],
        "budget_snapshot": {
            "currency": "USD",
            "reserved_minor": 0,
            "spent_minor": 0,
            "total_minor": 10000,
        },
        "parent_run_id": None,
        "root_run_id": RUN_ID,
        "chain_id": "chain-1",
        "segment_seq": 0,
        "predecessor_run_id": None,
        "content_digest": "0" * 64,
        "signature_key_id": "test-key",
        "execution_mode": "durable",
        "patched_set": [],
        "replay_info": {
            "is_replay": is_replay,
            "history_event_count": 1 if is_replay else 0,
            "resume_seq": 1,
        },
    }


class FakeHost:
    """Test-double host (see module docstring) driving one session."""

    def __init__(self, transport: Any, *, attempt: int = 1, is_replay: bool = False) -> None:
        self.endpoint = Endpoint(transport)
        self.attempt = attempt
        self.is_replay = is_replay
        self.initialize_params: dict[str, Any] = {}
        self.tool_calls = 0
        self.tool_params: list[dict[str, Any]] = []
        self.tool_idempotency_keys: list[Any] = []
        self.complete_params: Optional[dict[str, Any]] = None
        self.fail_params: Optional[dict[str, Any]] = None
        self.ping_results: list[Any] = []
        self.unexpected: list[Any] = []

    async def _handshake(self) -> None:
        await self.endpoint.start()
        message = await asyncio.wait_for(self.endpoint.next_inbound(), 5)
        assert message is not None and message.get("method") == "initialize", message
        self.initialize_params = dict(message.get("params") or {})
        await self.endpoint.respond(
            message,
            result={
                "selected_version": "arp/1",
                "granted_capabilities": ["durable_replay"],
                "limits": {"max_frame_bytes": 1048576},
                "run_context": run_context(self.attempt, self.is_replay),
            },
        )
        message = await asyncio.wait_for(self.endpoint.next_inbound(), 5)
        assert message is not None and message.get("method") == "initialized", message

    async def run_session(
        self,
        start_method: str,
        start_params: dict[str, Any],
        *,
        on_tool: Any = None,
        tool_result: Optional[dict[str, Any]] = None,
    ) -> None:
        await self._handshake()
        start_task = asyncio.ensure_future(
            self.endpoint.request(start_method, start_params)
        )
        try:
            while True:
                message = await asyncio.wait_for(self.endpoint.next_inbound(), 5)
                assert message is not None, "agent closed transport before terminal"
                method = message.get("method")
                if method == "tool.call":
                    self.tool_calls += 1
                    self.tool_params.append(dict(message.get("params") or {}))
                    meta = message.get("meta") or {}
                    self.tool_idempotency_keys.append(meta.get("idempotency_key"))
                    if on_tool is not None:
                        await on_tool(self)
                    result = tool_result if tool_result is not None else {"summary": "host summary"}
                    await self.endpoint.respond(message, result={"result": result})
                elif method == "run.complete":
                    self.complete_params = dict(message.get("params") or {})
                    await self.endpoint.respond(message, result={})
                    break
                elif method == "run.fail":
                    self.fail_params = dict(message.get("params") or {})
                    await self.endpoint.respond(message, result={})
                    break
                else:
                    self.unexpected.append(message)
                    await self.endpoint.respond(
                        message,
                        result={},
                    )
        finally:
            ack = await asyncio.wait_for(start_task, 5)
            assert ack == {}, ack


class E2ETests(unittest.IsolatedAsyncioTestCase):
    async def test_hello_world_tool_run_with_ping(self) -> None:
        seen: dict[str, Any] = {}
        agent_transport, host_transport = in_memory_pair()
        host = FakeHost(host_transport)

        async def ping_before_tool(host_obj: FakeHost) -> None:
            result = await host_obj.endpoint.request("ping", {})
            host_obj.ping_results.append(result)

        start_params = {
            "run_id": RUN_ID,
            "attempt": 1,
            "input": {"text": "hello world"},
            "started_at": ANCHOR_ISO,
        }

        async def drive() -> None:
            await host.run_session(
                "run.start", start_params, on_tool=ping_before_tool
            )

        serve_task = asyncio.ensure_future(serve(make_agent(seen), agent_transport))
        try:
            await asyncio.wait_for(drive(), 10)
            await asyncio.wait_for(serve_task, 10)
        finally:
            if not serve_task.done():
                serve_task.cancel()
            await host.endpoint.close()

        self.assertEqual(host.tool_calls, 1)
        self.assertEqual(host.tool_params[0]["tool_id"], "text.summarize")
        self.assertEqual(host.tool_params[0]["args"], {"text": "hello world"})
        key = host.tool_idempotency_keys[0]
        self.assertIsInstance(key, str)
        self.assertEqual(len(key), 64)  # sha256 fingerprint hex
        self.assertEqual(host.complete_params, {"output": {"summary": "host summary"}})
        self.assertEqual(host.ping_results, [{}])
        self.assertEqual(host.initialize_params["supported_versions"], ["arp/1"])
        self.assertEqual(host.initialize_params["sdk"]["language"], "python")
        self.assertEqual(host.initialize_params["sdk"]["name"], "agentstore-agent")
        self.assertIsNone(host.fail_params)
        # Anchored now() + deterministic random from run_id (seq 1).
        self.assertEqual(seen["now"], datetime(2026, 12, 9, 12, 0, tzinfo=timezone.utc))
        self.assertEqual(seen["random"], create_det_random(RUN_ID).next_float())

    async def test_replay_memoized_step_skips_tool(self) -> None:
        # --- first execution: exactly one tool call ---------------------
        agent_transport, host_transport = in_memory_pair()
        host1 = FakeHost(host_transport)
        serve_task = asyncio.ensure_future(serve(make_agent(), agent_transport))
        try:
            await asyncio.wait_for(
                host1.run_session(
                    "run.start",
                    {
                        "run_id": RUN_ID,
                        "attempt": 1,
                        "input": {"text": "hello world"},
                        "started_at": ANCHOR_ISO,
                    },
                ),
                10,
            )
            await asyncio.wait_for(serve_task, 10)
        finally:
            if not serve_task.done():
                serve_task.cancel()
            await host1.endpoint.close()
        self.assertEqual(host1.tool_calls, 1)
        self.assertEqual(host1.complete_params, {"output": {"summary": "host summary"}})

        # --- replay: history step.completed resolves with NO tool call --
        agent_transport2, host_transport2 = in_memory_pair()
        host2 = FakeHost(host_transport2, attempt=2, is_replay=True)
        serve_task2 = asyncio.ensure_future(serve(make_agent(), agent_transport2))
        try:
            await asyncio.wait_for(
                host2.run_session(
                    "run.resume",
                    {
                        "run_id": RUN_ID,
                        "attempt": 2,
                        "input": {"text": "hello world"},
                        "started_at": ANCHOR_ISO,
                        "replay_info": {
                            "is_replay": True,
                            "history_event_count": 1,
                            "resume_seq": 1,
                        },
                        "history": [
                            {
                                "event_id": 1,
                                "kind": "step.completed",
                                "step_path": "summarize#0",
                                "recorded_at": ANCHOR_ISO,
                                "payload": {"result": {"summary": "cached summary"}},
                            }
                        ],
                    },
                ),
                10,
            )
            await asyncio.wait_for(serve_task2, 10)
        finally:
            if not serve_task2.done():
                serve_task2.cancel()
            await host2.endpoint.close()

        self.assertEqual(host2.tool_calls, 0)
        self.assertEqual(host1.tool_calls + host2.tool_calls, 1)
        self.assertEqual(
            host2.complete_params, {"output": {"summary": "cached summary"}}
        )

    async def test_cancel_maps_to_run_fail_cancelled(self) -> None:
        entered = asyncio.Event()
        never = asyncio.Event()

        @define_agent(id="com.example.waiter", version="1.0.0")
        async def waiter(ctx: Any) -> dict[str, Any]:
            async def _wait() -> None:
                entered.set()
                await never.wait()

            await ctx.step("wait", _wait)
            return {"done": True}

        agent_transport, host_transport = in_memory_pair()
        host = FakeHost(host_transport)
        serve_task = asyncio.ensure_future(serve(waiter, agent_transport))

        async def drive() -> None:
            await host._handshake()
            start_task = asyncio.ensure_future(
                host.endpoint.request(
                    "run.start",
                    {"run_id": RUN_ID, "attempt": 1, "input": {}},
                )
            )
            await asyncio.wait_for(entered.wait(), 5)
            await host.endpoint.notify(
                "cancel",
                {"grace_deadline": "2026-12-09T12:05:00Z", "reason": "test"},
            )
            message = await asyncio.wait_for(host.endpoint.next_inbound(), 5)
            assert message is not None and message.get("method") == "run.fail", message
            host.fail_params = dict(message.get("params") or {})
            await host.endpoint.respond(message, result={})
            ack = await asyncio.wait_for(start_task, 5)
            assert ack == {}, ack

        try:
            await asyncio.wait_for(drive(), 10)
            await asyncio.wait_for(serve_task, 10)
        finally:
            if not serve_task.done():
                serve_task.cancel()
            await host.endpoint.close()

        self.assertIsNotNone(host.fail_params)
        assert host.fail_params is not None
        self.assertEqual(host.fail_params["code"], "cancelled")

    async def test_shutdown_prepare_when_idle(self) -> None:
        agent_transport, host_transport = in_memory_pair()
        host = FakeHost(host_transport)
        serve_task = asyncio.ensure_future(serve(make_agent(), agent_transport))

        async def drive() -> dict[str, Any]:
            await host._handshake()
            return await asyncio.wait_for(
                host.endpoint.request(
                    "shutdown.prepare",
                    {"reason": "test", "grace_deadline": "2026-12-09T12:05:00Z"},
                ),
                5,
            )

        try:
            result = await asyncio.wait_for(drive(), 10)
            await asyncio.wait_for(serve_task, 10)
        finally:
            if not serve_task.done():
                serve_task.cancel()
            await host.endpoint.close()

        self.assertEqual(result, {"ready": True})


if __name__ == "__main__":
    unittest.main()
