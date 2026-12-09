# ADR-0011: SDK companions absent — in-repo record + supplied SDK prompt adopted

- **Status:** accepted
- **Date:** 2026-12-09
- **Owner:** project owner (directed: "do this next" + earlier standing direction to take decisions and not stop)
- **Related:** ADR-0007, `docs/sdk/README.md`, AgentStore Agent SDK Master Build Prompt §1

## Context

The Agent SDK Master Build Prompt (§1) names three companion documents —
Platform, UI, Portal master prompts — to be read from `docs/inputs/` before
code, and says to halt if any is missing. Verified 2026-12-09:
`docs/inputs/` still does not exist in this repository (same finding as
ADR-0007). The SDK prompt itself was supplied by the owner in-session on
2026-12-09. The operative substance of the three companions is recorded
in-repo: `docs/00-vision.md` … `09-roadmap.md`, `docs/05-agent-package-spec.md`,
`docs/portal/*` (00–12 + OpenAPI), ADR-0001…0010, `FABLE-STANDARD.md`,
`PROGRESS.md`, `RUNBOOK.md`.

## Options considered

1. **Chosen: proceed on the in-repo record** (as ADR-0007 for the portal).
   The SDK specifications (`docs/sdk/00`–`09`) are written against the
   in-repo record plus the supplied SDK prompt. Conflicts between the SDK
   prompt and a shared Platform/UI/Portal invariant are escalated via ADR
   per the prompt's own precedence rule.
2. Stop and wait for originals — blocks the SDK indefinitely; the owner
   explicitly directed the SDK build to proceed next.
3. Reconstruct companion files — a drifting copy with no authority (rejected
   in ADR-0007 for the same reason).

## Decision

Option 1. If the originals are supplied later, a diff pass against
`docs/sdk/*` is required and any divergence lands as a superseding ADR.

## Consequences

- Positive: Milestone 0 (specifications) starts now; every inherited claim
  traces to a citable in-repo source.
- Negative: a companion requirement dropped by the in-repo derivatives would
  be inherited as a gap until diffed.
- Reversibility: high.
- Trigger to revisit: originals supplied, or a conflict the in-repo record
  cannot adjudicate.
