# @agentstore/test (packages/test-ts)

SDK M6 test harness: drives a real TS SDK agent (`serve()`) against the
arp-spec **ScriptedHost** simulator over an in-memory framed pair — the
`m3-durable.test.ts` bridge pattern, encapsulated. Design authority:
`docs/sdk/07-test-strategy.md` §8 (harness) + §14 (freeze:
`createHarness(agent, {model, tools, approvals, secrets, clock})`).

## API

```ts
import { createHarness, scriptedModel, failingModel, verifyCrashResilience } from "@agentstore/test";

const harness = createHarness(agentDef, {
  model: scriptedModel([{ respond: { object: { summary: "ok" } } }]),
  tools: { "text.summarize": { failTimes: 2, result: { summary: "done" } } },
  approvals: { auto: "approve" },          // or { onApproval: (key, req) => "denied" }
  secrets: { api_key: "canary-value" },    // host grants; values never leave the host
  clock: "2026-12-09T12:00:00.000Z",       // or a simulator ManualClock / epoch ms
});
const res = await harness.run(input);       // { output, error?, historyKinds, toolCalls, modelCalls, budgetSpentMinor, harnessErrors, crashed, attempts }
await harness.clock.advance(60_000);        // fires ScriptedHost timers, sends notifications
```

- `createHarness(agentDef, opts)` — one harness drives exactly one run
  (fresh host state per run); crash-resume reuses the same host internally.
- `harness.run(input, { autoAdvanceTimers = true, timeoutMs })` — resolves
  with the terminal output or a typed `error` (never rejects for agent
  failures; harness-internal problems land in `harnessErrors`).
- `harness.runWithCrashAt(k, input)` — crashes (teardown + `fenceAttempt`)
  after host history reaches `k` events and in-flight agent work settles
  (poll + quiesce, the `m3-verification.test.ts` pattern), then resumes on
  the same host with a fresh `serve()` (attempt+1).
- `verifyCrashResilience(agentDef, input, { strategy: "every_event" | { sample: number[] }, assertSameOutput, assertSameHistoryShape, assertSameSideEffects, harness })`
  — clean run measures N; per-k crash/resume compared against control;
  returns a machine-readable report or throws
  `CrashResilienceAssertionError` (name `AssertionError`) listing every
  failing k with its `.report` attached.
- `harness.clock` — `{ nowMs(), nowIso(), advance(ms), advanceTo(iso|ms), runUntilIdle() }`;
  advance fires due ScriptedHost timers and forwards notifications.
- `harness.recordModel(true, path?)` / `harness.cassette()` /
  `harness.replayCassette(path | cassette)` — model-call cassette:
  `{"format":"agentstore-model-cassette","version":1,"calls":[{"index","request":{model,messages},"response":{content}|{error}}]}`.
  Recorded JSON is scrubbed: granted secret values and
  `opts.sensitiveValues` are replaced with `[REDACTED-SECRET]`.
- Model entries: `{ match?: RegExp | string | turnIndex | {prompt?, turn?, tool?}, respond }`
  where respond is a string, `{text}`, `{object}` (JSON-stringified),
  `{content}`, `{error: {status|code, message?, retryable?}}` (429 →
  `rate_limited`, 5xx → `unavailable`, both retryable by default), or
  `{chunks}` (streaming wires only; non-streaming generate/object surfaces
  collapse chunks to joined text because the TS SDK rejects streaming
  results there). No matching entry = loud harness error entry.
- Tool doubles: handler `(args, {toolId, callIndex})`, `{result}`,
  `{failTimes, error?, result?/handler?}` via ScriptedHost `ToolScript`
  fault schedules. Every `tool.call` wire (idempotency key included) is
  recorded in `result.toolCalls`; `harness.assertSameKeyAcrossRetries(id)`
  asserts one identical key across retries (use `idempotent_with_key`
  tools + caller key — default derived keys rotate per attempt by design).
- Approvals: `auto: "approve" | "deny" | Record<keySubstring, decision> |
  [{pattern, decision}]`, or `onApproval(key, req)`; default deny (recorded
  in `harnessErrors`). `req` carries key/title/preview/risk/scopes/actions.
- Secrets: `opts.secrets` become ScriptedHost grants; `secret.get` mints
  handles, the host taint-scans granted values out of agent→host payloads.

## Documented simulator seams (harness-only)

1. **history.append key uniquification.** The TS SDK derives
   `history.append` dedupe keys from fingerprint+phase with no ordinal for
   tool/model commands, so an error record and a later success record at
   the same fingerprint collide in host dedupe (`idempotency_conflict`) —
   step-retry-to-success is impossible against a conforming host at this
   commit (verified empirically; **SDK bug, not fixed here** — sdk-ts is
   outside this package's ownership). The harness bridge uniquifies
   `history.append` keys with a per-append counter so fault-injection
   retry tests exercise their intended semantics. This masks the bug in
   harness runs only and is flagged for the coordinator.
2. **Next-model entry injection.** `HarnessHost.setNextModel` resets the
   simulator's private script index so prompt-matched entries can be
   selected per wire (ScriptedHost scripts are sequential-only).
3. **Timer settle gate.** Auto-advance waits 10 ms after a `timer.start`
   response before firing, so the agent registers its waiter first
   (firing earlier drops the notification on the floor — observed on
   resumed sleeps, where replay registration races the drive loop).

## Local run (pre-install)

Workspace deps are declared (`@agentstore/agent`, `@agentstore/arp-spec`)
but coordinator install is pending; simulator/SDK sources are imported
relatively (arp-spec does not export `./simulator`; same precedent as
sdk-ts tests). Until pnpm links this package, run with the apps/api
binaries — `vitest.config.ts`/`tsconfig.json` carry conditional
pre-install aliases to apps/api vitest + sdk-ts zod that disappear once
`packages/test-ts/node_modules` exists:

```powershell
..\..\apps\api\node_modules\.bin\vitest.CMD run
..\..\apps\api\node_modules\.bin\tsc.CMD --noEmit -p tsconfig.json
```

After workspace install: `pnpm --filter @agentstore/test test` /
`pnpm --filter @agentstore/test typecheck`.
