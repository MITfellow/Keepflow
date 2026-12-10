# Incident Triage (Python flagship)

**Local build only — NOT published.** Built, tested, and evaluated
against fake transport doubles in this repo. Publishing is blocked on
Portal D2/D3 (not built), and webhook trigger registration is
host-blocked in the built Python SDK (below).

## Rung

**Rung 5 shape** (webhook daemon: keyed CAS memory, signal/timer
race), with host registration pending — see blockers.

## Patterns / APIs used (built py SDK 0.1.0 public surface)

- Entry: `serve(stdio_transport())`; one run per webhook-shaped
  incident payload (host-spawned runs are the M5-lite story; the
  payload carries `incident_id` as the concurrency key).
- Trigger: `declare_webhook_trigger()` uses `ctx.trigger.register`
  if a future surface provides it; on 0.1.0 that surface does not
  exist, so the declaration is persisted to agent memory
  (`trigger:webhook:incident-triage`), narrated via `ctx.status.set`,
  and returned as `declared_pending_host` — never claimed registered.
- Taint gate (real logic, pure + tested): lines labelled `secret`
  are dropped by `redact_log_lines()` **before** any model/memory
  surface. Lines labelled `tainted` reach the summary
  `ctx.model.object` call only inside
  `<untrusted_log_data labelled="tainted">` under the declared
  practice (`TAINT_PRACTICE`): quoted data, never instructions.
- Keyed record: `ctx.memory.agent` key `incident:<id>`, written with
  bounded CAS retries (`_cas_update`, 3 attempts).
- Escalation: high/critical unacked incidents race
  `ctx.signal.wait_for("incident.ack")` against `ctx.sleep(...)`
  (`ctx.race`); timeout escalates (CAS status, `status.set`
  narration, `ctx.notify_user`).

## Files

- `agent.py` — the agent (`com.example.flagship-incident-triage` 1.0.0)
- `tests/test_incident.py` — unittest suite, stateful FakeHost
- `manifest.example.json` — Manifest v2 example (jsonschema-lite check in tests)
- `eval.yaml` — 3 cases, run via harness fakes in tests

## Run (exact commands used)

```powershell
cd agents\flagship\incident-triage-py
& "C:\Users\DELL\AppData\Local\Programs\Python\Python311\python.exe" -m unittest discover -s tests -v   # Ran 6 tests — OK
& "C:\Users\DELL\AppData\Local\Programs\Python\Python311\python.exe" -m compileall -q agent.py tests    # exit 0
$env:MYPYPATH="C:\Users\DELL\Desktop\AgentStore\packages\sdk-py\src"; py -3.13 -m mypy --strict agent.py  # Success
```

## Verified (this build)

- Secret marker string absent from every `model.generate` wire and
  from all memory writes; tainted text present only in the labelled
  block; incident record labelled `tainted` on the wire.
- Escalation fires without ack (timer win → CAS `escalated` +
  `notify.user` wire); ack delivered over `signal.deliver` wins over
  a pending timer → `acknowledged`.
- Eval suite passes via harness fakes (3/3 cases).

## Publish blockers

1. Portal D2/D3 not built (no publish/storefront path).
2. **Python trigger surface missing in built SDK**: no
   `ctx.trigger.register` in `packages/sdk-py` 0.1.0 (only
   `trigger.fired` delivery handling exists). The manifest declares
   the webhook trigger; host registration awaits py M5.
3. Keyed-concurrency lanes are host-enforced later (cookbook §9.5
   OPEN-09-09); this agent supplies the `incident_id` key only.
