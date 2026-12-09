# 08 — Compatibility & versioning policy (SDK / ARP / IR / Manifest v2)

**Status:** Milestone 0 specification (prompt §22, with §3 spec-first /
API-snapshot rules and §19.3 release gates). No code exists for the axes
below yet; command names here are design-level obligations, not claims that
the tooling runs today. `packages/arp-spec`, `packages/sdk-ts`, etc. are
created at M1/M2 per `docs/sdk/README.md`.

**Precedence & harmonization.** This document is subordinate to:

1. Owner instruction > this file > defaults (`FABLE-STANDARD.md`).
2. **Portal surfaces: portal wins.** There is **no**
   `docs/portal/08-compat-policy.md` in the repo (portal `08` is finance);
   the operative portal compat rules harmonized here are
   `docs/portal/04-dev-api.md` §1 (versioning/deprecation), portal
   requirements P-165/P-172/P-176 (`docs/portal/01-requirements.md`), and the
   release pipeline (`docs/portal/05-release-pipeline.md`). Where an SDK
   window below is shorter than a portal `/dev/v1` window, the portal window
   governs that surface; SDK windows never shorten it.
3. **ADR-0008 immutability is never weakened.** The 18-state release machine
   on `agent_versions` (portal 05 §3–§4), frozen content from `submitted`
   onward, and "published/live versions are immutable — a fix is a new
   version through the full pipeline" hold regardless of any SDK, ARP, IR,
   or manifest-version change below. Compatibility machinery manages *which
   host/interpreter versions may run a pinned artifact*; it never rewrites
   a published artifact, its hashes, or its review record.

Related normative sources: `docs/sdk/README.md` (canonical name table,
binding), `docs/05-agent-package-spec.md` (current `agent.json` manifest v1
that Manifest v2 extends; ARP v1 framing), `packages/contracts/*` (existing
single-definition practice: Zod schemas are the source of truth, generated
artifacts are checked in and cross-verified — `docs/05` header;
`packages/contracts/package.json` is `0.1.0`, `private: true`, so it makes
**no** stability promise yet — see §3.4 pre-1.0 rule).

---

## 1. Version axes

Every independently-bumpable contract gets exactly one axis. No axis borrows
another axis's number (e.g. an SDK `2.0.0` says nothing by itself about
ARP `arp/2`).

| # | Axis | Form | Home / source of truth | Bump trigger (breaking = major unless stated) |
|---|---|---|---|---|
| A1 | **ARP** | `arp/<major>` (integer major; current `arp/1`) | JSON Schema 2020-12 + message catalog in `packages/arp-spec`; golden transcripts (A7) | Any wire-breaking change: removed/renamed message or field, changed field meaning/type, changed handshake semantics, changed error-code meaning, stricter validation of previously-valid frames |
| A2 | **TS SDK** `@agentstore/agent` | semver `MAJOR.MINOR.PATCH` | `packages/sdk-ts`; public surface = `etc/*.api.md` snapshot (§5) | Any breaking change to a *public* (non-`internal`) export, signature, default, or typed error (snapshot taxonomy §5.3) |
| A3 | **Python SDK** `agentstore-agent` / `agentstore_agent` | semver, **independent** of A2 | `packages/sdk-py`; public surface = `*.api.pyi` snapshot (§5) | Same taxonomy as A2, judged in Python terms (renamed/removed public name, signature change, changed default, changed exception type) |
| A4 | **Agent IR** (Studio intermediate representation) | `ir/<major>` integer major in IR documents | Studio interpreter / IR schema in `packages/arp-spec` (or its IR subpackage — M1 decides home; the *axis* is fixed here) | Any change a reader of the previous major cannot interpret losslessly (§7) |
| A5 | **Agent UI component schema** | integer major embedded in UI payloads (`ui_schema_version`) | `@agentstore/agent-ui` payload schema; independent of the `@agentstore/agent-ui` *package* semver | Removed/renamed component or prop, changed prop meaning/default, changed event payload shape |
| A6 | **Manifest** | `manifestVersion` integer (v1 today → **v2** = `agentstore.manifest.json`, §4) | Schema in `packages/contracts` (portal rule) + `packages/arp-spec` projection that codegen emits (§4.2); validator cross-verifies both | Removed/renamed/retyped field, tightened validation of previously-valid manifests, changed field semantics. Additive optional fields do **not** bump. Unknown fields stay rejected (docs/05 §2 rule carries forward) |
| A7 | **Protocol golden transcripts** | tied to ARP major, corpus-versioned (`transcripts/arp/<major>/…` + corpus semver in the arp-spec manifest) | `packages/arp-spec` fixtures (§3 of `03-protocol.md`) | Corpus change that changes expected wire behavior for an ARP major = new corpus major **and** an ARP major decision (recorded in the transcript changelog); additive coverage-only changes = corpus minor |

### 1.1 Cadence and lockstep rules

- **A2/A3 are independent.** TS and Python SDKs MUST NOT be forced to the
  same semver, release date, minor count, or feature set. Each manifest and
  each host-integration declares the exact ranges it supports (§2 matrix);
  parity is a *conformance* obligation (identical golden transcripts pass
  in both languages), not a version-number obligation.
- **Exactly one lockstep:** an ARP major (A1) is not GA until, for every
  *supported* SDK language, an SDK version supporting that ARP major is
  published and passes the A7 corpus for it. The host MUST NOT advertise
  `arp/<n+1>` before that bar is met. (Go proof client, `packages/sdk-go`,
  is exempt from GA-blocking lockstep — it is a proof client per the
  canonical name table, not a supported publisher SDK — but MUST NOT be
  advertised as supported until it passes the same corpus.)
- **A6/A1/A4/A5 majors gate publish-time acceptance, not just runtime**
  (§4.3, §2): the publish gate rejects artifacts declaring unsupported
  majors at submit time, so an unsupported combination fails loudly in
  `validating` rather than at first run.
- **Pre-1.0 exception (A2/A3 only):** while an SDK is `0.x`, minors MAY
  break (semver 0.x semantics, matching the `0.1.0` precedent in
  `packages/contracts`). The first `1.0.0` of each SDK is the API freeze
  (M7, prompt §25.2); from `1.0.0` onward §3 applies in full. A `0.x`
  breaking minor MUST still ship a codemod or an explicit migration note
  (§6) — pre-1.0 licenses breakage, not silence.

### 1.2 Compatibility matrix (normative)

A combination is **accepted** only if every row passes. Failures are
publish-time rejections (§8 gates), never runtime surprises — except
handshake rejection (§2.2) for artifacts that predate a host upgrade.

| Combination | Rule |
|---|---|
| Host × ARP (A1) | Host MUST accept every ARP major inside its support window (§3.1) and MUST reject older majors at `hello` handshake with a typed `unsupported_protocol_version` error carrying `docs_url`. Host MUST NOT silently reinterpret an old-major frame stream as the current major. |
| SDK × ARP | Each SDK release declares `supportedArpMajors` (machine-readable, in its manifest/codegen output). An agent built with SDK `x` under ARP major `n` MUST run on any host supporting `n` regardless of `x`'s minor/patch. SDK minor/patch MUST NOT require a host ARP-window change. |
| SDK × SDK (TS vs Py) | No cross-language version constraint. A multi-language team or pipeline pins each language's SDK independently. Cross-language *behavior* equivalence is enforced by the shared A7 corpus, not by version equality. |
| Manifest (A6) × validator/host | Publish gate accepts Manifest v2 (and v1 during the dual-read window, §4.4). Host/runner generation (`submitted`→`live` pipeline) MUST record the exact `manifestVersion` read; re-validating an immutable version later MUST use the reader for its recorded major, never silently re-parse under v2 rules. |
| IR (A4) × interpreter / ejector | Interpreter reads its current IR major + the previous major during the IR support window (§7). Ejected code is bound to the SDK/ARP majors it was generated against (§7), independent of later IR majors. |
| Agent UI schema (A5) × renderer/host | Host UI renderer MUST accept current + previous A5 major during its window (§3 applies by analogy: previous major dropped no earlier than 12 months after successor GA). Unknown *components* in an accepted major are a render-time typed error, not a silent drop. |
| Transcripts (A7) × ARP | A host/SDK passes an ARP major only against that major's transcript corpus version. Passing `arp/1` corpus never certifies `arp/2`. |
| Portal `/dev/v1` × CLI/SDK clients | **Portal wins:** within `/dev/v1`, additive-only (§3.3); breaking change requires `/dev/v2`. SDK/CLI clients pin a `/dev/v1` contract version and warn-or-fail on incompatible server versions (P-165) — this axis (portal API) is distinct from A1–A7 and MUST NOT be conflated with ARP versioning in manifests or changelogs. |

Unknown-field tolerance is axis-specific and MUST NOT be generalized:
ARP wire frames ignore unknown *fields* but reject unknown message *types*
(docs/05 §3.1, carried into `03-protocol.md`); manifests reject unknown
fields in every major (forward compat is via a manifest major bump, not
silent acceptance); `/dev/v1` clients ignore unknown response fields
(04-dev-api §1). Conflating these three is a conformance-test failure.

---

## 2. Handshake & rejection behavior

### 2.1 Declaration

Every run's `hello` (and every manifest, §4) carries the full pinned tuple:
`(agent_id, agent_version, content_digest, arp_major, sdk_version,
ir_major?, ui_schema_version?)` where `content_digest` is the existing
`archive_sha256` identity hash (ADR-0008 §7: bare `content_hash` is banned;
`manifest_canonical_hash` is the separate signing/snapshot hash and MUST
NOT be substituted for the identity digest).

### 2.2 Rejection

If the host no longer supports a declared major, the run is rejected
**before any agent code executes**, with a typed, docs-linked error naming
the unsupported axis+version and the oldest supported version. Rejection
is audited. A host MUST NOT downgrade-interpret, skip-version-negotiate, or
"best effort" run an unsupported major.

### 2.3 Pinned-run retention

- A run is pinned at creation to the tuple in §2.1 and MUST be executed,
  checkpoint-resumed, and replayed **only** against those exact versions:
  the host MUST NOT migrate an in-flight, waiting, sleeping, or
  checkpointed/patch-replaying run to a newer ARP/SDK/IR/UI major
  mid-lifecycle, even if the newer major is current. Replay determinism
  (`04-semantics.md` §7) is defined against the pinned tuple; changing any
  element invalidates the replay contract and is forbidden.
- **Host retention obligation (per major, tied to §3.1):** for every ARP
  major inside its support window the host MUST retain the runner/interpreter
  needed to start *new* runs on it. For a major that has left the window,
  the host MUST still retain the pinned execution environment (binary/
  interpreter + IR reader + UI renderer for the recorded majors) for as
  long as any run pinned to `(agent_id, agent_version, content_digest)`
  is in-flight or resumable from a durable checkpoint — retention outlives
  the new-run window for pinned runs; it never outlives it for new starts.
  Practical floor: no pinned environment may be deleted before
  announcement + 12 months (§3.1) **and** while a pinned run/checkpoint
  referencing it exists, whichever is later. Deletion of a pinned
  environment with live checkpoints is a data-loss incident, not a cleanup.
- New runs pinned to a superseded *agent version* (workspace installs stay
  pinned per portal P-058) still require the recorded sub-versions to be
  inside their windows; if a pinned agent version's ARP major has exited
  the window, new runs are rejected (§2.2) and the workspace is offered the
  supported successor via the normal approval flow — compat machinery
  MUST NOT silently upgrade the pin to make it runnable again.
- **Emergency revocation exception (prompt §7.9 / portal 05 §13):**
  `suspended` stops in-flight runs and `revoked` has **no** notice window —
  pinned runs, including resumed/replayed ones, are stopped by the kernel
  (≤30s kill target) regardless of retention. Safety revocation always
  overrides compat retention; retention is an availability obligation, not
  a right to keep running a revoked version. `removed` (publisher/legal)
  follows the portal notice window then stops pinned runs the same way.

---

## 3. Support windows & deprecation

All windows are minimums. Early end-of-support requires an ADR superseding
this section.

### 3.1 ARP (A1): current + previous, ≥12 months dual support

- The host MUST support the current ARP major and the immediately previous
  major for **at least 12 months after the deprecation announcement**.
  *Announcement date* = the date the successor major reaches GA (host
  advertises it *and* lockstep SDKs are published, §1.1). Dual support ends
  no earlier than announcement + 12 months.
- During dual support both majors accept **new runs** (§2.3 retention is a
  separate, longer obligation for already-pinned runs).
- Dropping major `n−1` (supporting only `n`, `n+1`) opens a new 12-month
  clock for `n` from the `n+1` announcement. At most the current and one
  previous major are ever *required*; supporting more is allowed but, once
  shipped, a major's advertised support window MUST NOT be shortened.
- Security fixes MUST be backported to the previous major for its whole
  window.

### 3.2 SDKs (A2/A3): minors non-breaking; deprecation dual-clock

- **Minor/patch releases MUST be non-breaking** for the public surface
  (additive-only per §5.3) from `1.0.0` onward (§1.1 pre-1.0 exception).
- **Deprecation clock (precise):** a symbol/feature marked deprecated in
  minor `m` (first shipped warning) MUST NOT be removed before **both**:
  (a) at least **2 subsequent minor releases** have shipped after `m`, **and**
  (b) at least **6 months** have elapsed since `m` shipped.
  Removal deadline = `max(m_date + 6 months, date(second minor after m))`,
  and removal itself lands in the next **major**. ("≥2 minors **or** 6 mo"
  is explicitly rejected as ambiguous: fast minor cadence must not compress
  the 6-month floor, and slow cadence must not compress the 2-minor floor —
  hence *both* clocks, i.e. the later date governs.)
- **Warnings are mandatory and dual-channel:** (i) runtime warning emitted
  on use of the deprecated surface (once per run/program by default,
  suppressible only via an explicit documented opt-out), and (ii) lint
  warning/error from `@agentstore/lint-ts` / `agentstore-lint-py`.
  Every deprecation warning MUST carry a stable `docs_url` (version-named,
  §9) naming the replacement and the earliest removal version. Warnings
  MUST NOT fire for code that merely *references* a type in a type-only
  position where removal is not yet scheduled — if in doubt, warn.
- JSON/wire deprecations on the portal surface follow the portal clock
  (§3.3); an SDK deprecation that mirrors a `/dev/v1` deprecation MUST NOT
  remove the SDK surface before the portal surface is removable.

### 3.3 Portal `/dev/v1` (harmonized, portal wins)

Unchanged from 04-dev-api §1: within `/dev/v1` changes are additive-only;
a deprecated field/endpoint stays functional for **≥6 months** after
deprecation notice (`Deprecation`/`Sunset` headers per RFC 9745, changelog,
advisory notice); removal requires `/dev/v2`. Clients MUST ignore unknown
fields. Where this is stricter than §3.2 for a given surface, this wins.

### 3.4 Contracts package precedent

`@agentstore/contracts` today is `0.1.0`/`private` with caret ranges in
consumers (`zod ^4.6.7`). That is a pre-1.0 internal package and sets **no**
support promise. The SDK axes above deliberately tighten this: caret
ranges inside the monorepo are fine, but published SDK/ARP support windows
are the floors in §3.1–§3.2, and single-definition + committed-generated +
CI-diff practice from contracts is the model for §5–§6.

---

## 4. Manifest v2 (`agentstore.manifest.json`)

### 4.1 Field list (§22 core + signing story)

Manifest v2 is **generated** (§4.2). The normative core fields are:

| Field | Source | Notes |
|---|---|---|
| `name` | author code/config | Display name. (Identity remains server-side `agent_id`; reverse-DNS `id` handling is OPEN-1, §10.) |
| `version` | author config | Agent semver; `> ` any existing version per portal rules (pipeline §8.1.3) |
| `sdk_version` | **derived** from installed SDK | Exact SDK version the code was built/tested against |
| `arp_version` | **derived** from SDK | `arp/<major>` the SDK targets |
| `execution_mode` | derived from handler registration | e.g. durable-agent / declarative / hosted-tool mode enums defined in `05-api-design.md` — not a free string |
| `input_schema` | **derived** from typed handler signature | JSON Schema 2020-12 projection emitted by codegen; must equal the runtime validator |
| `output_schema` | **derived** from typed handler return | Same rule |
| `required_scopes` | **derived** from declared permissions | Maps from v1 `permissions[].scope` (docs/05 §2); full v1 permission objects (risk, justification, alwaysRequiresApproval) are carried per OPEN-1 |
| `required_tools` | **derived** from tool declarations | Maps from v1 `tools[].id` + requirement; ids must exist in registry or be declared tool-server refs |
| `composable` | author declaration, validated | Whether other agents/teams may embed/call this agent (team edges, docs/05 §6) |
| `retention_policies` | derived from data-handling declarations | Maps from v1 `dataHandling.retention` (+ sharing/training fields per OPEN-1) |
| `triggers` | **derived** from registered triggers/schedules | Closed enum of trigger kinds from `05-api-design.md` |
| `ui_capabilities` | **derived** from Agent UI usage | Declares A5 `ui_schema_version` + component capabilities actually used |
| `content_digest` | **computed** at build | = `archive_sha256` over the package bytes (ADR-0008 §7 naming) |
| `manifest_canonical_hash` | **computed** | SHA-256 over canonical manifest snapshot; signing/snapshot hash (portal 05 §6) |
| `signing` | publisher-held key (portal story) | `{ keyId, algorithm: ed25519, signature }` over canonical JSON excluding `signing`; envelope per docs/05 §4. Keys are publisher-held / managed-KMS; the platform never custodies private keys (portal 05 §8.1.9, P-148). Key-revocation semantics unchanged: revoked key ⇒ prior versions stay listed with notice, new submissions fail. |

Portal catalog fields with no §22 core counterpart (publisher, categories,
pricing, URLs, languages, content rating, media, autonomy — docs/05 §2)
are **not dropped by silence**: they remain author-declared listing
metadata validated by `packages/contracts` at publish (OPEN-1 asks the
owner/coordinator to confirm whether each lands inside
`agentstore.manifest.json` v2 or beside it). What §22 core forbids is
treating those fields as code-derived locks; what it requires is that the
code-derived fields above can never be hand-asserted.

### 4.2 Generation & hand-edit rejection (§19.3.1)

- `packages/codegen` (`@agentstore/codegen`) generates
  `agentstore.manifest.json` — including `input_schema`/`output_schema`,
  `required_*`, `triggers`, `ui_capabilities`, `sdk_version`,
  `arp_version` — from publisher **code + typed declarations**. Hand-editing
  a generated field is a publish-gate rejection: `codegen --verify`
  recomputes the manifest from source and diffs; any mismatch (or a
  hand-edited file whose recomputation differs) is a blocking
  `validating`-stage finding. Per portal disposition rules this is
  publisher-fixable ⇒ `changes_requested` (pipeline T04), not a hard
  reject, unless the mismatch also fails signature/hash verification.
- The signature then binds the *verified* manifest: submission freezes
  `(archive_sha256, manifest_canonical_hash)` and from `submitted` onward
  neither the manifest nor the archive may change (pipeline §2.2, §6).
  Regeneration after submission = new attempt from an editable state or a
  new version — never an in-place edit.
- Generated fields MUST be byte-stable for identical inputs (canonical
  JSON, sorted keys — docs/05 §4 signing serialization) so
  `manifest_canonical_hash` is reproducible by publisher, CLI, and portal.

### 4.3 Version-bump semantics

- Additive **optional** field or enum value ⇒ Manifest remains v2 (no bump),
  readers of v2 MUST ignore unknown fields *only where the v2 schema says
  so* — the default remains strict-unknown-field rejection (docs/05 §2):
  forward compat is a *bump*, not silent acceptance.
  *(Reconciliation: this strictness applies to the manifest document, not
  to ARP wire frames — §1.2.)*
- Removed/renamed/retyped field, tightened validation, changed semantics
  ⇒ `manifestVersion` 3. v3 readers accept v2 only during its dual-read
  window (§4.4); the publish gate rejects new v2 submissions after cutover.
- A manifest-major bump is a **breaking change announcement**: changelog
  entry with effective date (P-176), migration note + codemod where
  mechanical (§6), and a dual-read window (§4.4) are all mandatory.

### 4.4 Migration from manifest v1 (`agent.json`, docs/05 §2)

- **Mapping (v1 → v2):** `name/version` carry over; `inputSchema/outputSchema`
  (v1 contracts group) become codegen-derived `input_schema/output_schema`
  (values must validate identically — input/output compat gate §8); v1
  `permissions[]` → `required_scopes` (+ full objects per OPEN-1); v1
  `tools[]` → `required_tools`; v1 `kind/entrypoint` → `execution_mode` +
  entrypoint; v1 `dataHandling` → `retention_policies`; v1
  `contentHash/signing` split into `content_digest` (= `archive_sha256`)
  + `manifest_canonical_hash` + `signing` per ADR-0008 §7. `manifestVersion: 1`
  manifests are read by the v1 reader only.
- **Dual-read window:** from v2 GA, the validator/pipeline accepts **both**
  v1 and v2 submissions for **≥12 months** (same floor discipline as §3.1;
  the 12-month clock starts at v2 GA announcement). After cutover, new
  submissions MUST be v2; v1 submission ⇒ blocking finding with migration
  docs_url.
- **Immutability preserved:** already-published v1 versions are never
  rewritten to v2. They remain runnable under their recorded tuple (§2.3);
  migrating a live agent to v2 requires a **new agent version** through the
  full pipeline (ADR-0008). Dual-read never means dual-write.

---

## 5. API surface snapshots (§3 spec-first)

Spec-first rule (prompt §3): schemas and surface snapshots are reviewed
*before* implementation merges. A PR that changes public surface without a
snapshot diff is incomplete by definition. Snapshots are **committed in
repo** (§6 drift decision) and CI fails on any unapproved diff.

### 5.1 Per-language mechanisms (design-level commands)

| Package | Mechanism | Snapshot home | Generate / check (design-level) |
|---|---|---|---|
| TS SDK (`@agentstore/agent`) + every other published TS package (`@agentstore/test`, tool-server, agent-ui, lint) | **API Extractor** report | `packages/<pkg>/etc/<pkg>.api.md` (committed) | `pnpm --filter <pkg> api:extract` (regenerate committed report); CI runs `api:check` = extract-to-temp + diff, failing on drift. Breaking-change detection via the report diff (below), not by eyeballing types. |
| Python SDK (`agentstore-agent`) + Py test/tool-server packages | **AST/inspect-generated stub** rendered as `.api.pyi` text | `packages/<pkg>/etc/*.api.pyi` (committed; *not* an importable stub — a surface record) | Generator walks the public modules with `ast` + `inspect.signature` (stdlib only, no new dependency): emits sorted public names, signatures, bases, `__all__`. `python -m agentstore_agent.tools.api_snapshot --check`. CI diffs it. |
| Go proof client (`sdk-go`) | **stdlib AST surface dump** (DECISION D-2, §6.2) | `packages/sdk-go/etc/api-surface.txt` (committed) | `go run ./tools/apisurface --check ./...` (repo-local tool over `go/parser`+`go/types`: sorted exported decls/signatures). CI diffs it. |

Snapshot generation MUST be deterministic (sorted, whitespace-normalized,
no timestamps/paths/host info) so diffs are reviewable.

### 5.2 Classification taxonomy & reviewer action

Every snapshot diff hunk is classified by the reviewer (tooling proposes,
human confirms for `breaking`):

| Class | Definition | Effect on version | Reviewer action |
|---|---|---|---|
| `additive` | New exported symbol/member; new optional parameter/field with safe default; widened accepted input type that stays assignable; new enum value at the *end* where exhaustive-switch breakage is documented/accepted | Minor (SDK) / allowed in-major (A5/A6 per their rules) | Approve if changelog entry exists; confirm no default-behavior change hides inside it |
| `breaking` | Removed/renamed/retyped export; signature change; narrowed return/input; changed default; changed typed-error identity; removed enum value | **Major required** + deprecation (§3.2) + codemod (§6) or explicit migration note | Block merge until: deprecation cycle satisfied or major-bump flag set (release gate G-3), codemod/fixtures present, ADR if it removes a security-relevant surface |
| `internal` | Diff only in non-exported/`@internal` surface, private names, or report metadata (comments/formatting with identical signatures) | None | Approve with reason recorded; if the diff *promotes* internal→public it is reclassified `additive` |

Misclassification is a review failure, not a tooling detail: a `breaking`
diff approved as `additive` that ships in a minor is a policy violation
and a patch-level recall of that minor's claim.

### 5.3 What counts as public

TS: everything reachable from the package entrypoint `exports` that API
Extractor reports (rollup included), minus `@internal`-tagged symbols.
Python: names in `__all__` plus public module-level names not `_`-prefixed
in documented public modules. Go: exported identifiers in non-`internal/`
packages. Test harnesses (`@agentstore/test` etc.) are published surfaces
too — just with their own snapshots.

---

## 6. Codegen drift gate (decision) & codemods

### 6.1 DECISION D-1: generated code is committed; CI verifies, never silently regenerates

**Decision:** JSON Schema 2020-12 schemas in `packages/arp-spec` are the
single source of truth for ARP wire types. Generated TS/Python/Go types +
validators are **committed** in the consuming packages, and CI fails on
schema↔code drift (`codegen --check` = regenerate to temp + diff against
committed files; any diff fails the build).

Tradeoffs, honestly:

- *Committed (~chosen):* diffs are reviewable in PRs (a schema change and
  its generated consequences land in one review); consumers build offline
  with no codegen toolchain in their install path; matches existing repo
  practice (contracts Zod single-definition + checked-in cross-verified
  schema per docs/05 header; portal OpenAPI generated-from-contracts with
  a planned CI diff gate, 04-dev-api §6). Cost: generated-file churn in
  PRs, and discipline to regenerate rather than hand-patch (hand-patching
  generated files is itself a drift failure).
- *Generate-in-CI-only (rejected):* no committed churn, but drift becomes
  invisible until CI, reviewers never see generated consequences, and
  every consumer environment must run the generator correctly — the exact
  failure mode the contracts pattern was built to avoid.

If the coordinator/hostile review contests D-1, it needs its own ADR
(`docs/sdk/adrs/`) before M1 codegen lands; until then D-1 is operative
and M1 MUST implement `--check` semantics, not best-effort regeneration.

Drift gate scope: generated types, validators/parsers, error-code enums,
constants (`names.json` projection per `docs/sdk/README.md`), and the
Manifest v2 schema projection (§4.2). A schema change without its
regenerated consequences in the same PR fails CI even if all tests pass.

### 6.2 DECISION D-2: Go surface via stdlib AST dump (lightest honest mechanism)

`golang.org/x/tools/apidiff` is the semantically richest option but adds
an external tool dependency to CI for a *proof client*. Chosen instead:
a repo-local stdlib-only tool (`go/parser` + `go/types`) emitting sorted
exported signatures to `etc/api-surface.txt` (see §5.1). It is honest
about its limits: it records signature-level surface (names, types,
methods, constants) and nothing about behavior or comments — which is
exactly what a compat snapshot must record. Upgrade trigger: if generics/
embedded-interface cases arise that the AST dump renders ambiguously, or
if Go is promoted from proof client to supported SDK, revisit with an ADR
(apidiff then becomes the likely choice). `go doc -all` text snapshots were
rejected: they churn on comment prose, which is not compat surface.

### 6.3 Codemods (`agentstore upgrade`)

- Entry points: `npx @agentstore/codemod` and `agentstore upgrade`
  (CLI-owned, package `@agentstore/codemod`; exact flag spelling fixed at
  M2 CLI design — this spec fixes behavior, not argv).
- **One AST codemod per SDK major** (TS and Python independently): a major
  release MUST NOT ship without (a) an automated codemod for every
  mechanical `breaking` hunk in its snapshot diff, or (b) a written
  statement per non-mechanical hunk of why it cannot be automated + the
  manual migration steps. The codemod MUST run dry-run by default
  (`--dry-run` prints the diff, writes nothing) and MUST show the
  permission/schema diff before writing anything.
- **Dual-language obligation:** "TS codemod only" is not an upgrade path.
  Python gets its own AST codemod for the same major (different AST, same
  before/after fixtures, §6.4). A language without a codemod for a major
  MUST say so in that major's changelog — silent absence is a release-gate
  failure (G-5).
- Codemods operate on publisher code only; they MUST NOT edit
  `agentstore.manifest.json` generated fields directly — they trigger
  `codegen` regeneration (§4.2) so manifest↔code match is re-established
  mechanically, not by the codemod guessing manifest JSON.
- Idempotency-key / replay safety: re-running a codemod on already-migrated
  code MUST be a no-op (§6.4).

### 6.4 Codemod test corpus (mandatory)

- Every codemod ships before/after fixtures (input file → expected output
  file) per transformation, in both languages where applicable, run in CI.
- **Idempotency test:** applying the transform to its own expected output
  MUST produce byte-identical output (running twice = no-op). A codemod
  without this test does not ship.
- Fixtures MUST include the failure/edge shapes: already-migrated code,
  code using the deprecated-with-warning path, and unparseable/hand-edited
  files (codemod refuses with a typed error, never corrupts).

---

## 7. IR eject-to-code compatibility (§19.1)

- **Behavior-identical ejection:** code produced by ejecting IR
  (`ir/<n>`) to TS/Python MUST be behavior-identical to interpreting the
  same IR: same `input_schema`/`output_schema` validation, same tool/scope
  declarations, same transcript outcomes (A7 corpus passes on ejected code
  *and* on the interpreter for the same IR document). "Identical" is
  tested, not asserted: the eject test suite runs the corpus against both.
- **IR major bump:** readers support current + previous IR major for the
  §3.1-analogous window (previous dropped ≥12 months after successor GA).
  An IR document declaring an unsupported major is rejected at
  open/validate with a typed error + `docs_url`, never partially ejected.
- **Ejected code is pinned at ejection:** generated code records
  `(ir_major, sdk_version, arp_version, ui_schema_version)` in its
  generated manifest (§4). Later IR majors MUST NOT change ejected code's
  meaning; re-ejecting the same IR under a newer ejector produces a diff
  that the publisher reviews as a code change (new agent version if
  published impact follows — ADR-0008 immutability still governs the
  *published* artifact).
- **Generated-code compat window:** ejected code remains runnable for as
  long as its recorded SDK/ARP majors are inside their support windows
  (§3). The ejector does not extend those windows; ejection fidelity is
  not a retention promise. Re-ejection onto a supported SDK is the
  migration path, itself a publisher-reviewed change.

---

## 8. Release gates restated as compat checklist (§19.3)

All gates MUST pass before a release is submitted to the pipeline; gate
verdicts map onto portal `validating` findings (fixable ⇒
`changes_requested` T04; integrity/signature failures ⇒ hard-reject T05
per portal 05 §8.1). No gate may be skipped silently (pipeline §2.4).

| Gate | Check | Mechanism (design-level) | Failure |
|---|---|---|---|
| **G-1 Manifest↔code match** (§19.3.1) | Regenerated `agentstore.manifest.json` equals the submitted one; hashes/signatures bind the verified bytes | `codegen --verify` (recompute + diff + hash check) | Blocking `VAL_MANIFEST_DRIFT` (fixable) |
| **G-2 Linter zero errors** | `@agentstore/lint-ts` / `agentstore-lint-py` report 0 errors (warnings allowed only if non-deprecation, or deprecations listed in the release notes with removal version) | `agentstore lint` / package lint scripts in CI | Blocking `VAL_LINT_ERROR` |
| **G-3 Input/output compat or major-bump flag** | New `input_schema` accepts everything the previous published version accepted *or* the incompatibility is declared (breaking I/O change ⇒ agent semver major bump + re-approval for permission widening per portal rules); same check in reverse for `output_schema` consumers (teams/handoffs) | Schema-diff check in `codegen --verify` output consumed by the gate; undeclared breaking I/O diff fails even if a major was bumped | Blocking `VAL_SCHEMA_BREAK`; declared breaking change requires the major-bump flag + changelog callout |
| **G-4 Replay-test gate** | Recorded golden transcripts (A7) + publisher replay fixtures pass on the exact pinned tuple `(sdk_version, arp_version, ir_major)`; deterministic-replay/sandbox suites per `04-semantics.md` | Conformance harness (§07-test-strategy) run at publish in the sandbox; results bound to `(version_id, archive_sha256, manifest_canonical_hash)` | Blocking `EVAL_*` at `evaluating` (pipeline T10/T11 disposition) |
| **G-5 Snapshot & codemod completeness** | API snapshot diff classified (§5.2); `breaking` ⇒ major + codemod-or-waiver (§6.3) + changelog | CI `api:check` + drift gate (§6.1) | Release blocked (pre-pipeline); not a portal finding because it never becomes a submission |
| **G-6 Docs/changelog per version** | Changelog entry with effective date for every bumped axis (P-176); deprecation notices carry `docs_url` + removal version | CI check: version bump without changelog entry fails | Release blocked |

G-3 note on widening: an added scope / raised risk / removed
`alwaysRequiresApproval` sets the portal widening flag → stricter review
tier + workspace re-approval (portal 02 §8.4). SDK compat tooling computes
and surfaces the diff; it MUST NOT let a publisher assert "no widening"
(the flag is server-computed at publish, exactly as the portal computes it).

---

## 9. Docs versioning

- **Protocol reference is generated, never hand-written:** ARP message/
  schema/error reference pages are generated from `packages/arp-spec`
  JSON Schemas into Developer Portal docs by the same codegen family
  (§6.1) — hand-edited generated docs fail the drift gate. Portal P-172
  (API reference generated from contracts/OpenAPI + breaking-diff gate)
  applies to `/dev/v1` reference identically; one generation discipline,
  two schemas.
- **Version-named URLs are immutable snapshots:** docs for each axis major
  live under a version-named path (e.g. `/docs/sdk/arp/1/…`,
  `/docs/sdk/ts/1.x/…`, `/docs/manifest/2/…` — exact mount fixed by the
  portal docs implementation). A published version's docs MUST NOT change
  retroactively except for a dated errata note appended to that snapshot.
  `latest` is a redirect/alias to the current snapshot, never a mutable
  copy.
- Every deprecation warning's `docs_url` (§3.2) resolves to the snapshot
  for the version that introduced the warning, stating the replacement
  and the earliest removal major.
- Examples in docs MUST validate/compile against the snapshot they sit
  under (P-172 AC: invalid example fails the docs build). An example that
  only works on a newer major living under an older snapshot is a docs bug
  of the same severity as a code compat bug.

---

## 10. Open items (require coordinator/owner decision; not silently assumed)

| # | Item | Why it is open | Default until decided |
|---|---|---|---|
| OPEN-1 | Full Manifest v2 field set beyond the §22 core: identity (`id`/reverse-DNS), publisher, pricing, categories, URLs, autonomy, full permission objects vs slim `required_scopes`, sharing/training vs slim `retention_policies` | §22 core list omits fields the portal requires (docs/05 §2, pipeline §8.1); this spec refuses to drop them by silence | Portal-required fields remain author-declared listing metadata validated by `packages/contracts`; codegen-derived §22 fields are locked (§4.1) |
| OPEN-2 | IR schema home (`packages/arp-spec` subpackage vs own package) and A4/A5 support-window ownership | M1 topology decision (02-architecture) | Axes/windows fixed here (§1, §7); home decided at M1 without changing windows |
| OPEN-3 | Codemod/CLI argv spelling (`agentstore upgrade` flags) and `@agentstore/codemod` package boundary vs CLI subcommand | CLI design lands at M2/§18.3; behavior is fixed here (§6.3) | Behavior obligations apply whichever spelling ships |
| OPEN-4 | D-1 contestation | If hostile review prefers generate-in-CI, M1 codegen shape changes materially | D-1 operative; contestation requires an ADR in `docs/sdk/adrs/` before M1 (§6.1) |
| OPEN-5 | Exact docs URL mount + `latest` alias mechanics | Portal app (`apps/developer`) docs implementation detail | Version-named immutable snapshots obligation (§9) applies regardless of mount |
| OPEN-6 | `waiting_approval` legacy alias window (README: Runtime v2 state migration) interacting with A1 major bumps | 04-semantics/ADR decision pending | Alias, if emitted, is an A1-major-scoped compat surface with its own deprecation clock under §3.2 rules; no silent permanent alias |

---

## Decision log (this document)

- **D-1 (§6.1):** Generated TS/Py/Go types+validators **committed**;
  JSON Schema 2020-12 in `packages/arp-spec` is source of truth; CI fails
  on schema↔code drift. Generate-in-CI-only rejected (invisible drift,
  toolchain burden on consumers, contradicts contracts practice).
  Contestation ⇒ ADR required before M1.
- **D-2 (§6.2):** Go API surface = repo-local **stdlib AST dump**
  (`go/parser`+`go/types`) → committed `etc/api-surface.txt`, CI-diffed.
  `apidiff` deferred to an ADR trigger (Go promotion/generics ambiguity);
  `go doc -all` text snapshots rejected (comment churn ≠ compat surface).
- **D-3 (§3.2):** SDK deprecation dual-clock — removal only after **both**
  ≥2 minors **and** ≥6 months (later date governs). The prompt's "or" is
  resolved to AND/max deliberately; fast cadence must not compress the
  time floor.
- **D-4 (§4.4):** Manifest dual-read ≥12 months from v2 GA; published v1
  versions never rewritten (ADR-0008). Migration = new version.


---

## Checkpoint 1 toolchain & decision amendments (normative)

Added 2026-12-09 after hostile review (F9–F13). These amendments win on conflict.

- **Python pin.** SDK requires Python `>=3.11,<3.12` (`pyproject.toml`
  `requires-python`), pydantic v2 pinned in the lockfile-of-record at M1.
  Generator-version bumps are corpus majors (re-pin + regenerate + re-freeze
  goldens). CI adds `setup-python` with the pinned version when `packages/sdk-py`
  lands (M2). Local envs with multiple Pythons must select the pin explicitly.
- **One strict checker.** `pyright --strict` is the blocking gate;
  `mypy --strict` is advisory (reported, non-blocking) until M3, then
  re-evaluated. (05 §8 amended by this note.)
- **Go pin + honest not_run.** Go `1.22+` pinned in `go.mod` at M2; CI gains
  `setup-go` in the same change. Until the toolchain exists in CI, all Go
  conformance cells report `not_run` — never pass. The D-2 AST snapshot tool
  is stdlib-only (`go/parser`, `go/types`) as decided; generics/embedded-
  interface ambiguity triggers the recorded `apidiff` reconsideration ADR.
  Module host `github.com/agentstore/sdk-go` remains placeholder until the
  M2 module ADR (replace-directive scaffolding for local development).
- **D-1 precedent corrected.** `packages/contracts` is checked-in **source**
  (no codegen), so D-1's committed-generated-code rationale stands on
  reviewability/offline grounds, not precedent. The schema→language
  conversion tooling dependency requires the standard dependency-approval
  gate before M1 codegen starts (05 OPEN-17).
- **D-3 security exception.** A deprecated-but-dangerous surface may be
  removed ahead of the AND-clock only via ADR + codemod + immediate major
  bump. Cross-language clock skew is accepted (independent semvers); parity
  fixtures compare warning *presence* per language, not identical timing.
- **D-4 clock owner + mechanical exemption.** The 12-month dual-read clock
  starts at v2 GA recorded in `PROGRESS.md` by the portal release owner.
  Pure mechanical v1→v2 renames (field-name casing per the frozen mapping
  table) are exempt from G-3 major-bump forcing (treated as minor with
  mapping table; semantic changes are not exempt). Dual-read conformance
  surface (malicious corpus ×2 readers) is budgeted in 07 at M1.
