# Examples

## hello_agent.py — the M2 cross-language gate agent

A Rung-1 summarizer: `define_agent` + one memoized `ctx.step` wrapping
one `ctx.tools.call`. It speaks ARP over process **stdio** (length-
prefixed frames, 03 §6.2.1): stdout carries wire bytes only.

### Exact invocation (no install needed)

From the repository root:

```powershell
# Windows PowerShell
$env:PYTHONPATH = "packages/sdk-py/src"
python packages/sdk-py/examples/hello_agent.py
```

```bash
# POSIX
PYTHONPATH=packages/sdk-py/src python packages/sdk-py/examples/hello_agent.py
```

The script also self-bootstraps `src/` onto `sys.path` when the package
is not installed, so plain `python packages/sdk-py/examples/hello_agent.py`
works from the repo root as well. Optional installed form (needs an
environment with setuptools **and wheel**, or network for PEP 517
isolation — see `pyproject.toml` build-backend note):

```powershell
python -m pip install --no-build-isolation packages/sdk-py
python packages/sdk-py/examples/hello_agent.py
```

Requirements: Python 3.11.x (`>=3.11,<3.12`), stdlib only. Terminate the
subprocess by closing its stdin after the terminal exchange (or kill
it); the agent exits after `run.complete`/`run.fail` is acked.

### Wire expectations for the host (coordinator gate test)

1. **Read** one frame: `initialize` request.
   `params.supported_versions == ["arp/1"]`,
   `params.sdk == {name: "agentstore-agent", version: "0.1.0",
   language: "python", runtime_version: "python 3.11.9 (...)"}`,
   `params.requested_capabilities` includes `"durable_replay"`.
   Pre-handshake meta: `run_id`/`attempt` are `null`, `seq` starts at 1.
2. **Reply** (JSON-RPC result echoing the request `id`): `result`
   object with `selected_version: "arp/1"`, `granted_capabilities`
   (list), `limits: {max_frame_bytes: <int>, ...}` (honoured for
   subsequent frames), and a complete `run_context` — at minimum
   `run_id`, `attempt`, `agent_id` (`"com.example.summarizer"`),
   `agent_version` (`"1.0.0"`), `source` (e.g. `"developer_test"`),
   `execution_mode: "durable"`, `replay_info: {is_replay, ...}`, plus
   the remaining §6.4.5 fields the host normally binds
   (`chain_id`, `segment_seq`, `predecessor_run_id`, `patched_set`,
   `content_digest`, `signature_key_id`, `budget_snapshot`, ...).
3. **Read** the `initialized` notification (`params: {}`) — nothing
   else may be sent before it.
4. **Send** `run.start` request with
   `params: {run_id, attempt, input: {"text": "<any string>"}}`.
   Optional tolerant extras the agent understands: `started_at`
   (RFC 3339) anchors `ctx.now()`. The agent acks `{}` immediately,
   then runs.
5. **Answer** the agent's `tool.call` request:
   `params: {tool_id: "text.summarize", args: {"text": "<input text>"}}`;
   meta carries `step_path: "summarize#0"` and a non-null
   `idempotency_key` (64-char sha256 fingerprint hex). Reply result:
   `{"result": {"summary": "<any string>"}}` (echo the request `id`).
6. **Read** `run.complete` with
   `params: {"output": {"summary": "<echoed summary>"}}` and ack `{}`.
   On failure the agent sends `run.fail` with
   `{code, message, details?}` from the closed run.fail code set.

Optional probes the agent answers at any time: `ping` -> `{}`,
`shutdown.prepare` -> `{ready: <bool>}`, `cancel` notification ->
`run.fail{code: "cancelled"}`.

### Replay note for gate extensions

To exercise memoization, start a second attempt and send `run.resume`
with `params: {run_id, attempt: 2, replay_info: {...}, input: {...},
history: [{event_id, kind: "step.completed", step_path: "summarize#0",
recorded_at, payload: {result: {summary: "..."}}}]}`. The agent must
return the recorded summary with **zero** `tool.call` requests on the
second attempt.
