# ADR-0007: Companion documents absent — in-repo record adopted

- **Status:** accepted
- **Date:** 2026-12-09
- **Owner:** project owner (delegated: "you take decision")
- **Related:** `docs/portal/00-vision.md` §1, Master Build Prompt (Developer Portal) §1

## Context

The Developer Portal brief (§1) requires two companion documents — the Platform Master Build Prompt and the Frontend/UI Master Build Prompt — to be read from `docs/inputs/` before writing code, and says to stop and ask if they are missing. Verified 2026-12-09: `docs/inputs/` does not exist in this repository. However, the platform (M0–M14) and storefront were built from those exact companions in prior work, and their operative substance is recorded in-repo: `docs/00-vision.md` … `09-roadmap.md`, `docs/05-agent-package-spec.md` (manifest spec), `docs/08-design-system.md`, ADR-0001…0006, `FABLE-STANDARD.md`, `PROGRESS.md`, `RUNBOOK.md`.

## Options considered

1. **Chosen: proceed on the in-repo record.** Treat docs 00–09 + FABLE-STANDARD + ADRs as the operative companion record for portal work; record this ADR; diff against originals if they are later supplied.
2. Stop and wait for the originals — blocks all portal work indefinitely on a document-retrieval step; the owner explicitly delegated decisions and directed building to start.
3. Reconstruct companion files from the in-repo docs — creates a second, drifting copy of the same decisions with no authority.

## Decision

Option 1. Portal planning documents (`docs/portal/`) were written against the in-repo record plus the portal brief itself. Where the portal brief deliberately changes an earlier decision it says so (Change:), and portal-specific matters follow the portal brief per its §1 precedence rule.

## Consequences

- Positive: work starts now; every decision traces to a citable in-repo source.
- Negative: if the original companions contain a requirement the in-repo derivatives dropped, the portal docs inherit the gap until diffed.
- Reversibility: high — dropping originals into `docs/inputs/` later triggers a diff pass and, if needed, superseding ADRs.
- Trigger to revisit: originals supplied, or a conflict surfaces that in-repo docs cannot adjudicate.
