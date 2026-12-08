# 05 — Agent package, runtime protocol, signing

Machine-readable schema: `packages/validator/schemas/agent-manifest.schema.json` (generated from the Zod definition; both checked in and cross-verified by test).

## 1. Archive format

- **Type:** ZIP (`.zip`), strict limits: ≤50 MiB compressed, ≤200 MiB uncompressed, ≤2,000 entries, compression ratio ≤100:1 — zip bombs rejected (R-020).
- **Path rules:** no absolute paths, no `..` traversal, no symlinks/hardlinks, no entries outside the package root, no Windows reserved names, UTF-8 names only; case-insensitive collision check.
- **Layout:**

```text
my.agent-store-thing/
  agent.json          manifest (canonical JSON, UTF-8, no BOM)
  agent.json.sig      envelope signature (see §4)
  entrypoint/         code or declarative definition (runtime kind decides)
  evals/              evaluation suite definitions (json), referenced by manifest
  docs/               README, changelog sources (markdown, sanitized on render)
  assets/             icons/images (original artwork only; license attestation field required)
```

- **Content hash:** SHA-256 over the raw archive bytes, stored at import; import idempotency key = `(contentHash)` and `(agentId, semver)` (R-023).

## 2. Manifest (`agent.json`)

All fields validated strictly; unknown fields rejected (forward-compat via `manifestVersion` bump, not silent acceptance).

| Group | Fields |
|---|---|
| `manifestVersion` | `1` |
| **Identity** | `id` (reverse-DNS, `^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`), `name`, `tagline` (≤120), `description` (markdown, ≤20k), `version` (semver), `publisher` (id + display name), `categories[]` (controlled taxonomy), `languages[]` (BCP-47), `contentRating` (`everyone\|teen\|mature`), `urls` { support, privacy, terms, status, source } (https only, no credentials), `changelog`, `regionAvailability` (ISO 3166-1 alpha-2[]; `["worldwide"]` = all regions; R-034), `media` { `screenshots[]` ≤6 asset-relative paths, `video?` } (original artwork only; R-048/R-052) |
| **Runtime** | `kind` (`declarative\|code`; `remote` reserved, ADR-0006), `entrypoint` (path/command), `resourceLimits` { cpuMillis, memoryMiB, pids, wallSeconds, maxSteps }, `platforms[]` (`linux-x64` etc.) |
| **Model needs** | `capabilityTier` (`fast-small\|balanced\|deep-reasoning`) — never a brand (R-036) |
| **Tools** | `tools[]` { `id`, `requirement` (`required\|optional`), `scopes[]` } — ids must exist in the platform tool registry or be declared tool-server refs |
| **Permissions** | `permissions[]` { `scope` (taxonomy, R-075), `resourcePattern` (e.g. `calendar:read:*`), `risk` (`low\|medium\|high`), `justification` (plain language, human-readable), `alwaysRequiresApproval` (bool) } |
| **Data handling** | `dataHandling` { `retention` (`none\|30d\|indefinite`), `thirdPartySharing` (bool + names), `usedForTraining` (bool) } |
| **Pricing** | `pricing` { `model` (`free\|per_run\|subscription\|usage`), `amountMinor?` (integer ≥0), `currency?` (ISO-4217), `trialRunCount` (0–10), `maxCostPerRunMinor?` } |
| **Autonomy** | `autonomyLevel` (1–5), `defaultApprovalMode` (`ask_every_time\|ask_risky\|autonomous`) |
| **Contracts** | `inputSchema`, `outputSchema` (JSON Schema subset: type/object/properties/required/enum/items/length bounds; **no** `$ref`, no `format` beyond whitelist, no remote refs), `exampleTasks[]` (≤5), `evaluationSuites[]` (path refs) |
| **Provenance** | `contentHash` (computed at build), `licenseAttestation` (declarer asserts original assets), `signing` { `keyId`, `algorithm: ed25519` } |

**Semantic validation (beyond schema):**
- `autonomyLevel ≥ 4` with `defaultApprovalMode = autonomous` while any permission has `alwaysRequiresApproval` → **error** (contradictory package).
- `pricing.model = per_run|usage` requires `amountMinor` + `currency`.
- `kind = declarative` entrypoint must exist and be a JSON tool-graph file; `kind = code` entrypoint must be an executable path inside the archive.
- Required tools not present in the registry → error listing them (operator can register tools first).
- `mature` content rating is allowed but gates storefront display (R-187).

## 3. Runtime kinds

**(a) Declarative agents** — `instructions` (system/task text) + a tool graph (nodes = steps with tool/model/branch, typed edges). Executed by the platform's declarative interpreter **inside the sandbox** (a sandbox process spawned by the worker — never in the API/worker process itself, matching 02 §3); no package-supplied code ever runs. The graph is data: validated, size-bounded (≤100 nodes), acyclic unless explicit bounded loop constructs with iteration caps.

**(b) Code agents** — arbitrary code executed **only** in the WSL2 sandbox (ADR-0004), speaking the Agent Runtime Protocol (ARP) below. The process receives no provider keys, no DB credentials, no ambient tokens; its only capabilities are the protocol and the policy-mediated gateway.

**(c) Remote agents** — deferred (ADR-0006). Reserved enum value; manifests requesting it fail validation with `runtime_kind_deferred`.

### 3.1 Agent Runtime Protocol (ARP)

Transport: length-prefixed JSON frames over stdio (and/or a unix socket inside the sandbox). Every frame: `{ "v": 1, "id": "...", "type": "...", "payload": {...} }`. Unknown types are protocol errors; unknown *fields* ignored (forward compat). The platform is always the authority; the agent requests, the platform decides.

| Direction | Type | Purpose |
|---|---|---|
| P→A | `hello` | protocol version, run id, manifest hash, resource limits, granted scopes (exact, server-computed) |
| A→P | `step` | `{ kind: plan\|observation\|draft\|final, content }` — streams to console |
| A→P | `model_request` | `{ messages, tier, budget }` — platform calls the model gateway (agent never holds keys) |
| P→A | `model_response` | `{ content, usage, costMinor }` or `{ error: "not_configured" }` |
| A→P | `tool_call` | `{ callId, toolId, params }` |
| P→A | `tool_result` | `{ callId, ok, result \| error }` — after policy check, approval, execution, audit, metering (R-097) |
| P→A | `approval_decision` | response to a pending `approval_needed` |
| A→P | `approval_needed` | `{ callId, request }` → run enters `waiting_approval` |
| A→P | `checkpoint` | `{ seq, state }` — platform persists, validates size/schema |
| P→A | `cancel` | graceful stop; A must exit ≤2s, else SIGKILL at bound |
| A→P | `final` | `{ output, usage }` → run `completed` |
| A→P | `fail` | `{ code, message }` safe codes → run `failed` |

Guarantees the platform enforces regardless of agent behavior: step/time/token/spend bounds (R-095), tool mediation (R-097), idempotent tool effects via `callId` (R-103), redaction before display (R-109), cancellation bound (R-093).

## 4. Signing and trust

- **Algorithm:** Ed25519 over the canonical JSON serialization (RFC 8785-style: sorted keys, no whitespace) of `agent.json` **excluding** the `signing` field; `contentHash` covers the archive.
- **Signature envelope** (`agent.json.sig`): `{ "keyId": "...", "alg": "ed25519", "sig": "<base64>" }`.
- **Trust store:** operator root key(s) in environment/config; publisher keys registered via `agentstore-admin keys trust <pub> <key>` (audited). Import verifies: signature valid → key trusted → content hash matches → scan passed (R-022).
- **First-party packages** are signed with the operator key; the pipeline is identical to future publisher packages (R-023).
- **Key rotation:** `keys revoke` marks a key revoked-at; versions signed with revoked keys remain listed but show operator notice; new imports fail.
- **Tamper response:** any byte change → hash mismatch → import rejected with `signature_invalid` / `hash_mismatch`; recorded in audit.

## 5. Run lifecycle state machine

States: `queued → starting → running ⇄ waiting_approval → completed | failed | stopped | expired`.

| From | To | Trigger / guard |
|---|---|---|
| `queued` | `starting` | worker claim (atomic, at-least-once with claim lease) |
| `queued` | `stopped` | user stop / kill switch before start |
| `queued` | `expired` | queue TTL exceeded (default 15 min) |
| `starting` | `running` | sandbox up + `hello` handshake |
| `starting` | `failed` | sandbox/limit failure |
| `running` | `waiting_approval` | `approval_needed` with pending policy decision |
| `waiting_approval` | `running` | approval approved/edited (decision audited) |
| `waiting_approval` | `failed` | denied (default) / expired (default deny, R-083) |
| `running` | `completed` | `final` output, bounds respected |
| `running` | `failed` | bound exceeded, unrecoverable error, provider failure after retries |
| `running` | `stopped` | Stop button / kill switch / revocation (≤bound, R-093) |
| any non-terminal | `stopped`/`failed` | worker crash without viable checkpoint → clean fail + hold release (R-092) |
| terminal | — | immutable; all transitions idempotent (re-delivery is a no-op) and audited |

`expired` applies to queued runs (queue TTL). Approval expiry follows the workspace policy (default deny → `failed`, R-083). Property tests enumerate the full transition table; anything not listed is rejected (R-091).

## 6. Teams (package-adjacent)

Team definitions import as `team.json` (same CLI pipeline): `{ id, name, members[]: { agentId, versionConstraint, role }, edges[]: { from, to, handoff: { inputSchema, outputSchema } }, budgetMinor, limits { maxNodes, maxDepth, wallSeconds } }`. Validation: DAG (cycle rejection — R-163), bounded fan-out/depth (R-166), handoff schema compatibility (R-168), member agents must exist and be published.
