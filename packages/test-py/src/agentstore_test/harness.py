"""TestHarness: drive a real Py SDK agent (serve()) against FakeHost.

Mirror of @agentstore/test (TS) at honest-minimal scope — see README.md
for the parity table. One harness drives exactly one run; crash-resume
reuses the same host store internally (attempt+1, history embedded in
run.resume params, fresh serve()).
"""

from __future__ import annotations

import asyncio
import copy
import time
from dataclasses import dataclass, field
from typing import Any, Optional

from agentstore_agent import serve
from agentstore_agent.transport import in_memory_pair

from .host import ANCHOR_ISO, RUN_ID, CrashSignal, FakeHost, HostStore, ModelDouble, ToolDouble, VirtualClock


def scripted_model(entries: list[Any]) -> list[Any]:
    """Return a fresh scripted-model entry list (text/object/content/error dicts)."""
    return list(entries)


def failing_model(status: int = 500, times: int = 1, message: Optional[str] = None) -> list[Any]:
    """Model entries that fail `times` times with the given HTTP-ish status."""
    if times < 1:
        raise ValueError("failing_model: times must be >= 1")
    entry: dict[str, Any] = {"error": {"status": status}}
    if message is not None:
        entry["error"]["message"] = message
    return [copy.deepcopy(entry) for _ in range(times)]


@dataclass
class HarnessResult:
    output: Any = None
    error: Optional[dict[str, Any]] = None
    history_kinds: list[str] = field(default_factory=list)
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    tool_executions: list[dict[str, Any]] = field(default_factory=list)
    model_calls: list[dict[str, Any]] = field(default_factory=list)
    budget_spent_minor: int = 0  # fake host charges nothing (documented gap)
    harness_errors: list[str] = field(default_factory=list)
    crashed: bool = False
    attempts: int = 1


@dataclass
class CrashCaseResult:
    k: int
    passed: bool
    detail: str
    output: Any = None
    history_kinds: list[str] = field(default_factory=list)


@dataclass
class CrashReport:
    clean_output: Any = None
    clean_history_kinds: list[str] = field(default_factory=list)
    event_count: int = 0
    mode: str = "exhaustive"
    results: list[CrashCaseResult] = field(default_factory=list)


class CrashResilienceAssertionError(AssertionError):
    """Aggregate verify_crash_resilience failure (AssertionError-style)."""

    def __init__(self, report: CrashReport, failures: list[str]) -> None:
        super().__init__(
            f"verify_crash_resilience failed ({len(failures)} case(s)):\n" + "\n".join(failures)
        )
        self.report = report
        self.failures = failures


class TestHarness:
    """One-shot harness: TestHarness(agent_def, model=, tools=, approvals=, secrets=, clock=)."""

    def __init__(
        self,
        agent_def: Any,
        *,
        model: Optional[list[Any]] = None,
        tools: Optional[dict[str, Any]] = None,
        approvals: Any = None,
        secrets: Optional[dict[str, str]] = None,
        clock: Optional[VirtualClock] = None,
        timeout: float = 10.0,
    ) -> None:
        self.agent_def = agent_def
        self.clock = clock or VirtualClock()
        self.timeout = timeout
        self._model_entries = list(model or [])
        self._tool_specs: dict[str, Any] = dict(tools or {})
        self.approvals = approvals
        self.secrets: dict[str, str] = dict(secrets or {})
        self._used = False
        self.host: Optional[FakeHost] = None
        self.store: Optional[HostStore] = None

    # ------------------------------------------------------------- internals

    def _new_doubles(self) -> tuple[ModelDouble, dict[str, ToolDouble]]:
        model = ModelDouble(copy.deepcopy(self._model_entries))
        tools = {tid: ToolDouble(copy.deepcopy(spec) if not callable(spec) else spec) for tid, spec in self._tool_specs.items()}
        return model, tools

    async def _run_attempt(
        self,
        *,
        store: HostStore,
        model: ModelDouble,
        tools: dict[str, ToolDouble],
        attempt: int,
        start_method: str,
        start_params: dict[str, Any],
        crash_after: Optional[int],
        auto_advance: bool,
        deadline: float,
    ) -> FakeHost:
        agent_transport, host_transport = in_memory_pair()
        host = FakeHost(
            host_transport,
            store=store,
            clock=self.clock,
            model=model,
            tools=tools,
            approvals=self.approvals,
            secrets=self.secrets,
            attempt=attempt,
            crash_after_events=crash_after,
        )
        self.host = host
        serve_task: "asyncio.Task[Any]" = asyncio.ensure_future(serve(self.agent_def, agent_transport))
        host_task: "asyncio.Task[Any]" = asyncio.ensure_future(host.run_session(start_method, start_params))
        try:
            while True:
                if host.done or host.crashed:
                    break
                if serve_task.done() and not host.done:
                    # serve() ended (EOF/fatal) without a terminal wire.
                    break
                if time.monotonic() > deadline:
                    break
                if auto_advance and host.pending_timer_ids():
                    # Settle gate: let the agent register its timer waiter
                    # after the timer.start response before firing it.
                    if host.last_timer_wire_at > 0 and time.monotonic() - host.last_timer_wire_at < 0.01:
                        await asyncio.sleep(0.002)
                        continue
                    pending = host.pending_timer_ids()
                    dues = [store.timers[t]["due_ms"] for t in pending if t in store.timers]
                    nxt = min(dues) if dues else self.clock.now_ms() + 1000
                    try:
                        await self.clock.advance(max(0, nxt - self.clock.now_ms()))
                    except CrashSignal:
                        break
                    continue
                await asyncio.sleep(0.001)
        finally:
            # Teardown order matters (verified empirically): close the
            # transports FIRST so EOF fails every pending agent future —
            # cancelling serve() alone deadlocks against the SDK's
            # shielded timer-cancel cleanup waiting on a host response
            # that will never come (Task-await cancellation forwards into
            # the shield loop). Then cancel + bounded asyncio.wait.
            for close_coro in (host_transport.close(), agent_transport.close()):
                try:
                    await asyncio.wait_for(close_coro, timeout=2)
                except Exception:
                    pass
            for task in (serve_task, host_task):
                if not task.done():
                    task.cancel()
            pending_tasks = {t for t in (serve_task, host_task) if not t.done()}
            if pending_tasks:
                await asyncio.wait(pending_tasks, timeout=2)
            pending_tasks = {t for t in pending_tasks if not t.done()}
            for task in pending_tasks:
                task.cancel()
            if pending_tasks:
                await asyncio.wait(pending_tasks, timeout=1)
            # Anything still pending here is abandoned (loop shutdown in
            # tests cancels leftovers); transports are already closed.
            for task in (serve_task, host_task):
                if task.done() and not task.cancelled():
                    try:
                        task.exception()
                    except BaseException:
                        pass
        return host

    def _result_from(
        self,
        host: FakeHost,
        *,
        crashed: bool,
        attempts: int,
        harness_errors: list[str],
        timed_out: bool,
    ) -> HarnessResult:
        error: Optional[dict[str, Any]] = None
        if host.terminal_error is not None:
            params = host.terminal_error
            details = params.get("details") if isinstance(params.get("details"), dict) else {}
            error = {
                "code": str(params.get("code") or "internal"),
                "message": str(params.get("message") or "run failed"),
                "subcode": details.get("subcode") if isinstance(details, dict) else None,
            }
        elif timed_out:
            error = {"code": "harness_timeout", "message": "run did not terminate within the drive deadline", "subcode": None}
        return HarnessResult(
            output=copy.deepcopy(host.terminal_output) if host.done and host.terminal_error is None else None,
            error=error,
            history_kinds=host.history_kinds(),
            tool_calls=list(host.tool_calls),
            tool_executions=list(host.tool_executions),
            model_calls=list(host.model_wires),
            budget_spent_minor=0,
            harness_errors=list(harness_errors),
            crashed=crashed,
            attempts=attempts,
        )

    def _ensure_fresh(self) -> None:
        if self._used:
            raise RuntimeError(
                "TestHarness drives exactly one run; create a fresh harness per run "
                "(crash-resume reuses the same host store internally)"
            )
        self._used = True

    # --------------------------------------------------------------- public

    async def run(self, input_data: Any, *, auto_advance: bool = True) -> HarnessResult:
        self._ensure_fresh()
        store = HostStore()
        self.store = store
        model, tools = self._new_doubles()
        host = await self._run_attempt(
            store=store,
            model=model,
            tools=tools,
            attempt=1,
            start_method="run.start",
            start_params={
                "run_id": RUN_ID,
                "attempt": 1,
                "input": copy.deepcopy(input_data),
                "started_at": ANCHOR_ISO,
            },
            crash_after=None,
            auto_advance=auto_advance,
            deadline=time.monotonic() + self.timeout,
        )
        timed_out = not host.done
        return self._result_from(host, crashed=False, attempts=1, harness_errors=[], timed_out=timed_out)

    async def run_with_crash_at(self, input_data: Any, event_index: int, *, auto_advance: bool = True) -> HarnessResult:
        if not isinstance(event_index, int) or isinstance(event_index, bool) or event_index < 1:
            raise ValueError(f"run_with_crash_at: event_index must be a positive int, got {event_index!r}")
        self._ensure_fresh()
        store = HostStore()
        self.store = store
        model, tools = self._new_doubles()
        host1 = await self._run_attempt(
            store=store,
            model=model,
            tools=tools,
            attempt=1,
            start_method="run.start",
            start_params={
                "run_id": RUN_ID,
                "attempt": 1,
                "input": copy.deepcopy(input_data),
                "started_at": ANCHOR_ISO,
            },
            crash_after=event_index,
            auto_advance=auto_advance,
            deadline=time.monotonic() + self.timeout,
        )
        if not host1.crashed:
            return self._result_from(host1, crashed=False, attempts=1, harness_errors=[], timed_out=not host1.done)
        # Quiesce, then resume on the same store (attempt+1, fresh serve()).
        await asyncio.sleep(0.02)
        host2 = await self._run_attempt(
            store=store,
            model=model,
            tools=tools,
            attempt=2,
            start_method="run.resume",
            start_params={
                "run_id": RUN_ID,
                "attempt": 2,
                "input": copy.deepcopy(input_data),
                "started_at": ANCHOR_ISO,
                "replay_info": {
                    "is_replay": True,
                    "history_event_count": len(store.history),
                    "resume_seq": 1,
                },
                "history": copy.deepcopy(store.history),
            },
            crash_after=None,
            auto_advance=auto_advance,
            deadline=time.monotonic() + self.timeout,
        )
        result = self._result_from(host2, crashed=True, attempts=2, harness_errors=[], timed_out=not host2.done)
        # Accumulate wire logs across attempts (host objects are per-attempt).
        result.tool_calls = list(host1.tool_calls) + list(host2.tool_calls)
        result.tool_executions = list(host1.tool_executions) + list(host2.tool_executions)
        result.model_calls = list(host1.model_wires) + list(host2.model_wires)
        return result

    def tool_call_count(self, tool_id: str) -> int:
        if self.host is None:
            return 0
        return sum(1 for c in self.host.tool_calls if c.get("tool_id") == tool_id)

    def assert_same_key_across_retries(self, calls: list[dict[str, Any]], tool_id: str) -> None:
        keys = {str(c.get("idempotency_key")) for c in calls if c.get("tool_id") == tool_id}
        if len(keys) > 1:
            raise AssertionError(f"tool {tool_id}: idempotency keys diverged across retries: {sorted(keys)}")


async def verify_crash_resilience(
    agent_def: Any,
    input_data: Any,
    *,
    strategy: Any = "every_event",
    harness_kwargs: Optional[dict[str, Any]] = None,
    max_exhaustive: int = 12,
) -> CrashReport:
    """E1-style crash verification at honest-minimal scale (see README).

    Clean run measures N host history events; every_event (N <=
    max_exhaustive, default 12 — the bound for this minimal harness)
    crashes/resumes at each k=1..N and compares output + history shape.
    Raises CrashResilienceAssertionError listing every failing k.
    """
    kwargs = dict(harness_kwargs or {})
    clean_harness = TestHarness(agent_def, **kwargs)
    clean = await clean_harness.run(copy.deepcopy(input_data))
    report = CrashReport(
        clean_output=clean.output,
        clean_history_kinds=list(clean.history_kinds),
        event_count=len(clean.history_kinds),
    )
    if clean.error is not None:
        raise CrashResilienceAssertionError(
            report, [f"clean run failed: {clean.error.get('code')}: {clean.error.get('message')}"]
        )
    if strategy == "every_event":
        if report.event_count > max_exhaustive:
            raise ValueError(
                f"verify_crash_resilience: every_event refused for N={report.event_count} "
                f"(bound max_exhaustive={max_exhaustive}); use strategy={{'sample': [...]}}"
            )
        ks = list(range(1, report.event_count + 1))
    elif isinstance(strategy, dict) and "sample" in strategy:
        report.mode = "sampled"
        ks = list(strategy["sample"])
        for k in ks:
            if not isinstance(k, int) or isinstance(k, bool) or k < 1 or k > report.event_count:
                raise ValueError(f"verify_crash_resilience: sample k={k!r} outside 1..{report.event_count}")
    else:
        raise ValueError(f"verify_crash_resilience: unknown strategy {strategy!r}")

    failures: list[str] = []
    for k in ks:
        harness = TestHarness(agent_def, **kwargs)
        res = await harness.run_with_crash_at(copy.deepcopy(input_data), k)
        problems: list[str] = []
        if res.error is not None:
            problems.append(f"error={res.error.get('code')}: {res.error.get('message')}")
        if not res.crashed and res.error is None:
            problems.append("crash point was never reached (run completed before k host events)")
        if res.output != clean.output:
            problems.append(f"output={res.output!r} expected={clean.output!r}")
        if list(res.history_kinds) != list(clean.history_kinds):
            problems.append(
                f"history_kinds={res.history_kinds} expected={clean.history_kinds}"
            )
        passed = not problems
        report.results.append(
            CrashCaseResult(
                k=k,
                passed=passed,
                detail="ok" if passed else "; ".join(problems),
                output=res.output,
                history_kinds=list(res.history_kinds),
            )
        )
        if not passed:
            failures.append(f"k={k}: {'; '.join(problems)}")
    if failures:
        raise CrashResilienceAssertionError(report, failures)
    return report
