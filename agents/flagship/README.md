# AgentStore flagships (SDK M8) — local builds, NOT published

Four flagship agents built on the SDK's public Layer-1/Layer-2 APIs
(M6 patterns/templates as built), each with real logic, fake-transport
tests, a Manifest v2 example, and a small eval suite. **None of these
is published to the storefront.** Publish-to-storefront is blocked on
Portal D2/D3 (not built yet); everything below is built + tested +
evaluated locally via harness/emulator-style fakes only.

## Portfolio

| Flagship | Lang | Rung | Patterns (as built) | Tests |
|---|---|---|---|---|
| `research-analyst-ts/` Deep Research Analyst | TS | R2 (+ mapReduce fan-out) | `runMapReduce` -> per-item `runReactLoop` (declared `web.search`/`web.fetch` ToolRefs, compaction hook) -> `model.object` synthesis; citations bound to recorded step paths (`ctx.ui.citationList` + artifact report); budget escrow 600 minor | tsc 0; vitest **4 passed** |
| `pr-engineer-ts/` PR-to-Production | TS | R2 (approval + saga) | `graph`: investigate -> propose (draft PR under `ctx.saga`) -> `evaluatorOptimizer` test-fix loop (`ci.test` deterministic evaluator) -> CodeDiff preview -> HITL `approval.request` -> publish `pr.create`; reject/test-fail -> saga rollback -> `pr.cleanup` | tsc 0; vitest **5 passed** |
| `incident-triage-py/` Incident Triage | Py | R5 shape (trigger host-blocked) | webhook-shaped `serve` entry; secret-label redaction before any model call, tainted lines only quoted under declared practice; keyed CAS memory (`incident:<id>`); ack-vs-`ctx.sleep` escalation race (`ctx.race` + signal `wait_for`); `status.set` narration | unittest **6 OK**; compileall 0; mypy --strict clean |
| `concierge-py/` Marketplace Concierge | Py | R4 (child surface host-blocked) | supervisor over 3 exact pins; integer attenuation `min(requested, remaining)`; delegation seam -> `call_agent` when available, else CAS split recorder (`recorded_local_fallback`); `model.object` synthesis; CostSummary UI | unittest **8 OK**; compileall 0; mypy --strict clean |

Parity note: 2 TypeScript + 2 Python flagships, covering rungs R2
(x2, different shapes), R4, and R5-patterned. Each directory is
self-contained: agent entry, `manifest.example.json`, `eval.yaml`
(3 cases each, `expectOutputContains`; verified parseable by a real
YAML parser and run here via harness fakes, not the CLI), and its own
README with rung/patterns/blockers.

## Verification (exact, this build)

```text
research-analyst-ts:  tsc --noEmit (apps/api bin) -> TSC_EXIT=0
                      vitest run (apps/api bin)   -> Test Files 1 passed, Tests 4 passed
pr-engineer-ts:       tsc --noEmit (apps/api bin) -> TSC_EXIT=0
                      vitest run (apps/api bin)   -> Test Files 1 passed, Tests 5 passed
incident-triage-py:   python -m unittest discover -s tests -> Ran 6 tests, OK
                      python -m compileall -q    -> exit 0
                      py -3.13 -m mypy --strict  -> Success: no issues found in 1 source file
concierge-py:         python -m unittest discover -s tests -> Ran 8 tests, OK
                      python -m compileall -q    -> exit 0
                      py -3.13 -m mypy --strict  -> Success: no issues found in 1 source file
```

TS flagships run pre-install via apps/api binaries; their
`node_modules` junctions + tsconfig `paths` replicate workspace
resolution until `pnpm install` lands for these packages. Python
flagships are stdlib-only and put `packages/sdk-py/src` on
`sys.path` (sdk-py example pattern); mypy used Python 3.13
externally with `MYPYPATH=packages/sdk-py/src` (runtime tests used
Python 3.11.9, the SDK's pinned range).

## Checkpoint-4 evidence status

**Built and tested locally; storefront run pending.** The evidence
that exists today is unit/integration tests over fake transports
plus locally-run eval suites (above). There is no storefront run,
no S-UI real-mode seeding, and no published listing for any flagship
until Portal D2/D3 land — claiming otherwise would be fabrication.

## Publish path once Portal D3 lands (exact remaining steps)

1. `pnpm install` the two TS flagship packages (replace junctions
   with real workspace links); confirm tsc/vitest still green.
2. Publish real tool versions for `web.search`, `web.fetch`,
   `repo.read`, `ci.test`, `pr.draft`, `pr.create`, `pr.cleanup`;
   publish the three concierge child agents and replace the
   placeholder pin digests (`a`/`b`/`c` x64) in
   `concierge-py/agent.py` + `manifest.example.json` with their real
   published digests.
3. Generate final manifests through Portal codegen (canonical hash,
   `content_digest`, signing) from each `manifest.example.json`;
   resolve the PR engineer's repo target from grants instead of the
   `acme/widgets` constant.
4. Land the missing Python surfaces these flagships seam against:
   `ctx.trigger.register` (incident) and `ctx.call_agent` +
   `budget.split` wires (concierge) — then re-run py tests and add
   the wire-level `budget.split` assertion.
5. Submit all four through Portal D3 review; publish immutable
   versions; seed storefront listings in S-UI real mode.
6. Re-run each `eval.yaml` through the CLI/emulator against the
   published versions (not harness fakes) and record Checkpoint-4
   storefront evidence with sample sizes and dates.

## Publish blockers (summary)

- Portal D2/D3 not built: no publish, review, or storefront seeding path.
- Python SDK gaps (built 0.1.0): no `ctx.trigger.register`, no
  `ctx.call_agent`/`spawn_child`, no `ctx.budget`/`budget.split`
  public surface (`packages/sdk-py/src/agentstore_agent/context.py`
  stubs). Incident trigger registration and concierge child execution
  are therefore recorded/declared locally, labelled as such.
- Placeholder concierge child digests until children are published.
- Real tool catalog versions/digests until tools are published.
