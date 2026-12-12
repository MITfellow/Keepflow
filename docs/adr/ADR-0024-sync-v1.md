# ADR-0024: Sync v1 — push/pull API for threads + messages between client stores and the cloud record

- **Status:** accepted
- **Date:** 2026-12-12
- **Owner:** coordinator
- **Related:** ADR-0019 §3 (sync deferred there — built here as v1), ADR-0020 (device credential + newest-workspace aliases), P2 changes C-6

## Context

ADR-0019 put the cloud record of truth for synced threads in PostgreSQL (`threads`/`messages`, migration 0033) and a JSONL store on the device behind the same session model, but explicitly deferred the sync engine that reconciles them. Two stores with no reconciliation means the same conversation forks the moment it is resumed on a second client.

This slice builds the server half only: a push/pull API keyed on client-supplied uuids. The Local Core/harness sync client (offline queue, retry/backoff, applying pulled rows into the local JSONL store) is the next slice and is deliberately not claimed here.

## Decision (v1)

1. **Entities synced: threads and messages only.** Nothing else crosses this API in v1 — see the never-synced list below.
2. **Identity: server uuid PK + client uuid (`client_id`, migration 0035).** The server primary key stays server-owned; the client's own uuid is stored verbatim in `client_id` (text), with partial unique indexes `(workspace_id, client_id)` on threads and `(thread_id, client_id)` on messages, both `WHERE client_id IS NOT NULL`. Rows created through `/v1/threads` keep `client_id` NULL. Push is keyed on the client id, so a retried push resolves to the same rows instead of duplicating them.
3. **Endpoints (workspace-less aliases, caller's newest workspace, session cookie OR portal bearer — the `routes/devices.ts` auth glue verbatim):**
   - `POST /v1/sync/push` `{threads?: [{id, title ≤200, agentSlug ≤120|null, status: active|archived, createdAt, updatedAt}], messages?: [{id, threadId, role, body ≤100000, runId?, createdAt}]}`. Caps per call: 100 threads, 500 messages; beyond → 422. Response 200 `{threads:{pushed,updated,skipped}, messages:{pushed,skipped}, conflicts:[{kind, id, reason}]}` — conflicts are per-item data, never a batch failure.
   - `GET /v1/sync/pull?since=<ISO>&limit=` → `{threads, messages, serverTime}`. Invalid/missing `since` → 422. `limit` defaults to 200, clamps at 500, and applies **per collection** (a page can return up to `limit` threads AND up to `limit` messages).
4. **Thread references are dual-form.** A thread may be named by server id or by `client_id` (push message `threadId`, and thread push `id` resolution). Pull threads carry both `id` and `clientId`; pull messages carry the client-preferred reference (`thread.clientId ?? thread.id`) so a client can file a pulled message under its local thread directly.
5. **Conflict rules (frozen):**
   - Thread absent → insert with `client_id = id`, client timestamps preserved.
   - Thread present, incoming `updatedAt` strictly newer → update `title`/`agentSlug`/`status`/`updated_at` (last-write-wins). Equal or older → skipped (an identical re-push therefore converges: `pushed 0, skipped all`).
   - Thread id existing in another workspace → conflict `other_workspace`; never leaked beyond that reason, never modified.
   - Message: its thread must belong to the caller's workspace (named in either form, and may have been pushed earlier in the same call), else conflict `unknown_thread` / `other_workspace`. Insert-if-absent by client id. Existing id with the same body → skipped. Existing id with a different body → conflict `different_body` (messages are immutable; the stored body is never overwritten). Existing id under a different thread → conflict `different_thread`.
6. **Pull ordering contract:** threads `WHERE updated_at > since ORDER BY updated_at ASC, id ASC`; messages (joined through workspace threads) `WHERE created_at > since ORDER BY created_at ASC, id ASC`. `limit` truncates each collection independently in that order. `serverTime` is the server clock at response time; the client advances its cursor to `serverTime` only after applying the full page, and re-pulling from `since` is always safe (push/pull are idempotent). The strict `>` comparison means rows exactly at the cursor are not re-sent; clients should keep the returned `serverTime`, not their local clock, as the next cursor.
7. **Never synced (v1, exhaustive for this API):** journal blobs and run-engine internals; secrets, tokens, and credentials of any kind; device keys/fingerprints (`devices` rows stay cloud-side registry data); file contents and attachments beyond the message bodies a user/agent already stored as thread messages; anything outside `threads`/`messages` (runs, installs, billing, policy state) — those have their own APIs and are not reconciled here.
8. **Offline queue + backoff are the client's responsibility.** This slice ships the API only: no Local Core queue, no retry scheduling, no conflict UI. The sync client integration (Local Core pushing/pulling the harness JSONL store, queueing while offline, backing off on failure) is the next slice. The API is shaped for it — idempotent push, cursor pull — but nothing on the device moves data yet.
9. **Encryption: TLS only in v1.** No application-layer encryption of synced payloads; confidentiality rests on the transport (plus the existing session/bearer auth). Local-store encryption remains the ADR-0019 local-store question, unchanged by this ADR.

## Consequences

- Positive: a client can push its local sessions and pull cloud ones with retry-safe semantics; the same conversation can resume on any client once the Local Core client lands; cross-workspace ids surface as conflicts without leaking rows.
- Negative/known limits: message immutability means an edited message body on one device conflicts instead of propagating (by design — edits would need a new message id); per-call caps mean a large backlog needs several push calls (the client paces them — see decision 8); the app-level 1 MiB JSON body limit bounds how much of the 500-message cap is reachable in one call with near-max bodies.
- Reversibility: additive endpoints + two nullable columns + two partial indexes; rollback is migration 0035 down + removing the routes. No existing endpoint changes shape.

## How to revisit

Supersede when the Local Core sync client lands (queue/backoff/apply rules become the contract), when message editing or thread deletion sync needs tombstones (v1 has no delete propagation: a thread deleted on one side is not deleted on the other), or when application-layer encryption is approved.
