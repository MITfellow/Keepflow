# agentstore-agent (Python SDK, M3)

Python SDK for AgentStore agents: distribution `agentstore-agent`, import
`agentstore_agent`. **Stdlib-only** (ADR-0016; pydantic deferred),
requires Python `>=3.11,<3.12`.

```python
from dataclasses import dataclass
from agentstore_agent import define_agent, serve, stdio_transport

@dataclass
class In:
    text: str

@dataclass
class Out:
    summary: str

@define_agent(id="com.example.summarizer", version="1.0.0", input=In, output=Out, tiers=["fast"])
async def summarizer(ctx) -> Out:
    result = await ctx.step("summarize", lambda: ctx.tools.call("text.summarize", {"text": ctx.input.text}))
    return Out(summary=result["summary"])

if __name__ == "__main__":
    import asyncio
    asyncio.run(serve(summarizer, stdio_transport()))
```

What exists in M2: JCS canonicalization + command fingerprints
(`canonical.py`), the ADR-0016 deterministic PRNG (`prng.py`),
length-prefixed framing and asyncio/stdio/in-memory transports with
seq tracking, request/response correlation and stream credit receiving
(`framing.py`, `transport.py`), the `initialize` handshake + client
(`client.py`), `AgentContext` with anchored `now()`, deterministic
`random()`/`uuid()`, memoized `step()`, wire `tools.call` and
`model.generate`/`model.object` (bounded repair), and the `serve()`
run loop (`agent.py`, `context.py`).

M3 adds (`context.py`, 04 §5/§6/§15 + 03 R-2): durable timers
`ctx.sleep(ms|timedelta)` / `ctx.sleep_until(dt)` over `timer.start`
(`delay_ms` authoritative; replay resolves from recorded `timer.fired`
without waiting); signals (`define_signal`, `ctx.signal(name)`,
`ctx.signal.send/wait_for`) and `ctx.wait_for(*sources, timeout=...)`
races over signal/approval/child/timeout sources returning
`WaitResult{source_kind, source_id, value}`, with `group_id` on every
wait-creating wire call and `wait.cancel` (+ `timer.cancel`) for
losers; approvals (`ctx.approval.request`, `on_timeout="reject"|"return_timeout"`,
typed `ApprovalDeniedError`/`ApprovalExpiredError`/`ApprovalTimeoutError`,
actions passed through); sagas (`ctx.saga.add(name, compensate)` →
`saga.register`, LIFO compensations run as steps via
`ctx.saga.run_compensations()` or `async with ctx.saga.scope():`,
failures → `SagaIncompleteError` subcode `saga_incomplete`);
structured concurrency (`ctx.parallel`, `ctx.all/any/race` in
declaration order, `async with ctx.scope(timeout=..., budget_minor=...)`
cancelling tracked children on exit, `ctx.shield` async-context-manager
and `await ctx.shield(fn)` forms); `ctx.patched(id)` over
`run_context.patched_set` with `patch.marker` acks flushed before the
next command (recorded markers win on replay);
`ctx.continue_as_new(state, carry_memory=..., carry_budget=...)` at
command boundaries (raises `ContinueAsNewSignal`); and checkpoint mode
(`define_agent(..., execution_mode="checkpoint")` + `ctx.checkpoint(state)`
over `checkpoint.save`, step memoization off). Child awaiting
(`ctx.child(id)`, `run.await`) is implemented; child spawning, memory,
artifacts, secrets, budget and input requests remain typed
`UnsupportedError` stubs (M4+).

Run tests (no install needed; `src/` is put on the path by the tests):

```powershell
python -m unittest discover -s tests -v
```

See `examples/README.md` for the exact subprocess invocation and the
wire expectations a host must satisfy.
