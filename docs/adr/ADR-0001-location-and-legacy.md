# ADR-0001: Build location and relationship to the legacy repository

- **Status:** accepted
- **Date:** 2026-12-08
- **Owner:** project owner (decided via checkpoint question)
- **Related:** build brief §15; legacy repo `C:\Users\DELL\Desktop\App Store`

## Context

The Master Build Prompt describes a greenfield system (pnpm monorepo, own memory files, "fresh clone + one command" gate, conventional commits). The existing `App Store` repository is an npm-based, zero-new-dependency modular monolith containing three surfaces (marketplace, Publisher Studio, Admin/Moderation) with 179 passing tests. Its stack, memory files (`docs/progress.md`, `docs/FABLE.md`, `docs/decisions/001`), and scope (publisher UI, graphical admin) conflict with the master brief. It is also not a git repository.

## Options considered

1. **New sibling folder + fresh git repo** — clean match to the brief; legacy stays intact and green; zero risk to existing work; planning docs land in their own `/docs`.
2. Transform the App Store in place — continuity, but immediately forces reconciling two stacks, two doc systems, and out-of-scope surfaces; higher risk of destroying verified work.
3. New subfolder inside App Store — mixes two repositories under one tree; confusing boundaries.

## Decision

**Option 1.** The master build lives at `C:\Users\DELL\Desktop\AgentStore` with its own git history. The legacy repository is preserved untouched as a **legacy/reference** asset:

- May be read for reference: design tokens (`docs/design-system.md`), component/test patterns, copy contracts, screenshot evidence.
- Phase-1 UI mechanism work there is **finished and verified** (179 tests green); Phase-2 (publisher/admin redesign) is **skipped** — out of scope per the master brief.
- No feature work happens in the legacy repository going forward.

## Consequences

- Positive: verified legacy work is never endangered; the new repo follows the brief's memory/commit discipline from commit one.
- Negative: some duplication (tokens, copy) between repos; accepted as small and intentional.
- Reversibility: high — the new folder can be deleted without affecting the legacy repo.
- Follow-up: legacy demo server keeps running on port 4174 for reference screenshots until M0 needs the port (then it is stopped and noted in RUNBOOK).
