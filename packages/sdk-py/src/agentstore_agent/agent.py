"""Agent definition, tool refs, and the serve() run loop (05 App.C, 03 6.4/6.5).

``serve(agent, transport)`` performs the handshake first, acks
``run.start``/``run.resume`` (result ``{}``) before executing the
handler so a sequential host can never deadlock against a tool/model
call, answers ``ping`` at Layer 0 while user code runs, maps
``cancel`` to asyncio task cancellation -> ``run.fail{code:
"cancelled"}``, and emits ``run.complete``/``run.fail`` terminal
requests with derived idempotency keys.
"""

from __future__ import annotations

import asyncio
import inspect
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

from .canonical import fingerprint_command
from .client import ArpClient
from .context import AgentContext, ContinueAsNewSignal, extract_anchor, extract_m3_history, extract_step_cache
from .errors import (
    AgentCancelledError,
    AgentStoreError,
    ConflictError,
    InternalError,
    ProtocolError,
    SagaIncompleteError,
    UnsupportedError,
    RUN_FAIL_CODES,
)
from .transport import Endpoint, ensure_endpoint, stdio_transport

__all__ = [
    "AgentDefinition",
    "ToolRef",
    "define_agent",
    "define_tool",
    "serve",
    "serve_stdio",
]


@dataclass(frozen=True)
class ToolRef:
    """Bound tool identity (05 3.1). No handler in production paths."""

    name: str
    idempotency: str = "idempotent"
    input_model: Any = None
    output_model: Any = None
    handler: Any = None

    @property
    def tool_id(self) -> str:
        return self.name

    @property
    def input(self) -> Any:
        return self.input_model

    @property
    def output(self) -> Any:
        return self.output_model

    def __call__(self, fn: Any) -> "ToolRef":
        """Decorator form: attach a test-double handler to the ref."""
        return ToolRef(
            name=self.name,
            idempotency=self.idempotency,
            input_model=self.input_model,
            output_model=self.output_model,
            handler=fn,
        )


def define_tool(
    _fn_or_name: Any = None,
    /,
    *,
    name: Optional[str] = None,
    tool_id: Optional[str] = None,
    input: Any = None,
    output: Any = None,
    input_model: Any = None,
    output_model: Any = None,
    idempotency: str = "idempotent",
    handler: Any = None,
) -> ToolRef:
    """Build a ToolRef: define_tool(name=..., input=..., output=..., idempotency=...).

    Also usable as a decorator attaching a local handler:
    ``@define_tool(name="x") async def handler(args): ...`` returns a
    ToolRef carrying the handler (test doubles only).
    """
    resolved_name = tool_id or name
    if isinstance(_fn_or_name, str):
        resolved_name = resolved_name or _fn_or_name
    elif _fn_or_name is not None:
        if handler is None and callable(_fn_or_name):
            handler = _fn_or_name
        resolved_name = resolved_name or getattr(_fn_or_name, "__name__", None)
    if not resolved_name:
        raise TypeError("define_tool requires a tool name")
    return ToolRef(
        name=str(resolved_name),
        idempotency=idempotency,
        input_model=input_model if input_model is not None else input,
        output_model=output_model if output_model is not None else output,
        handler=handler,
    )


@dataclass
class AgentDefinition:
    """A registered agent: identity + schemas + run coroutine (P-60)."""

    id: str
    version: str = "0.1.0"
    input_model: Any = None
    output_model: Any = None
    tiers: tuple[str, ...] = ()
    tools: Optional[tuple[Any, ...]] = None
    required_scopes: tuple[str, ...] = ()
    execution_mode: str = "durable"
    run: Callable[..., Any] = field(default=lambda ctx: None)
    options: dict[str, Any] = field(default_factory=dict)

    @property
    def name(self) -> str:
        return self.id

    @property
    def agent_id(self) -> str:
        return self.id

    async def run_with(self, ctx: AgentContext) -> Any:
        result = self.run(ctx)
        if inspect.isawaitable(result):
            result = await result
        return result

    async def __call__(self, ctx: AgentContext) -> Any:
        return await self.run_with(ctx)


def define_agent(
    _run_or_name: Any = None,
    _version: Any = None,
    /,
    *,
    name: Optional[str] = None,
    id: Optional[str] = None,
    version: Optional[str] = None,
    input: Any = None,
    output: Any = None,
    input_model: Any = None,
    output_model: Any = None,
    tiers: Any = (),
    tools: Any = None,
    required_scopes: Any = (),
    execution_mode: Optional[str] = None,
    **options: Any,
) -> Any:
    """Register an agent (P-60). All of these forms are equivalent::

        @define_agent(id="com.example.x", version="1.0.0", input=In, output=Out)
        async def run(ctx): ...

        @define_agent("com.example.x", version="1.0.0", input=In, output=Out)
        async def run(ctx): ...

        agent = define_agent(id="...", version="...", input=In, output=Out)(run_fn)
        agent = define_agent(run_fn, id="...", version="...", input=In, output=Out)

    Bare ``@define_agent`` (no parentheses) also works. ``input`` /
    ``output`` accept a dataclass model class, a JSON-Schema dict, or
    None (plain JSON). Extra keyword options (model_pins, mode, ...)
    are recorded on the definition for manifest emission later.
    """
    resolved_id = id or name
    resolved_version = version or _version or "0.1.0"
    run_fn: Any = None
    if callable(_run_or_name):
        run_fn = _run_or_name
        resolved_id = resolved_id or getattr(run_fn, "__name__", "agent")
    elif isinstance(_run_or_name, str):
        resolved_id = resolved_id or _run_or_name
    if input_model is not None and input is not None and input_model is not input:
        raise TypeError("define_agent: pass only one of input / input_model")
    if output_model is not None and output is not None and output_model is not output:
        raise TypeError("define_agent: pass only one of output / output_model")
    resolved_input = input_model if input_model is not None else input
    resolved_output = output_model if output_model is not None else output
    resolved_tiers = tuple(tiers) if tiers else ()
    resolved_tools = tuple(tools) if tools is not None else None
    resolved_scopes = tuple(required_scopes) if required_scopes else ()
    extra_options = dict(options)

    if "modelPins" in extra_options and "model_pins" not in extra_options:
        extra_options["model_pins"] = extra_options.pop("modelPins")

    # Execution mode (04 §2): explicit execution_mode wins, then mode=
    # ("replay" -> "durable"); segments record the authoritative mode in
    # run_context at runtime, which overrides this declaration there.
    mode_raw = execution_mode or extra_options.pop("execution_mode", None) or extra_options.pop("mode", None)
    resolved_mode = "durable"
    if mode_raw is not None:
        mode_value = str(mode_raw)
        if mode_value == "checkpoint":
            resolved_mode = "checkpoint"
        elif mode_value in ("durable", "replay"):
            resolved_mode = "durable"
        else:
            raise TypeError(f"define_agent: execution_mode must be 'durable' or 'checkpoint', got {mode_raw!r}")
    extra_options["execution_mode"] = resolved_mode

    def _build(fn: Any) -> AgentDefinition:
        return AgentDefinition(
            id=str(resolved_id or getattr(fn, "__name__", "agent")),
            version=str(resolved_version),
            input_model=resolved_input,
            output_model=resolved_output,
            tiers=resolved_tiers,
            tools=resolved_tools,
            required_scopes=resolved_scopes,
            execution_mode=resolved_mode,
            run=fn,
            options=dict(extra_options),
        )

    if run_fn is not None:
        return _build(run_fn)
    return _build


def _events_from_params(params: dict[str, Any]) -> list[Any]:
    for key in ("history", "events", "history_events"):
        value = params.get(key)
        if isinstance(value, list):
            return list(value)
    return []


def _input_from_events(events: list[Any]) -> Any:
    for event in events:
        if not isinstance(event, dict):
            continue
        raw_payload = event.get("payload")
        payload: dict[str, Any] = dict(raw_payload) if isinstance(raw_payload, dict) else {}
        for source in (payload, event):
            if "input" in source:
                return source["input"]
    return None


def _fail_params(error: AgentStoreError, extra_details: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    code = error.code if error.code in RUN_FAIL_CODES else "internal"
    details = dict(error.details)
    if extra_details:
        details.update(extra_details)
    params: dict[str, Any] = {
        "code": code,
        "message": (error.message or code)[:500],
    }
    if details:
        params["details"] = details
    return params


def _terminal_key(ctx: AgentContext, method: str) -> str:
    return fingerprint_command(method, "", {"run_id": ctx.meta.run_id, "method": method})


async def serve(
    agent: Any,
    transport: Any = None,
    *,
    history: Any = None,
    history_cache: Any = None,
    requested_capabilities: Any = None,
    sdk_name: str = "agentstore-agent",
    close_transport: bool = True,
) -> None:
    """Run the agent session loop until terminal completion or EOF.

    ``transport`` may be a MessageTransport, an Endpoint, an asyncio
    ``(reader, writer)`` pair, or None (process stdio). ``history`` /
    ``history_cache`` supply resume step-cache data when the host does
    not embed it in run.resume params (events list, or a
    ``{step_path: result}`` mapping).
    """
    if isinstance(agent, AgentDefinition):
        definition = agent
    elif callable(agent):
        definition = define_agent(agent)
    else:
        raise TypeError("serve: agent must be an AgentDefinition or run callable")

    endpoint: Endpoint = (
        ensure_endpoint(transport) if transport is not None else ensure_endpoint(stdio_transport())
    )
    client = ArpClient(endpoint)
    run_done = asyncio.Event()
    run_task_holder: dict[str, Any] = {"ctx": None, "task": None}

    async def _send_fail(ctx: AgentContext, params: dict[str, Any]) -> None:
        try:
            await client.request(
                "run.fail", params, idempotency_key=_terminal_key(ctx, "run.fail")
            )
        except Exception:
            pass

    async def _run_saga_compensations(ctx: AgentContext) -> Optional[SagaIncompleteError]:
        """Shielded LIFO rollback before terminal failure (04 §4.5/§15.4)."""
        saga = getattr(ctx, "saga", None)
        if saga is None or len(saga) == 0:
            return None
        try:
            await ctx._await_shielded(saga.run_compensations())
        except SagaIncompleteError as exc:
            return exc
        except Exception:
            return None
        return None

    async def _execute(ctx: AgentContext) -> None:
        try:
            output = await definition.run_with(ctx)
        except ContinueAsNewSignal:
            # run.continue_as_new already closed the segment atomically;
            # saga registrations carry to the successor (04 §15.3) and no
            # run.complete/run.fail is emitted for this segment.
            run_done.set()
            return
        except asyncio.CancelledError:
            task = asyncio.current_task()
            if task is not None and hasattr(task, "uncancel"):
                task.uncancel()
            saga_error = await _run_saga_compensations(ctx)
            fail_error: AgentStoreError = AgentCancelledError("run cancelled")
            extra: dict[str, Any] = {}
            if saga_error is not None:
                extra.update(saga_error.details)
                extra["subcode"] = "saga_incomplete"
                fail_error = SagaIncompleteError(
                    "run cancelled; saga compensations incomplete",
                    details=extra,
                    cause=AgentCancelledError("run cancelled"),
                )
            await _send_fail(ctx, _fail_params(fail_error, extra or None))
            run_done.set()
            raise
        except AgentStoreError as exc:
            saga_error = await _run_saga_compensations(ctx)
            if saga_error is not None:
                saga_error.__cause__ = exc
                await _send_fail(ctx, _fail_params(saga_error, saga_error.details))
            else:
                await _send_fail(ctx, _fail_params(exc))
            run_done.set()
            return
        except Exception as exc:
            saga_error = await _run_saga_compensations(ctx)
            internal = InternalError("agent execution failed")
            if saga_error is not None:
                saga_error.__cause__ = exc
                await _send_fail(ctx, _fail_params(saga_error, saga_error.details))
            else:
                await _send_fail(
                    ctx,
                    _fail_params(
                        internal,
                        {"error_type": type(exc).__name__},
                    ),
                )
            run_done.set()
            return
        try:
            output_json = ctx.validate_output(output)
        except AgentStoreError as exc:
            await _send_fail(ctx, _fail_params(exc))
            run_done.set()
            return
        except Exception as exc:
            await _send_fail(
                ctx,
                _fail_params(
                    InternalError("agent output validation failed"),
                    {"error_type": type(exc).__name__},
                ),
            )
            run_done.set()
            return
        try:
            await client.request(
                "run.complete",
                {"output": output_json},
                idempotency_key=_terminal_key(ctx, "run.complete"),
            )
        except Exception:
            pass
        run_done.set()

    try:
        await client.handshake(requested_capabilities=requested_capabilities, sdk_name=sdk_name)
        run_context = dict(client.run_context)
        while not run_done.is_set():
            inbound_task = asyncio.ensure_future(endpoint.next_inbound())
            done_task = asyncio.ensure_future(run_done.wait())
            try:
                finished, _pending = await asyncio.wait(
                    {inbound_task, done_task}, return_when=asyncio.FIRST_COMPLETED
                )
            except asyncio.CancelledError:
                inbound_task.cancel()
                done_task.cancel()
                raise
            if done_task in finished and inbound_task not in finished:
                done_task.cancel()
                inbound_task.cancel()
                break
            done_task.cancel()
            try:
                message = await inbound_task
            except AgentStoreError:
                break
            if message is None:
                break
            method = message.get("method")
            params_raw = message.get("params")
            params: dict[str, Any] = dict(params_raw) if isinstance(params_raw, dict) else {}

            if method in ("run.start", "run.resume"):
                active = run_task_holder["task"]
                if active is not None and not active.done():
                    await endpoint.respond(
                        message,
                        error=ConflictError("a run is already active on this session"),
                    )
                    continue
                events = _events_from_params(params)
                direct_cache = params.get("history_cache") if isinstance(params.get("history_cache"), dict) else None
                cache, times = extract_step_cache(events, direct_cache)
                if isinstance(history, list):
                    extra_cache, extra_times = extract_step_cache(list(history), None)
                    cache.update(extra_cache)
                    times.update(extra_times)
                elif isinstance(history, dict):
                    extra_cache, extra_times = extract_step_cache(None, history)
                    cache.update(extra_cache)
                    times.update(extra_times)
                if isinstance(history_cache, dict):
                    extra_cache, extra_times = extract_step_cache(None, history_cache)
                    cache.update(extra_cache)
                    times.update(extra_times)
                elif isinstance(history_cache, list):
                    extra_cache, extra_times = extract_step_cache(list(history_cache), None)
                    cache.update(extra_cache)
                    times.update(extra_times)
                starter_input: Any = params.get("input")
                if starter_input is None and method == "run.resume":
                    starter_input = _input_from_events(events)
                if starter_input is None:
                    starter_input = {}
                anchor = extract_anchor(params, run_context, events)
                start_run_id = params.get("run_id")
                start_attempt = params.get("attempt")
                endpoint.bind(
                    start_run_id if isinstance(start_run_id, str) else None,
                    start_attempt if isinstance(start_attempt, int) and not isinstance(start_attempt, bool) else None,
                )
                all_history_events: list[Any] = list(events)
                if isinstance(history, list):
                    all_history_events.extend(list(history))
                if isinstance(history_cache, list):
                    all_history_events.extend(list(history_cache))
                # Touch the extractor so its cache shape stays import-checked
                # on this path; AgentContext re-extracts from the raw events.
                _ = extract_m3_history(all_history_events)
                checkpoint_resume: Any = params.get("checkpoint_state", params.get("checkpoint"))
                ctx_kwargs: dict[str, Any] = {}
                if checkpoint_resume is not None:
                    ctx_kwargs["checkpoint_state"] = checkpoint_resume
                try:
                    ctx = AgentContext(
                        client,
                        definition=definition,
                        input_data=starter_input,
                        meta=run_context,
                        run_start_params=params,
                        history_cache=cache,
                        history_times=times,
                        anchor=anchor,
                        history_events=all_history_events,
                        **ctx_kwargs,
                    )
                except AgentStoreError as exc:
                    await endpoint.respond(message, error=exc)
                    continue
                run_task_holder["ctx"] = ctx
                run_done.clear()
                await endpoint.respond(message, result={})
                run_task_holder["task"] = asyncio.ensure_future(_execute(ctx))
            elif method == "ping":
                await endpoint.respond(message, result={})
            elif method == "shutdown.prepare":
                active_task = run_task_holder["task"]
                ready = active_task is None or active_task.done()
                await endpoint.respond(message, result={"ready": ready})
                if ready:
                    break
            elif method == "cancel":
                ctx_obj = run_task_holder["ctx"]
                if isinstance(ctx_obj, AgentContext):
                    ctx_obj._request_cancel()
                active_task = run_task_holder["task"]
                if active_task is not None and not active_task.done():
                    active_task.cancel()
            elif method == "query.invoke":
                await endpoint.respond(
                    message,
                    error=UnsupportedError(
                        "query.invoke handlers are not implemented in Python SDK"
                    ),
                )
            elif method in (
                "timer.fired",
                "signal.deliver",
                "approval.resolved",
                "input.provided",
                "child.completed",
                "wait.cancelled",
                "trigger.fired",
            ):
                ctx_obj = run_task_holder["ctx"]
                if isinstance(ctx_obj, AgentContext):
                    ctx_obj.deliver_notification(str(method), params)
                # With no active run the notification is dropped (no buffer
                # survives across segments; hosts re-deliver on resume).
            else:
                if "id" in message and isinstance(method, str):
                    await endpoint.respond(
                        message,
                        error=UnsupportedError(
                            f"host method {method!r} is not implemented in Python SDK"
                        ),
                    )
                # Unknown notifications are dropped.
            if run_done.is_set():
                break
    finally:
        active_task = run_task_holder["task"]
        if active_task is not None and not active_task.done():
            active_task.cancel()
            try:
                await active_task
            except BaseException:
                pass
        if close_transport:
            await endpoint.close()


async def serve_stdio(agent: Any, **kwargs: Any) -> None:
    """Serve over process stdin/stdout (subprocess agents)."""
    await serve(agent, stdio_transport(), **kwargs)


# Re-exported for ProtocolError catchability in serve() callers.
__all__ += ["ProtocolError"]
