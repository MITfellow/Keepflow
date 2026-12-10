# Marketplace Concierge (Python flagship)

**Local build only — NOT published.** Full supervisor logic is built
and tested locally; child execution is host-blocked in the built
Python SDK (below), so delegations record splits locally instead of
settling revenue. Nothing here is published or live.

## Rung

**Rung 4** (supervisor over attenuated specialists, cookbook §9.4),
with child calls host-blocked in Python today.

## Patterns / APIs used (built py SDK 0.1.0 public surface)

- Supervisor sequence over three declared specialists, each an
  EXACT pin (`validate_pin`: agent_id + semver + hex64 digest;
  ranges rejected).
- Attenuation in integer minor units: `attenuate()` =
  `min(requested, parent remaining)` per child, sequential against
  the input cap (default 800; children request 200/250/300).
- Delegation seam `delegate()`: calls `ctx.call_agent(pin, payload,
  budget_minor=..., scopes=[...])` when that surface works; on the
  built SDK it raises `UnsupportedError` (stub), so the seam falls
  back to a durable split recorder — CAS-appended entries
  `{agent_id, agent_version, amount_minor, scopes, status}` in agent
  memory (`concierge:split-recorder`), status
  `recorded_local_fallback` with reason `py_child_surface_unavailable`.
  Revenue settlement itself is host/ledger-side by design (§7.4).
- Synthesis via `ctx.model.object`; cost shown with
  `ctx.ui.cost_summary` + `ctx.ui.render`.

## SDK gap (verified, load-bearing)

Built `packages/sdk-py` 0.1.0: `AgentContext.call_agent` /
`spawn_child` raise UnsupportedError and `ctx.budget` is an
unsupported stub (`context.py`, `_BudgetHandle` / `call_agent`
stubs) — no public surface emits `agent.call` or `budget.split`
wires. Therefore the wire-level `budget.split` assertion requested
for this flagship is **deferred to py M5**; tests assert the
recorder entries, attenuation arithmetic, and the seam's
completed-branch forwarding (stub-ctx unit test, clearly labelled).

## Files

- `agent.py` — the agent (`com.example.flagship-marketplace-concierge` 1.0.0)
- `tests/test_concierge.py` — unittest suite, FakeHost + labelled seam stub
- `manifest.example.json` — Manifest v2 example; `children[]` = the 3 pins (placeholder digests!)
- `eval.yaml` — 3 cases, run via harness fakes in tests

## Run (exact commands used)

```powershell
cd agents\flagship\concierge-py
& "C:\Users\DELL\AppData\Local\Programs\Python\Python311\python.exe" -m unittest discover -s tests -v   # Ran 8 tests — OK
& "C:\Users\DELL\AppData\Local\Programs\Python\Python311\python.exe" -m compileall -q agent.py tests    # exit 0
$env:MYPYPATH="C:\Users\DELL\Desktop\AgentStore\packages\sdk-py\src"; py -3.13 -m mypy --strict agent.py  # Success
```

## Verified (this build)

- Full runs: 3 delegations, amounts [200, 250, 300] (cap 800) and
  [200, 250, 50] (cap 500); recorder holds all splits in order;
  CostSummary render wire totals match.
- Seam unit test: exact pin + attenuated budget + scopes forwarded.
- Pin/range validation units; eval suite passes (3/3).

## Publish blockers

1. Portal D2/D3 not built (no publish/storefront path).
2. **Placeholder child digests** (`a`/`b`/`c` ×64): real published
   child versions must exist first; digests replaced at publish.
3. **py child/budget surface missing** (above): until py M5 lands
   `call_agent` + `budget.split`, no wire-level split assertion or
   real child execution is possible from Python.
