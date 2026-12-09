# @agentstore/lint-ts

ESLint flat-config plugin implementing the TypeScript half of the AgentStore
lint catalog (`docs/sdk/06-security-model.md` §8.1, prompt §14.5) plus the
determinism rules from `docs/sdk/04-semantics.md` §3.3/§4.4.

Linters are **static and advisory**: they shift failures left, but the
sandbox and the host kernel remain the enforcers — a clean lint never grants
capability, and a hostile/obfuscated agent can evade name-based checks
(06 §8, T-18). The same rule set re-runs server-side at the publish gate.

## Usage

Install the plugin (and ESLint) in the consumer project, then register the
recommended preset in the flat config. This package is source-first (its
exports point at TypeScript sources like the other `@agentstore/*`
packages), so the config must be a TypeScript config that ESLint loads
through jiti — a plain `.mjs` config cannot resolve the `.ts` entry under
Node's native ESM loader (verified against ESLint 9.39.5):

```ts
// eslint.config.ts
import agentstore from "@agentstore/lint-ts";

export default [
  agentstore.configs.recommended,
  // Optional: scope ambient-API bans to orchestration files only, e.g.
  // to exempt tool-server wrappers where 06 L-ND1 allows them:
  // {
  //   files: ["src/**/*.agent.ts"],
  //   rules: { "agentstore/no-unrecorded-time": "error" },
  // },
];
```

`configs.recommended` registers the plugin under the `agentstore` namespace
and sets severities: **error** for the ambient-authority rules (1–5 below),
**warn** for the best-effort determinism heuristics (6–8). Any rule can be
retuned per file glob, e.g. `"agentstore/no-direct-fs": "off"` inside a
tool-server wrapper package.

Run it through ESLint itself (`agentstore test` and the publish gate invoke
the same config); there is no separate CLI in M3.

## Rule catalog

| Rule ID | 06 §8.1 / source | Default | What it flags |
|---|---|---|---|
| `agentstore/no-unrecorded-time` | L-ND1 (time), 04 §3.3 | error | `Date.now()`, `performance.now()`, no-arg `new Date()` / `Date()`. Use `ctx.now()`. `new Date(value)` with an explicit argument is allowed. |
| `agentstore/no-unrecorded-random` | L-ND1 (random), 04 §3.3 | error | `Math.random()`, `crypto.randomUUID()` / `crypto.getRandomValues()`, bare `randomUUID()` / `getRandomValues()`. Use `ctx.random()` / `ctx.uuid()`. |
| `agentstore/no-direct-network` | L-NET, 06 §3.1 | error | Bare `fetch()`, `http(s).request/get()`, `net`/`tls` connect helpers, `new WebSocket/XMLHttpRequest/XMLSocket`. Use `ctx.tools` / `ctx.model`. |
| `agentstore/no-direct-fs` | L-FS, 06 §3.1 | error | `node:fs`/`fs` (+ promises) via import, `require("fs")`, or literal `import("node:fs")`. Use host memory/artifacts. |
| `agentstore/no-eval` | L-EVAL + L-DYN, 06 §8.1 | error | Bare `eval()`, `Function` constructor (call/`new`), dynamic `import(nonLiteral)`. Literal `import("./pinned.js")` is allowed. |
| `agentstore/no-nonidempotent-in-retry` | L-IDEM, 05 §3.2 | warn | A `non_idempotent` tool (declared via `defineToolRef` in the same file) called via `tools.call` inside a `ctx.step` whose literal retry options may repeat. |
| `agentstore/no-interpolated-step-name` | 04 §4.4 rule 6 | warn | `ctx.step` / `tools.call` first argument built from a template literal with interpolations or a non-static `+` concatenation. Names must be static. |
| `agentstore/no-mutating-globals` | 04 §3.2 purity | warn | Writes to top-level `let`/`var` (exported or not) from inside a nested function. Keep state in locals, step results, or host memory. |

## M3 scope and known limits (best-effort AST)

- Rules 1–5 are **name-based** over the ESTree tree (M3 simple form): the
  recommended config applies them to every linted file. Scope the consumer
  config with `files` globs (e.g. files importing `@agentstore/agent` or
  `*.agent.ts`) to target orchestration code precisely and exempt
  tool-server wrappers, where 06 L-ND1/L-PROC allow ambient APIs inside
  `ctx.effect`/tool wrappers. Aliases (`const f = fetch`) are not traced.
- Rule 6 tracks `defineToolRef` declarations **in the same file** by simple
  name. It does not follow imports, codegen output in other modules,
  options held in variables, or calls factored into helper functions
  outside the step callback. A literal `retry: { maxAttempts: 1 }` is
  treated as safe (no repeat possible); any other retry shape warns.
- Rule 7 does not follow identifiers: `ctx.step(name, ...)` where `name`
  is a variable is allowed even if the variable holds an interpolated
  string.
- Rule 8 uses ESLint scope analysis (a shadowing local is not flagged) but
  does not trace property writes on top-level objects
  (`state.x = 1` on a top-level `const`) or writes via aliasing.
- Catalog entries with no M3 TypeScript rule yet: L-PROC
  (`child_process`), L-SER (unsafe deserialization), L-TAINT (label flows),
  L-ENV (`process.env` to sinks), and the 05 §3.2 `TOOL-KEY-REQUIRED` /
  `TOOL-UNDECLARED` checks. They land as new rules (warnings first, per
  06 §8.2) in later milestones; existing rule IDs and severities are not
  silently redefined.

## Exports

- `RULES` — the single registry: bare name → ESLint rule module. Every rule
  carries `meta { type, docs.description, schema: [], messages }`.
- `plugin` (also the default export) — `{ rules: RULES, configs }`.
- `configs.recommended` — flat-config preset registering the plugin as
  `agentstore` with the severities above.

## Development

```powershell
pnpm --filter @agentstore/lint-ts typecheck
pnpm --filter @agentstore/lint-ts test
```
