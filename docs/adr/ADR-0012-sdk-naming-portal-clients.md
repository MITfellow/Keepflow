# ADR-0012: Disambiguate "SDK" — portal clients vs agent-authoring SDKs

- **Status:** accepted
- **Date:** 2026-12-09
- **Owner:** coordinator (hostile-review finding F1, SDK Milestone 0 gate)
- **Related:** `docs/sdk/README.md` canonical name table, `docs/portal/02-architecture.md` §7.5, portal P-163/P-164, roadmap D7

## Context

The portal suite promised `packages/sdk-ts` → npm `@agentstore/sdk` and
`packages/sdk-py` → PyPI `agentstore-sdk` as typed `/dev/v1` + `/v1` API
clients. The SDK suite (prompt §5.1 topology) assigned the same directories
to the agent-authoring SDKs (`@agentstore/agent`, `agentstore-agent`).
Two different products cannot both own the directories or the unqualified
name "the SDK".

## Decision

1. Unqualified "the SDK(s)" in AgentStore docs means the **agent-authoring
   SDKs**. Portal artifacts are named **portal clients** everywhere.
2. Agent-authoring SDKs keep the SDK-suite names *and* directories:
   `packages/sdk-ts` → npm `@agentstore/agent`;
   `packages/sdk-py` → PyPI `agentstore-agent`, import `agentstore_agent`.
   Rationale: names are embedded across `docs/sdk/05`/`09` examples and the
   planned `names.json`; nothing has shipped under either name
   (verified 2026-12-09: `packages/` contained only `contracts`, `ui`).
3. Portal clients keep the **portal-published names** promised in portal
   §7.5 and change only their (unpublished) directories:
   npm `@agentstore/sdk`: `packages/sdk-ts` → `packages/portal-client-ts`;
   PyPI `agentstore-sdk` (import `agentstore_sdk`):
   `packages/sdk-py` → `packages/portal-client-py`.
   Published names, P-163/P-164 scope (typed `/dev/v1` client;
   pack/validate/submit/status parity), and the contracts-generated-types
   design are unchanged. Portal directory literals are superseded by this ADR.
4. One CLI, one arbitration: `packages/cli`, npm `@agentstore/cli`, bin
   `agentstore`. Portal D7 commands stay top-level with remote `/dev/v1`
   semantics (`validate|pack|submit|status|preview-link|test` = remote
   playground test). SDK authoring commands are grouped under `agent`
   (`agentstore agent run|replay|emulator|lint|inspect|eval|codegen|signal|doctor`).
   `agentstore test` never means the local emulator. (Prompt §18.3 command
   names are preserved under the `agent` group.)
5. `packages/sdk-go` remains an unpublished proof client; module-host
   decision deferred to its own ADR; must not be advertised as a supported
   SDK until promoted.
6. Before any publish, verify npm/PyPI name availability for all four
   names; until verified they are reserved-by-doc, not claimed available.

## Consequences

- `docs/sdk/README.md` gains portal-client rows; `docs/sdk/02-architecture.md`
  Q8 closes by this ADR; portal §7.5 gains a supersession note; portal
  roadmap D7 directory literals updated at next portal edit pass.
- Neither build breaks: nothing shipped under either name (portal D7
  needs-list: "Developer CLI/SDK — Missing").
- Trigger to revisit: name-availability failures at publish time.
