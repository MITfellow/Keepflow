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
(`ctx.child(id)`, `run.await`) is implemented; child spawning, budget
and input requests remain typed `UnsupportedError` stubs (M5+).

M4 adds (`context.py`, 05 section 6 + App.C): `ctx.memory` namespace
handles (`run/session/user/agent/team` with async
`get/put/cas/delete/list/query`, flat `ctx.memory.get(...)` helpers,
and `export_user()` over `memory.export`) as recorded commands —
deterministic `memory.*#n` paths resolved from history/step cache in
durable mode, fingerprint idempotency keys on the wire, JSON values
gated via canonicalize (`InvalidArgumentError` when unserializable),
security `labels` plus discovery `memory_labels` propagated (union
with a value's `__arp_labels__`), CAS conflicts mapped to
`PreconditionFailedError` subcode `cas_conflict`, and query hits
carrying provenance; `ctx.artifacts` (`put` accepts bytes/str/
async-iter/JSON/spillover, dual-encoded `$bytes_base64` envelope +
`content_base64` for host compat, `get` with offset/length ranges,
`get_stream`/`get_range`/`get_text`, `list`/`delete`, and a `ref`
helper returning the exact `{"$artifact", "sha256", "bytes"}`
spillover dict); `ctx.ui` builders for all 17 agent-ui catalogue
components returning schema-shaped dicts, plus `render`/`patch`/
`remove` over `ui.render` and `notify_user`; `ctx.context` pinned/
evictable segments with a token tracker labelled `wire` or
`estimate` (never silent) and a recorded `compact` step (artifact
offload of evicted raw turns, then `model.generate` summary); and
handle-only `ctx.secrets` (`SecretHandle` serializes as
`{"$secret_ref": id}` only inside tool args — exposure in log/ui/
model raises `SecretExposureError`).

Run tests (no install needed; `src/` is put on the path by the tests):

```powershell
python -m unittest discover -s tests -v
```

See `examples/README.md` for the exact subprocess invocation and the
wire expectations a host must satisfy.
