# Deep Research Analyst (TypeScript flagship)

**Local build only — NOT published.** Built, tested, and evaluated
against fake transports in this repo. Publishing to the storefront is
blocked on Portal D2/D3 (not built); see the portfolio README in
`agents/flagship/README.md` for the exact remaining publish steps.

## Rung

**Rung 2** (tool-using loop, cookbook §9) extended with `mapReduce`
fan-out. No durable waits beyond the run itself, so it does not claim
Rung 3's long-running shape.

## Patterns used (Layer-1 public APIs only, SDK M6 as built)

- `runMapReduce` over subquestions — concurrency 2, parent budget
  escrow 600 USD minor units split per branch by `ctx.parallel`.
- Per item: `runReactLoop` over declared ToolRefs `web.search` /
  `web.fetch` (`defineToolRef`, idempotent), fixed safe approval
  policy (`defaultApprovalPolicy` — read-only auto, not relaxable),
  compaction hook (`compactEveryTurns: 2`, threshold 6 messages;
  pure truncation to a marker + last 2 messages, recorded as a step
  by the loop).
- Synthesis: `ctx.model.object` restricted to citation labels the
  agent recorded from executed tool calls. Each emitted citation is
  bound to the per-item step path (`research.item.<i>`); labels the
  model invents are dropped, never emitted.
- `ctx.ui.citationList` + `ctx.ui.render`; report persisted via
  `ctx.artifacts.put` (`research-report.json`).

## Files

- `src/agent.ts` — the agent (`com.example.flagship-research-analyst` 1.0.0)
- `test/research-analyst.test.ts` — m6-style fake-transport tests
- `manifest.example.json` — Manifest v2 example (validated in tests
  against the arp-spec `ManifestV2Schema` zod schema)
- `eval.yaml` — 3 cases, run via harness fakes in tests

## Run (pre-install, exact commands used)

```powershell
cd agents\flagship\research-analyst-ts
& ..\..\..\apps\api\node_modules\.bin\tsc.cmd --noEmit -p tsconfig.json   # exit 0
& ..\..\..\apps\api\node_modules\.bin\vitest.cmd run                      # 4 passed
```

Pre-install note: `node_modules` here holds junctions to the
workspace packages (same layout `pnpm install` would create);
`tsconfig.json` paths make typechecking work either way.

## Verified (this build)

- Fan-out bindings: every citation `stepPath` is a recorded
  `step.begin` path under `research.item.*`; `budget.split` wires sum
  to the 600 cap; compaction step present; item failure → `partial`.
- Eval suite passes via harness fakes (3/3 cases).

## Publish blockers

1. Portal D2/D3 not built — no publish/review/storefront seeding path.
2. Tool catalog entries `web.search`/`web.fetch` need real published
   tool versions/digests at manifest codegen time.
3. Manifest `content_digest` + canonical hash + signing happen at
   publish (Portal), not in this example.
