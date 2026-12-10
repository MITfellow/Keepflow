# PR-to-Production Engineer (TypeScript flagship)

**Local build only — NOT published.** Built, tested, and evaluated
against fake transports in this repo. Publishing is blocked on Portal
D2/D3 (not built); see `agents/flagship/README.md`.

## Rung

**Rung 2** (approval-gated workflow with saga, cookbook §9.2).

## Patterns used (Layer-1 public APIs only, SDK M6 as built)

- `patterns.graph` (`defineGraph`/`runGraph`, budget 1500 minor):
  `investigate -> propose -> testfix -> decide -> preview -> review
  -> publish`, with `review -> cleanup` on denial and
  `decide -> cleanup` when tests never pass.
- Investigate: `runReactLoop` over `repo.read`.
- Propose: `ctx.model.object` patch, then a draft PR (`pr.draft`)
  under Layer-1 `ctx.saga` whose compensation calls `pr.cleanup`.
- Test-fix loop: `runEvaluatorOptimizer` whose deterministic
  evaluator runs the `ci.test` tool (score = passed/total, threshold
  1.0, max 3 iterations, best-on-exhaustion labelled). No LLM judge
  where tests can decide (cookbook §6.2).
- Preview: `ctx.ui.codeDiff` rendered (`ui.render` wire) and the diff
  carried in the HITL `approval.request` preview.
- Publish: `pr.create` tool call exactly once after approval; saga
  cleared so the published PR is never compensated.
- Reject/test-failure: `ctx.saga.rollback` runs the `pr.cleanup`
  compensation; `pr.create` is never called (asserted on the wire).
- Approval uses fixed safe defaults — no publisher knob can skip the
  HITL gate (S-149).

## Files

- `src/agent.ts` — the agent (`com.example.flagship-pr-engineer` 1.0.0, repo `acme/widgets`)
- `test/pr-engineer.test.ts` — m6-style fake-transport tests
- `manifest.example.json` — Manifest v2 example (zod-validated in tests)
- `eval.yaml` — 3 cases (`approval`/`ciMode` are runner-local extensions)

## Run (pre-install, exact commands used)

```powershell
cd agents\flagship\pr-engineer-ts
& ..\..\..\apps\api\node_modules\.bin\tsc.cmd --noEmit -p tsconfig.json   # exit 0
& ..\..\..\apps\api\node_modules\.bin\vitest.cmd run                      # 5 passed
```

## Verified (this build)

- Approve: publishes once with the post-testfix diff; cleanup never called.
- Reject: cleanup called once with the draft URL; `pr.create` zero calls.
- Tests never pass: no approval asked, draft compensated, `tests_failed`.
- Eval suite passes via harness fakes (3/3 cases).

## Publish blockers

1. Portal D2/D3 not built (no publish/review/storefront path).
2. Real published versions/digests for `repo.read`, `ci.test`,
   `pr.draft`, `pr.create`, `pr.cleanup` at manifest codegen.
3. Repo target is a flagship constant (`acme/widgets`); productizing
   means resolving the target repo from run input/grants at publish.
