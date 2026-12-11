# ADR-0019: Session/thread store — cloud PostgreSQL record + local JSONL store behind SessionStore interface

- **Status:** accepted
- **Date:** 2026-12-11
- **Owner:** coordinator (Checkpoint 1 go-ahead, owner: "go")
- **Related:** `docs/clients/session-model.md`, `docs/clients/FEATURE-MATRIX.md` (build order #2), ADR-0018, P2 changes C-1/C-6, Brief F §4.1/§4.15/§4.17

## Context

CP2 (Brief F checkpoint 2) needs one shared session model working end-to-end: threads that CLI/Desktop/Web can all render, persisted across restarts, resumable on any client. The matrix audit found no Thread entity, no session store, and no resume beyond per-run history. The store choice is the one-way door the matrix flagged: pick wrong and every client pays.

Evidence gathered 2026-12-11 (Verified):

- Cloud platform pattern is PostgreSQL + Drizzle, reversible SQL migrations, RLS GUC policies, workspace tenancy (installations/runs precedent). Adding `threads`/`messages` there is incremental and backup-friendly.
- Locally, Node 22.22 `node:sqlite` works but prints `ExperimentalWarning: SQLite is an experimental feature` on every load (verified by direct run) — pollutes CLI/headless stderr on every invocation, and its synchronous API fits the REPL poorly. The emulator already persists histories as JSONL (`packages/cli/src/jsonl-history.ts`, proven in tests).
- Journal gap found: `apps/api/drizzle/meta/_journal.json` ends at idx 31 (`0031_d9_disputes`); migration `0032_reports_deadline` was applied as raw SQL without a journal entry, so a journal-driven fresh migrate would skip it. Fixed in this slice (entries 32 + 33).

## Decision

1. **Cloud record of truth for synced threads: PostgreSQL** (migration `0033_threads`, tables `threads` + `messages`, workspace-scoped, FK cascade delete, index `(workspace_id, updated_at DESC)`). Consumer-authenticated `/v1/threads` API (create/list/get/append-message/patch/delete), cross-workspace ids → 404. Runs gain an optional `run_id` link from messages; no `runs.thread_id` column yet (additive later if query patterns need it — recorded, not built speculatively).
2. **Local device store v1: JSONL behind a `SessionStore` interface** (`packages/cli/src/session-store.ts`): one append-only file per session under `$AGENTSTORE_HOME/sessions/` (default `~/.agentstore/sessions/`), meta line + message lines + meta-update folds (rename/archive), 0600 best-effort. Interface: create/append/list/get/rename/archive/resume-latest. This is a deliberate deviation from P2 §7.11 (SQLite WAL + keychain encryption): revisit when (a) session search (§4.17) needs an index, (b) `node:sqlite` loses its experimental warning, or (c) hostd extraction (L2) picks the encrypted store — the interface isolates that swap.
3. **Sync (C-6) is not in this slice.** Local sessions stay on-device; cloud threads are creatable/readable via API now; the sync engine that reconciles them (with the §7.8 never-sync list) is a later milestone. No data leaves the device from the harness in CP2 except what the agent run itself sends via existing gateways.
4. **Auto-title:** empty/auto titles take the first user message's first 60 chars (cloud and local, same rule). Titles are user-editable thereafter.
5. **Harness persistence:** REPL resumes the latest session for the cwd project or creates one; every task appends user + assistant/system messages (assistant bodies sanitized and capped at 4000 chars with a truncation note — the full run record stays in the engine history). Headless persists by default (`--resume <id-prefix>`, `--no-persist` opt-out) and reports `sessionId` in JSON output.

## Consequences

- Positive: threads work end-to-end today (API tested live-DB; harness resume tested with real store); the one-way door (cloud schema) follows proven patterns; local store swap stays cheap.
- Negative: two stores until sync; local JSONL scan is O(sessions) for list (capped 200 files — fine at personal scale, recorded).
- Reversibility: cloud tables additive (drop = rollback via down migration); local files deletable; interface hides both.

## How to revisit

Supersede when sync (C-6) is designed (store-of-record rules per entity), when local search lands (index decision), or when hostd extraction picks the encrypted SQLite store.
