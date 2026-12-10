# agentstore-test (packages/test-py)

Python mirror of `@agentstore/test` (TS) at **honest-minimal scope**:
stdlib-only `unittest` harness driving a real `agentstore_agent.serve()`
over an in-memory transport pair against a Python fake host
(`src/agentstore_test/host.py`, the sdk-py e2e FakeHost precedent
generalized). Design authority: `docs/sdk/07-test-strategy.md` §8 + §14.

## API

```python
from agentstore_test import TestHarness, scripted_model, verify_crash_resilience

harness = TestHarness(
    agent_def,
    model=scripted_model(["hello-out"]),                # or {"object": {...}} / {"error": {"status": 429}}
    tools={"text.summarize": {"fail_times": 2, "result": {"summary": "done"}}},
    approvals="deny",                                    # or "approve" / {pattern: decision} / callable(key, req)
    secrets={"api_key": "canary-value"},
)
result = await harness.run({"text": "hi"})               # HarnessResult{output, error, history_kinds, tool_calls, model_calls, ...}
await harness.clock.advance(60_000)                      # VirtualClock: advance / advance_to / run_until_idle
report = await verify_crash_resilience(agent_def, input, strategy="every_event")
```

- `TestHarness(agent_def, *, model, tools, approvals, secrets, clock, timeout)`
  — one harness drives exactly one run (fresh host store per run).
- `await harness.run(input, auto_advance=True)` — auto-advances virtual
  timers to their due instants while the run waits; resolves with terminal
  output or a typed `error` dict.
- `await harness.run_with_crash_at(input, k)` — fake host raises its crash
  signal after the k-th history event (before responding), teardown closes
  transports first (EOF fails pending futures — cancelling `serve()` alone
  deadlocks against the SDK's shielded timer-cancel cleanup), then a fresh
  `serve()` resumes with history embedded in `run.resume` params.
- `verify_crash_resilience(agent, input, strategy="every_event" | {"sample": [...]}, max_exhaustive=12)`
  — clean run measures N; `every_event` is **refused above N=12** (the
  documented bound for this minimal harness; use `sample` beyond it).
  Raises `CrashResilienceAssertionError` (an `AssertionError`) listing all
  failing k, with `.report` attached.
- Tool doubles: handler callable, fixed result value,
  `{"result": v}`, or `{"fail_times": n, "error": {...}, "result": v}`.
  Every `tool.call` wire is recorded (`tool_calls`, idempotency key
  included); `tool_executions` counts non-deduped dispatches.
- Secrets: `secret.get` mints handles; `$secret_ref` substitution into
  tool args happens host-side before handlers see them. Values never
  appear on the wire.

## Parity gaps vs @agentstore/test (TS) — intentional, documented

| Area | TS harness | This Python harness |
|---|---|---|
| Host | arp-spec ScriptedHost (full simulator) | Minimal FakeHost in this package |
| Model matching | prompt-regex / turn / tool matchers | Sequential script only (+ idempotency-key response cache) |
| Streaming model chunks | Supported on streaming wires | Not supported (entries are single-shot) |
| Cassette record/replay | JSON cassette + secret scrubbing | **Not included** |
| Approvals | Pending request → resolved notification | Direct decision response (still recorded in history) |
| Dedupe | R-4 (run, op, key), error outcomes stored | Successful outcomes only |
| Memory/artifacts/budget/children/triggers | Via ScriptedHost | Generic `{}` ack, recorded in `host.unexpected` |
| Crash bound | every_event (N≤23 in tests) | every_event capped at N≤12 |
| History replay shape | SDK `command.scheduled` records (host-appended) | Host-recorded `*.completed` events embedded in `run.resume` (Py SDK extractor shapes) |
| Budget spent | ScriptedHost ledger | Always 0 (fake host charges nothing) |

## Run

Stdlib only; `agentstore_agent` comes from the sibling sdk-py source tree
(tests insert `../sdk-py/src` on `sys.path`, the sdk-py dev model):

```powershell
python -m unittest discover -s tests
python -m compileall -q src tests
```

Typecheck (strict, external mypy if available — needs a Python 3.11
importable `agentstore_agent`; with MYPYPATH pointing at both src trees):
`mypy` using `[tool.mypy] strict = true` in `pyproject.toml`.
