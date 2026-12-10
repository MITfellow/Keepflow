"""Fake host for agentstore-test: plays the host side of ARP against a
real ``agentstore_agent.serve()`` session over an in-memory transport pair
(the sdk-py ``test_e2e_stdio.FakeHost`` precedent, generalized into the
harness double).

Responsibilities: handshake (+ run_context), run.start/run.resume kick,
scripted model turns, tool doubles with fault schedules and idempotency
recording/dedupe, timers on the harness VirtualClock, approval decisions,
secret handles (values never leave the host; ``$secret_ref`` substitution
into tool args happens here, server-side), and the history store whose
events are embedded in ``run.resume`` params for Py SDK replay.

Parity gaps vs the TS harness / ScriptedHost are documented in README.md:
memory/artifact/budget/children/streaming wires get a generic ``{}``
response (the Py SDK surfaces used by the harness tests do not need them).
"""

from __future__ import annotations

import copy
import json
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Optional

from agentstore_agent.errors import AgentStoreError
from agentstore_agent.transport import Endpoint

RUN_ID = "00000000-0000-0000-0000-000000000001"
ANCHOR_ISO = "2026-12-09T12:00:00Z"
ANCHOR_MS = int(datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)


def iso_of(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat().replace("+00:00", "Z")


class CrashSignal(Exception):
    """Internal unwind when the fake host reaches the crash event count."""


def _params_hash(params: Any) -> str:
    return json.dumps(params, sort_keys=True, separators=(",", ":"), default=str)


def _fault_error(spec: dict[str, Any]) -> AgentStoreError:
    status = spec.get("status")
    code = spec.get("code")
    retryable = spec.get("retryable")
    if code is None:
        if status == 429:
            code = "rate_limited"
        elif status == 402 or status == 400:
            code = "invalid_argument"
        else:
            code = "unavailable"
    if retryable is None:
        retryable = code in ("rate_limited", "unavailable")
    message = str(spec.get("message") or f"fake host fault ({code})")
    return AgentStoreError(message, code=str(code), retryable=bool(retryable))


def substitute_secrets(value: Any, handles: dict[str, str], granted: dict[str, str]) -> Any:
    """Replace {"$secret_ref": handle} objects with the granted value.

    Server-side only: the agent wire carries handles; tool handlers (test
    doubles) see substituted args, mirroring the coordinator gateway seam.
    """
    if isinstance(value, dict):
        ref = value.get("$secret_ref")
        if isinstance(ref, str) and set(value.keys()) == {"$secret_ref"}:
            name = handles.get(ref)
            if name is not None and name in granted:
                return granted[name]
            return value
        return {k: substitute_secrets(v, handles, granted) for k, v in value.items()}
    if isinstance(value, list):
        return [substitute_secrets(v, handles, granted) for v in value]
    return value


ToolHandler = Callable[[Any], Any]


class ToolDouble:
    """Normalized tool double: handler or fixed result, plus fault schedule."""

    def __init__(self, spec: Any) -> None:
        self.handler: Optional[ToolHandler] = None
        self.result: Any = None
        self.has_result = False
        self.fail_remaining = 0
        self.error_spec: dict[str, Any] = {}
        if callable(spec):
            self.handler = spec
        elif isinstance(spec, dict) and (
            "fail_times" in spec or "failTimes" in spec or "handler" in spec or "error" in spec
        ):
            fail_val: Any = spec.get("fail_times", spec.get("failTimes", 0))
            self.fail_remaining = int(fail_val or 0)
            err = spec.get("error")
            self.error_spec = dict(err) if isinstance(err, dict) else {}
            if "result" in spec:
                self.result = spec["result"]
                self.has_result = True
            handler = spec.get("handler")
            if callable(handler):
                self.handler = handler
        elif isinstance(spec, dict) and "result" in spec and set(spec.keys()) <= {"result", "cost_minor", "costMinor"}:
            self.result = spec["result"]
            self.has_result = True
        else:
            # Any other value (including a plain dict) is a fixed result.
            self.result = spec
            self.has_result = True


class ModelDouble:
    """Sequential scripted model with idempotency-key response caching."""

    def __init__(self, entries: Optional[list[Any]] = None) -> None:
        self.entries: list[Any] = list(entries or [])
        self.index = 0
        self.by_key: dict[str, dict[str, Any]] = {}
        self.calls: list[dict[str, Any]] = []

    def select(self, params: dict[str, Any], idem_key: Optional[str]) -> dict[str, Any]:
        """Return a wire result dict, or raise AgentStoreError for faults."""
        if idem_key is not None and idem_key in self.by_key:
            return copy.deepcopy(self.by_key[idem_key])
        self.calls.append(copy.deepcopy(params))
        if self.index >= len(self.entries):
            raise AgentStoreError(
                f"model double: no script entry for call #{self.index} (model={params.get('model')!r})",
                code="internal",
                retryable=False,
            )
        entry = self.entries[self.index]
        self.index += 1
        result = self._entry_result(entry)
        if idem_key is not None:
            self.by_key[idem_key] = copy.deepcopy(result)
        return result

    @staticmethod
    def _entry_result(entry: Any) -> dict[str, Any]:
        if isinstance(entry, str):
            content: Any = entry
        elif isinstance(entry, dict) and "error" in entry:
            err = entry["error"] if isinstance(entry["error"], dict) else {}
            raise _fault_error(dict(err))
        elif isinstance(entry, dict) and "object" in entry:
            content = json.dumps(entry["object"])
        elif isinstance(entry, dict) and "content" in entry:
            content = entry["content"]
        elif isinstance(entry, dict) and "text" in entry:
            content = entry["text"]
        else:
            content = entry
        return {
            "content": content,
            "finish_reason": "stop",
            "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
            "model_ref": "fake-model",
        }


class HostStore:
    """Durable-across-attempts fake host state (one run's history)."""

    def __init__(self) -> None:
        self.history: list[dict[str, Any]] = []
        self.dedupe: dict[tuple[str, str], tuple[str, dict[str, Any]]] = {}
        self.handles: dict[str, str] = {}
        self.handle_counter = 0
        self.timers: dict[str, dict[str, Any]] = {}
        self.timer_counter = 0
        self.approvals: dict[str, dict[str, Any]] = {}


def run_context(attempt: int, is_replay: bool, history_count: int) -> dict[str, Any]:
    return {
        "run_id": RUN_ID,
        "attempt": attempt,
        "agent_id": "com.example.agent",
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
            "history_event_count": history_count,
            "resume_seq": 1,
        },
    }


class VirtualClock:
    """Deterministic virtual clock driving fake-host timers (07 §8.1).

    ``advance``/``run_until_idle`` are async because firing a timer sends
    an ARP notification to the agent endpoint.
    """

    def __init__(self, start_ms: int = ANCHOR_MS) -> None:
        self._now_ms = start_ms
        self._host: Optional["FakeHost"] = None

    def now_ms(self) -> int:
        return self._now_ms

    def now_iso(self) -> str:
        return iso_of(self._now_ms)

    def _attach(self, host: "FakeHost") -> None:
        self._host = host

    async def advance(self, ms: int) -> None:
        if not isinstance(ms, int) or isinstance(ms, bool) or ms < 0:
            raise ValueError(f"VirtualClock.advance: ms must be a non-negative int, got {ms!r}")
        self._now_ms += ms
        if self._host is not None:
            await self._host.fire_due_timers()

    async def advance_to(self, target_ms: int) -> None:
        if target_ms < self._now_ms:
            raise ValueError("VirtualClock.advance_to: target is in the past (clock is monotonic)")
        await self.advance(target_ms - self._now_ms)

    async def run_until_idle(self, max_steps: int = 1000) -> None:
        host = self._host
        if host is None:
            return
        for _ in range(max_steps):
            if host.done or host.crashed:
                return
            pending = host.pending_timer_ids()
            if pending:
                dues = [host.store.timers[t]["due_ms"] for t in pending if t in host.store.timers]
                nxt = min(dues) if dues else self._now_ms + 1000
                await self.advance(max(0, nxt - self._now_ms))
                continue
            return
        raise RuntimeError(f"VirtualClock.run_until_idle: exceeded {max_steps} steps")


class FakeHost:
    """Scripted fake host driving one serve() session (one attempt)."""

    def __init__(
        self,
        transport: Any,
        *,
        store: HostStore,
        clock: VirtualClock,
        model: ModelDouble,
        tools: dict[str, ToolDouble],
        approvals: Any = None,
        secrets: Optional[dict[str, str]] = None,
        attempt: int = 1,
        crash_after_events: Optional[int] = None,
    ) -> None:
        self.endpoint = Endpoint(transport)
        self.store = store
        self.clock = clock
        self.model = model
        self.tools = tools
        self.approvals = approvals
        self.secrets: dict[str, str] = dict(secrets or {})
        self.attempt = attempt
        self.crash_after_events = crash_after_events
        self.done = False
        self.crashed = False
        self.terminal_output: Any = None
        self.terminal_error: Optional[dict[str, Any]] = None
        self.tool_calls: list[dict[str, Any]] = []
        self.tool_executions: list[dict[str, Any]] = []
        self.model_wires: list[dict[str, Any]] = []
        self.unexpected: list[dict[str, Any]] = []
        self.last_timer_wire_at: float = 0.0
        clock._attach(self)

    # ------------------------------------------------------------ history

    def _append_history(self, kind: str, step_path: str, payload: dict[str, Any]) -> None:
        event = {
            "event_id": len(self.store.history),
            "kind": kind,
            "step_path": step_path,
            "recorded_at": self.clock.now_iso(),
            "payload": payload,
        }
        self.store.history.append(event)
        if self.crash_after_events is not None and len(self.store.history) >= self.crash_after_events:
            self.crashed = True
            raise CrashSignal(f"fake host crash after {len(self.store.history)} history events")

    def history_kinds(self) -> list[str]:
        return [str(e.get("kind")) for e in self.store.history]

    def pending_timer_ids(self) -> list[str]:
        return [tid for tid, t in self.store.timers.items() if t.get("status") == "pending"]

    async def fire_due_timers(self) -> None:
        now = self.clock.now_ms()
        due = [
            t for t in self.store.timers.values()
            if t.get("status") == "pending" and int(t.get("due_ms", 0)) <= now
        ]
        due.sort(key=lambda t: (int(t["due_ms"]), int(t.get("seq", 0))))
        for timer in due:
            timer["status"] = "fired"
            fired_at = self.clock.now_iso()
            wake_at = iso_of(int(timer["due_ms"]))
            self._append_history(
                "timer.fired.completed",
                str(timer.get("step_path", "")),
                {"timer_id": timer["timer_id"], "fired_at": fired_at, "wake_at": wake_at},
            )
            await self.endpoint.notify(
                "timer.fired",
                {"timer_id": timer["timer_id"], "fired_at": fired_at, "wake_at": wake_at},
                step_path=str(timer.get("step_path", "")),
            )

    # ------------------------------------------------------------ handshake

    async def _handshake(self) -> None:
        await self.endpoint.start()
        import asyncio

        message = await asyncio.wait_for(self.endpoint.next_inbound(), 5)
        if message is None or message.get("method") != "initialize":
            raise RuntimeError(f"fake host: expected initialize, got {message!r}")
        await self.endpoint.respond(
            message,
            result={
                "selected_version": "arp/1",
                "granted_capabilities": ["durable_replay", "ui"],
                "limits": {"max_frame_bytes": 1048576},
                "run_context": run_context(self.attempt, self.attempt > 1, len(self.store.history)),
            },
        )
        message = await asyncio.wait_for(self.endpoint.next_inbound(), 5)
        if message is None or message.get("method") != "initialized":
            raise RuntimeError(f"fake host: expected initialized, got {message!r}")

    # --------------------------------------------------------------- helpers

    def _meta_of(self, message: dict[str, Any]) -> dict[str, Any]:
        meta = message.get("meta")
        return dict(meta) if isinstance(meta, dict) else {}

    def _decide_approval(self, params: dict[str, Any]) -> str:
        key = str(params.get("key") or params.get("approval_key") or params.get("approval_id") or "")
        spec = self.approvals
        decision: Any = None
        if callable(spec):
            decision = spec(key, dict(params))
        elif isinstance(spec, dict):
            raw = spec.get("on_approval") or spec.get("onApproval")
            if callable(raw):
                decision = raw(key, dict(params))
            else:
                auto = spec.get("auto", "deny")
                decision = self._auto_decision(auto, key)
        elif isinstance(spec, str):
            decision = spec
        else:
            decision = "deny"
        text = str(decision or "deny").lower()
        if text in ("approve", "approved"):
            return "approved"
        if text in ("denied", "deny"):
            return "denied"
        if text in ("expired", "expire", "timed_out", "timeout"):
            return "expired"
        return "denied"

    @staticmethod
    def _auto_decision(auto: Any, key: str) -> str:
        if isinstance(auto, str):
            return auto
        if isinstance(auto, dict):
            for pattern, decision in auto.items():
                if str(pattern) in key:
                    return str(decision)
            return "deny"
        if isinstance(auto, (list, tuple)):
            for rule in auto:
                if isinstance(rule, dict) and str(rule.get("pattern", "")) in key:
                    return str(rule.get("decision", "deny"))
            return "deny"
        return "deny"

    async def _dispatch_tool(self, params: dict[str, Any], meta: dict[str, Any]) -> dict[str, Any]:
        tool_id = str(params.get("tool_id") or "")
        if not tool_id:
            raise AgentStoreError("tool.call requires tool_id", code="invalid_argument")
        double = self.tools.get(tool_id)
        if double is None:
            raise AgentStoreError(f"tool double not configured for {tool_id!r}", code="not_found")
        wire_args = params.get("args")
        args = substitute_secrets(copy.deepcopy(wire_args), self.store.handles, self.secrets)
        self.tool_executions.append(
            {"tool_id": tool_id, "args": copy.deepcopy(args), "step_path": str(meta.get("step_path") or "")}
        )
        if double.fail_remaining > 0:
            double.fail_remaining -= 1
            raise _fault_error(dict(double.error_spec))
        if double.handler is not None:
            result = double.handler(copy.deepcopy(args))
            if isinstance(result, Awaitable):
                result = await result
        elif double.has_result:
            result = copy.deepcopy(double.result)
        else:
            result = {"ok": True, "tool_id": tool_id}
        step_path = str(meta.get("step_path") or "")
        self._append_history(
            "tool.call.completed",
            step_path,
            {"tool_id": tool_id, "result": copy.deepcopy(result)},
        )
        return {"result": result}

    # ------------------------------------------------------------ main loop

    async def run_session(
        self,
        start_method: str,
        start_params: dict[str, Any],
    ) -> None:
        import asyncio

        await self._handshake()
        start_task: "asyncio.Task[Any]" = asyncio.ensure_future(
            self.endpoint.request(start_method, start_params)
        )
        try:
            while True:
                message = await asyncio.wait_for(self.endpoint.next_inbound(), 10)
                if message is None:
                    break
                method = message.get("method")
                params_raw = message.get("params")
                params: dict[str, Any] = dict(params_raw) if isinstance(params_raw, dict) else {}
                meta = self._meta_of(message)
                step_path = str(meta.get("step_path") or "")
                idem = meta.get("idempotency_key")
                idem_key = idem if isinstance(idem, str) and idem else None

                if method in ("run.complete", "run.fail"):
                    if method == "run.complete":
                        self.terminal_output = copy.deepcopy(params.get("output"))
                    else:
                        self.terminal_error = copy.deepcopy(params)
                    self.done = True
                    await self.endpoint.respond(message, result={})
                    break

                # Dedupe (non-retryable outcomes only), keyed by method+key.
                dedupe_key: Optional[tuple[str, str]] = None
                if idem_key is not None and method is not None:
                    dedupe_key = (str(method), idem_key)
                    stored = self.store.dedupe.get(dedupe_key)
                    if stored is not None:
                        stored_hash, stored_result = stored
                        if stored_hash == _params_hash(params):
                            self._record_wire(str(method), params, meta)
                            await self.endpoint.respond(message, result=copy.deepcopy(stored_result))
                            continue

                self._record_wire(str(method), params, meta)
                try:
                    result = await self._dispatch(str(method), params, meta, step_path, idem_key)
                except CrashSignal:
                    raise
                except AgentStoreError as exc:
                    # Only successful outcomes are dedupe-stored in this
                    # minimal fake host (documented parity gap vs TS R-4).
                    await self.endpoint.respond(message, error=exc)
                    continue
                if dedupe_key is not None:
                    self.store.dedupe[dedupe_key] = (_params_hash(params), copy.deepcopy(result))
                await self.endpoint.respond(message, result=result)
        finally:
            try:
                await asyncio.wait_for(start_task, 5)
            except Exception:
                start_task.cancel()

    def _record_wire(self, method: str, params: dict[str, Any], meta: dict[str, Any]) -> None:
        if method == "tool.call":
            self.tool_calls.append(
                {
                    "tool_id": str(params.get("tool_id") or ""),
                    "args": copy.deepcopy(params.get("args")),
                    "idempotency_key": meta.get("idempotency_key"),
                    "step_path": str(meta.get("step_path") or ""),
                }
            )
        elif method == "model.generate":
            self.model_wires.append(copy.deepcopy(params))

    async def _dispatch(
        self,
        method: str,
        params: dict[str, Any],
        meta: dict[str, Any],
        step_path: str,
        idem_key: Optional[str],
    ) -> dict[str, Any]:
        if method == "tool.call":
            return await self._dispatch_tool(params, meta)
        if method == "model.generate":
            result = self.model.select(params, idem_key)
            self._append_history("model.generate.completed", step_path, {"result": copy.deepcopy(result)})
            return result
        if method == "timer.start":
            import time

            self.last_timer_wire_at = time.monotonic()
            delay = params.get("delay_ms")
            if not isinstance(delay, int) or isinstance(delay, bool) or delay < 0:
                raise AgentStoreError("timer.start requires integer delay_ms >= 0", code="invalid_argument")
            timer_id = params.get("timer_id")
            if not isinstance(timer_id, str) or not timer_id:
                self.store.timer_counter += 1
                timer_id = f"timer-{self.store.timer_counter}"
            due_ms = self.clock.now_ms() + int(delay)
            self.store.timers[timer_id] = {
                "timer_id": timer_id,
                "due_ms": due_ms,
                "step_path": step_path,
                "status": "pending",
                "seq": self.store.timer_counter,
            }
            self.store.timer_counter += 1
            self._append_history(
                "timer.start.completed",
                step_path,
                {"timer_id": timer_id, "delay_ms": int(delay), "scheduled_for": iso_of(due_ms)},
            )
            return {"timer_id": timer_id, "status": "pending", "wake_at": iso_of(due_ms)}
        if method == "timer.cancel":
            timer_id = params.get("timer_id")
            if isinstance(timer_id, str) and timer_id in self.store.timers:
                self.store.timers[timer_id]["status"] = "cancelled"
            return {}
        if method == "approval.request":
            approval_id = str(params.get("approval_id") or params.get("key") or "approval-1")
            key = str(params.get("key") or params.get("approval_key") or approval_id)
            decision = self._decide_approval(params)
            payload = {"approval_id": approval_id, "key": key, "decision": decision}
            self.store.approvals[approval_id] = dict(payload)
            self._append_history("approval.resolved.completed", step_path, payload)
            return dict(payload)
        if method == "secret.get":
            name = params.get("secret_name")
            if not isinstance(name, str) or name not in self.secrets:
                raise AgentStoreError(
                    "secret is not available for this run",
                    code="permission_denied",
                    subcode="secret_not_granted",
                )
            self.store.handle_counter += 1
            handle_id = f"handle-{self.store.handle_counter}"
            self.store.handles[handle_id] = name
            return {"handle_id": handle_id, "labels": ["secret"]}
        if method == "history.read":
            after = params.get("after_event_seq", -1)
            after_int = int(after) if isinstance(after, int) else -1
            events = [e for e in self.store.history if int(e.get("event_id", 0)) > after_int]
            return {
                "events": copy.deepcopy(events),
                "has_more": False,
                "history_event_count": len(self.store.history),
            }
        if method == "history.append":
            append_events: Any = params.get("events")
            if isinstance(append_events, list):
                for ev in append_events:
                    if isinstance(ev, dict):
                        self.store.history.append(
                            {
                                "event_id": len(self.store.history),
                                "kind": str(ev.get("kind") or "command.scheduled"),
                                "step_path": str(ev.get("step_path") or step_path),
                                "recorded_at": self.clock.now_iso(),
                                "payload": copy.deepcopy(ev.get("payload") or {}),
                            }
                        )
            return {}
        if method == "ping":
            return {}
        # Generic fallback for wires the minimal fake host does not model
        # (memory/artifacts/budget/children/streaming): ack with {} and
        # record the surprise for the test author (documented parity gap).
        self.unexpected.append({"method": method, "params": copy.deepcopy(params)})
        return {}
