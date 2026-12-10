# @agentstore/cli — `agentstore`

Authoring CLI for AgentStore agents (ADR-0012 arbitration): SDK
authoring commands live under `agentstore agent …`. Bare portal verbs
(`validate|pack|submit|status|preview-link|test`) are the remote
`/dev/v1` surface (portal D7, `src/portal.ts`). Top-level `test` is a
remote playground dry-run — never the local emulator (`agent test`).

Portal verbs use `--api-url` (default `$AGENTSTORE_API_URL` or
`http://127.0.0.1:8080`) and `--token` (default `$AGENTSTORE_TOKEN`),
sent as `Authorization: Bearer …` and never printed. OIDC token
exchange is a separate backend slice; this CLI never mints tokens.

| Command | What it does |
|---|---|
| `agentstore validate <manifestPath>` | **Local only** (labelled): read + JSON-parse check. Server validation is authoritative. |
| `agentstore pack <dir\|zip> [--out FILE]` | ZIP the directory (skips `node_modules/.git/dist/...`; `agentstore.manifest.json` is packed as `agent.json` when no `agent.json` exists) or verify/copy an existing `.zip`. Stdlib ZIP writer, no new dependency. |
| `agentstore submit <zip> --org ID (--sign-key PEM \| --key-id ID --signature B64)` | Chunked upload (create session → PUT 4 MiB parts → complete with envelope). `--sign-key` signs `agent.json` locally with Ed25519 over canonical JSON; the derived keyId matches the server's registration derivation. |
| `agentstore status [slug] --org ID [--json]` | List the org's releases, filtered by slug when given. |
| `agentstore preview-link <slug> --org ID [--version V] [--ttl-minutes N]` | Create a preview token; prints the `/dev/v1/preview/<token>` link. |
| `agentstore test <slug> --org ID [--task TEXT] [--version V]` | Remote playground **dry-run** (`mode: "dry-run"`). |

## Commands

| Command | What it does |
|---|---|
| `agentstore agent dev [entry] [--port N] [--input JSON]` | Local emulator (Runtime v2 `ExecutionCoordinator`, JSONL history under `.agentstore/runs/`) + Dev Console at `http://127.0.0.1:5599`. Watches the entry; changes restart the agent subprocess as a fresh run. |
| `agentstore agent test [entry] [--input JSON] [--signal NAME] [--data JSON]` | Emulator smoke: hello run + crash-resilience sample (fence mid-run → resume by history replay → same output, no duplicated tool effect). Uses `@agentstore/test` `createHarness().hello()` when that package is present at runtime with a recognized shape; otherwise the emulator smoke runs and says so. |
| `agentstore agent eval <suite.json\|yaml> [--entry FILE]` | Deterministic suite `{name, cases:[{name, input, expectOutputContains?, expectOutputEquals?, expectToolCalls?, expectStatus?, modelResponses?, signals?}]}`. JSON always works; YAML needs a resolvable parser (JSON is a YAML subset — prefer `.json` in M6). Prints `{passed, failed, cases[]}` JSON; non-zero exit on failure. |
| `agentstore agent replay-test [--corpus DIR]` | Replays arp-spec goldens (GT-1…GT-13, GT-15, GT-16) via the ScriptedHost `runGolden` runner. Non-zero exit on any failure. |
| `agentstore agent inspect <runId\|bundle> [--json]` | Step-tree + cost summary of a recorded run or bundle file. Secret-looking keys redacted. |
| `agentstore agent replay <bundle> [--port N]` | Dev Console in read-only replay mode (scrubber over bundle events; mutations answer 409). |
| `agentstore agent signal <runId> <name> --data JSON [--port N]` | Deliver a signal to a parked run in a running emulator. Honest `emulator_unreachable` error when none is listening. |
| `agentstore agent codegen manifest <entry>` | Emit `agentstore.manifest.json` from the entry's exported definition (name/version/tools + JSON schemas via sdk-ts `zodToJsonSchema`). |
| `agentstore agent codegen --from <openapi.json>` | Minimal OpenAPI JSON → manifest (JSON only in M6). |
| `agentstore agent codegen --eject <ir.json>` | Studio IR → TS skeleton via the studio-interpreter when it lands; typed `studio_interpreter_unavailable` until then. |
| `agentstore agent init [dir] [--lang ts\|py] [--force]` | Scaffold an agent project (entry + manifest + test stub + README). Never installs deps; refuses overwrites without `--force`. |
| `agentstore agent doctor` | Node ≥22 (required), python3.11, go, `DATABASE_URL` reachability (bounded probe), arp-spec goldens, model provider mode. Exit 0 only when required checks pass. |
| `agentstore agent run <entry> --input JSON` | One-shot subprocess run; prints output JSON. |

## Emulator (`src/emulator.ts`)

- **Host**: `ExecutionCoordinator` (tenant `local`/`local-emulator`,
  source `developer_test`) over a `JsonlHistoryStore` — every history
  event appends one JSON line to `.agentstore/runs/<runId>.jsonl`;
  recorded runs reload on boot. Wire messages are captured (redacted)
  for the console UI preview and never enter history.
- **Agent execution**: subprocess via tsx (`agent-bootstrap.ts`
  extracts the exported definition and `serve()`s it over stdio;
  entries that call `serve(def, "stdio")` themselves are also
  supported — don't do both). tsx resolution walks up from the entry
  dir/cwd, then the repo's `apps/api` install; fallback is
  `node --experimental-strip-types`. In-process `serve()` over
  PassThrough streams is used by tests/eval when the entry imports
  cleanly in the CLI process. **Neither path is a sandbox** — this is
  local development only.
- **Control API** (loopback only, **no auth** — never expose beyond
  127.0.0.1): `GET /api/health`, `GET /api/runs`, `GET /api/runs/:id`,
  `GET /api/runs/:id/events`, `GET /api/runs/:id/messages`,
  `POST /api/runs` (start a run from the dev entry),
  `POST /api/runs/:id/signal`, `POST /api/runs/:id/approve`,
  `POST /api/runs/:id/cancel`.
- **Model gateway**: per-run scripted `modelResponses` → that queue;
  else `MODEL_API_KEY` → apps/api OpenAI-compatible provider via
  dynamic import (honest `unavailable` when it cannot load); else the
  runtime-host deterministic echo, banner-labelled
  `dev fake model — not production`.
- **Tools/kernel**: local echo tool recorder + allow-all local kernel
  policy, both labelled emulator-only. No real tools, credentials, or
  network effects.
- **Memory/artifacts**: shared in-memory stores (not persisted across
  emulator restarts — recorded history is; say so, don't hide it).
- **Hot reload limits**: a file change cancels the current run, kills
  its subprocess, and starts a fresh run. Memory/artifact stores
  persist in-process; prior run histories remain as separate files.
  There is no in-place resume of a parked run across a code change.

## Dev Console (`src/console/`)

Single-page vanilla JS (no build step, no external assets): run list,
step tree, event scrubber (range input over event index → redacted
event JSON panel), Agent UI preview (Markdown/CodeBlock/Callout/
ProgressBar rendered as inert text; other components as JSON
`<details>`), HITL approve/deny for pending approvals derived from
events, signal injector form, cancel, and cost totals summed from
recorded cost fields. Dark/light via `prefers-color-scheme`. All
agent text is inserted with `textContent`.

## Running from a bare checkout

Workspace packages export TypeScript sources, so commands that load
agent/runtime modules need a TS loader until the coordinator runs
`pnpm install` and/or built outputs land:

```sh
# from repo root, pre-install (uses apps/api's installed tooling):
apps/api/node_modules/.bin/tsx packages/cli/src/cli.ts agent doctor
apps/api/node_modules/.bin/tsx packages/cli/src/cli.ts agent run path/to/agent.ts --input '{}'
```

The built `dist/cli.js` runs `help`/`doctor`/`init`/portal errors
under plain Node (no workspace imports on those paths); emulator/run
paths load workspace modules dynamically and fail with loader
guidance when neither the bare specifier nor repo sources are
loadable. After `pnpm install`, `pnpm --filter @agentstore/cli build`
produces `dist/` and the `agentstore` bin works via tsx-backed
subprocesses as above.

## Scripts

- `build`: `tsc -p tsconfig.build.json && node scripts/copy-console.mjs`
- `typecheck`: `tsc --noEmit -p tsconfig.json`
- `test`: `vitest run`
