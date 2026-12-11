# AgentStore — Top 40 user journeys (CLI + Desktop)

- **Source:** Owner brief (F) Feature-Complete CLI+Desktop prompt §3.1, supplied in chat. `docs/inputs/` is **absent** (Verified: `PROGRESS.md` 2026-12-11 Phase 2 entry; `docs/evidence/phase2-cp1.md`).
- **Date:** 2026-12-11
- **As-built basis:** `docs/evidence/phase2-cp1.md` + `PROGRESS.md` top (Phase 2 complete: Local Core daemon+served shell `:4317`, TS CLI emulator/Dev Console `packages/cli` 81/81, Python CLI `agentstore-sdk 0.2.0` on PyPI 35/35, storefront `:3100` TryIt/Run Console, developer portal `:3300` Studio playground). Status labels below rest on those documents plus targeted greps run for this file on 2026-12-11 — **no code was run for this task**, so nothing time-based is claimed measured.
- **Labels (FABLE):** `Verified` = in a cited doc/grep this session. `Inferred` = reasoned from that evidence. `Unknown` = briefs absent / not defined in supplied context.

## How to read this file

- **Status today:** `works` / `partial` / `missing` **for the journey as written** (CLI/Desktop unless a surface is named). "Where" names the nearest existing surface.
- **Benchmark:** every number is a **TARGET, not measured**, unless a journey says **measurable now** and gives the measuring method. Targets will be confirmed or revised by the first measured run; do not quote them as results.
- **Steps** counts *user* actions (commands, clicks, keystrokes groups, approvals), not agent-internal steps. **Time** is human-perceived wall-clock excluding agent/model compute, except where a step says otherwise. **Errors** = user-visible failures, retries, or invalid outputs needed to reach success; 0 is the target on the happy path.
- **Surfaces:** `CLI-TS` = `packages/cli` emulator/Dev Console; `CLI-Py` = `packages/portal-client-py` (`agentstore` 0.2.0); `Local Core` = `services/local-core` daemon+shell `:4317`; `Desktop` = native/wrapped desktop app (**does not exist yet** — served shell only, ADR-0017 native wrapper deferred; Verified); `Storefront` = `:3100`; `Portal` = developer `:3300`; `RT-Host` = `services/runtime-host`/SDK backend (not a user surface).

## Benchmark method (applies to every journey when built)

1. **Scripted timing:** run the journey from a clean fixture (fresh temp repo/home, seeded demo agent, deterministic fake model/emulator where the journey allows) with timestamps at each user action. Report human time and agent/runtime time separately; never merge them into one number.
2. **Step counts:** count user actions from the terminal/screen recording (commands issued, clicks/tabs, approvals). Agent-internal tool calls are reported separately as `agent steps`, never conflated with user steps.
3. **Error counts:** count failed commands, retries, validation failures, and any output the user had to reject. A target of `0 errors` fails if one retry was needed.
4. **Recording:** capture terminal output (and screen recording for Desktop/web legs) plus structured logs with run ids; screenshots at 375/768/1280 px for web legs. A journey passes only if recording + logs + final state (files, tests, grants) agree.
5. **Determinism:** control clock/RNG/network (fake model, local fixtures). Live-network legs must state provider, date, and cache state. Re-run ≥3 times; report median and worst case, not best case.
6. **Negative legs are mandatory** where the journey implies denial (approvals, hooks, injections, caps): the denied action must be shown *not* to have executed (side-effect log empty), not merely hidden.

## The 40 journeys

### J01 — Install a package and run a first agent task (zero-config, <60s to first success)
- **Goal:** A new user goes from nothing installed to a completed first task in under 60 seconds.
- **Surfaces:** CLI-TS / CLI-Py, Desktop, Local Core
- **Steps:**
  1. Install the CLI/package with one documented command.
  2. Run the zero-config first-run path (local mode needs no account setup beyond optional pairing).
  3. Pick a starter agent/task template and run it.
  4. See the result and where it was saved.
- **Success:**
  - [ ] First task completes with no hand-edited config file
  - [ ] Output and run location are shown in plain language
  - [ ] Failure, if any, names the next step (not a stack trace)
- **Benchmark (TARGET, not measured):** ≤4 user actions · ≤60 s to first success · 0 errors
- **Status today:** Partial — PyPI `agentstore-sdk 0.2.0` install and TS emulator local runs exist (Verified: PROGRESS 2026-12-11); Storefront TryIt exists but trials are dry-run only (Verified: completion-batch entry). No unified zero-config Desktop install→run path (Inferred). *Measurable sub-path now:* time `pip install` + `agentstore doctor`, and separately time a seeded Storefront TryIt trial — neither is this journey end-to-end.

### J02 — Fix a failing test in a repo
- **Goal:** Agent edits code, runs the tests, and the user reviews the diff with an undo option.
- **Surfaces:** Desktop / CLI-TS, Local Core
- **Steps:**
  1. Open the repo in a thread and name the failing test.
  2. Agent works in an isolated worktree/sandbox copy and runs the test suite.
  3. User reviews the diff (files changed, test output before/after).
  4. User applies, requests changes, or undoes (see J03).
- **Success:**
  - [ ] Named test goes red → green, shown from real test output
  - [ ] Diff is scoped to the fix; no unrelated files touched
  - [ ] Nothing lands on the user's branch before explicit apply
- **Benchmark (TARGET, not measured):** ≤8 user actions · ≤5 min human review time (test runtime excluded) · 0 unapproved edits
- **Status today:** Missing end-to-end — Local Core v1 has no local agent execution (Verified: PROGRESS Phase 2 "local agent execution … = follow-up"; phase2-cp1). The emulator runs an agent subprocess but offers no repo-edit/test-fix thread UX (Inferred).

### J03 — Review changes and undo a bad edit (File Journal)
- **Goal:** Every file edit is inspectable after the fact and reversible in seconds.
- **Surfaces:** Desktop / CLI-TS
- **Steps:**
  1. Open the File Journal for the thread/run.
  2. Select a bad edit and preview its diff.
  3. Undo that edit (or restore the file) and confirm.
- **Success:**
  - [ ] Journal lists every edit with time, file, and diff preview
  - [ ] Undo restores the exact prior content
  - [ ] Undo itself is logged and does not erase history
- **Benchmark (TARGET, not measured):** ≤3 user actions · ≤60 s to undone · 0 errors
- **Status today:** Missing — no "File Journal" surface found by grep of the repo on 2026-12-11 (Verified search, 0 matches; absence Inferred from that).

### J04 — Run three agents in parallel (worktrees, no collisions)
- **Goal:** Three independent tasks run at once without file or state collisions.
- **Surfaces:** Desktop / CLI-TS, Local Core
- **Steps:**
  1. Launch three tasks (one per worktree/branch).
  2. Observe each run's status independently.
  3. Review/apply each result separately.
- **Success:**
  - [ ] Each agent writes only inside its own worktree
  - [ ] Cancelling/failing one does not affect the others
  - [ ] Results are attributable per run (no merged mystery diff)
- **Benchmark (TARGET, not measured):** ≤6 user actions to launch all three · ≤120 s setup · 0 collisions
- **Status today:** Partial (backend only) — deterministic parallel primitives exist in RT-Host/SDK (Verified: M3 entry). No Desktop worktree launch/review UX (Inferred).

### J05 — Schedule a daily job (automation, `waiting_device` policy)
- **Goal:** A recurring job runs daily; if the device is offline it waits for the device instead of failing or running elsewhere without consent.
- **Surfaces:** Desktop / CLI-TS, Local Core, Portal (account settings)
- **Steps:**
  1. Create a daily automation (task + schedule + target device policy).
  2. Choose behaviour when the device is offline: wait (`waiting_device`), skip, or run in cloud — explicit choice.
  3. Trigger/verify the first scheduled occurrence and its log entry.
- **Success:**
  - [ ] Schedule, timezone, and next-run time are shown before saving
  - [ ] Offline device + `waiting_device` = job held, then runs on reconnect (not silently dropped, not run elsewhere)
  - [ ] Every occurrence is logged and visible
- **Benchmark (TARGET, not measured):** ≤5 user actions · ≤120 s to create · 0 missed occurrences without a logged reason
- **Status today:** Partial (backend only) — SDK triggers with a cron subset and tick due-scan exist (Verified: M5 entry). No Desktop automation UI; `waiting_device` not found by grep (Verified search, 0 matches) — **policy semantics are Unknown** (brief absent) and must be defined before build.

### J06 — Continue a thread on another device (sync/handoff)
- **Goal:** Start on one machine, continue the same thread on another, with nothing lost.
- **Surfaces:** Desktop ×2, Local Core, CLI-TS
- **Steps:**
  1. On device B, sign in / pair as the same user.
  2. Open the thread started on device A.
  3. Send the next message and confirm device A shows the same state.
- **Success:**
  - [ ] Full history, files/artifacts, and pending approvals carry over
  - [ ] No message is duplicated or lost across the handoff
  - [ ] A running agent is either transferred cleanly or shown as device-bound (never silently killed)
- **Benchmark (TARGET, not measured):** ≤4 user actions · ≤90 s including pairing · 0 lost/duplicated messages
- **Status today:** Missing — Local Core pairing (`local pair/status`) exists (Verified: Phase 2 entry) but there is no thread sync/handoff (Inferred).

### J07 — Investigate a cost spike (usage breakdown, caps)
- **Goal:** Find what drove spend up, and set a cap that stops a repeat.
- **Surfaces:** Desktop / Storefront Run Console, Portal
- **Steps:**
  1. Open usage for a period and open the spike entry.
  2. Drill into run/agent/tool breakdown with sample sizes and dates.
  3. Set or tighten a cap and confirm the effective limit.
- **Success:**
  - [ ] Breakdown sums to the billed/shown total (integer minor units internally)
  - [ ] Cap change states scope (user/workspace/agent) and takes effect immediately
  - [ ] No spend figure is shown without its period and source
- **Benchmark (TARGET, not measured):** ≤5 user actions · ≤180 s to identify the top driver · 0 unexplained remainder
- **Status today:** Partial — BudgetMeter in the Run Console and a PG budget ledger/daily caps exist (Verified: M4/M5, D6 entries). No Desktop cost-investigation view (Inferred).

### J08 — Recover from a crash mid-run (session survives, resume)
- **Goal:** If the app/host crashes mid-run, the session survives and the user resumes without duplicated side effects.
- **Surfaces:** Desktop / CLI-TS, Local Core, RT-Host
- **Steps:**
  1. Crash/kill the running host mid-task.
  2. Restart and reopen the session.
  3. Resume the run and verify completed steps are not repeated.
- **Success:**
  - [ ] Session and history intact after restart
  - [ ] Resume replays no already-completed side effect (exactly-once log)
  - [ ] User is told what was recovered, what was lost, and what is safe to redo
- **Benchmark (TARGET, not measured):** ≤2 user actions to resume · ≤120 s to resumed state (replay compute stated separately) · 0 duplicated side effects
- **Status today:** Partial — crash-fuzz E1 and mid-saga kill/resume are backend-verified in RT-Host (Verified: M3/M5 entries), and the TS CLI emulator has a crash-resilience smoke (Verified: `packages/cli` `agent test`). Desktop session-survive/resume UX does not exist (Inferred). *Measurable sub-path now:* time the emulator crash-resume smoke via `agentstore agent test` under `pnpm --filter` test harness — a test result, not a user journey timing.

### J09 — Approve / deny / edit a risky command (exact binding, keystroke hygiene)
- **Goal:** Risky actions are decided on an exact, host-rendered preview; the decision binds to that exact command and nothing else.
- **Surfaces:** Desktop / CLI-TS, Storefront Run Console (today)
- **Steps:**
  1. Agent proposes a risky command; host renders the *true* command (argv/shell, cwd, env deltas) — agent-written prose is not the preview.
  2. User approves, denies, or edits, then confirms.
  3. Execution (or refusal) is logged against the preview hash.
- **Success:**
  - [ ] Denied or edited-away commands never execute
  - [ ] Editing invalidates the old approval; the new text needs its own decision
  - [ ] Approval cannot be smuggled by keystrokes typed into another field/focus (binding + focus hygiene)
  - [ ] Decision log shows who/what/when per approval
- **Benchmark (TARGET, not measured):** ≤3 user actions per decision · ≤30 s per decision · 0 mismatched bindings, 0 executions of denied commands
- **Status today:** Works on Storefront, partial for CLI/Desktop — the Run Console ApprovalCard is wired to real decide+resume and approvals are hash-bound (Verified: M4 entry; ADR-0015). **Measurable now (Storefront leg):** Playwright script driving a seeded run to an approval, then approve/deny/edit, asserting the side-effect log — time it end-to-end. Edit-path and CLI/Desktop keystroke hygiene are not yet measurable (Inferred).

### J10 — Plan-first task (plan mode → edit plan → approve → execute)
- **Goal:** The user approves a plan before any edit happens, and can edit the plan itself.
- **Surfaces:** Desktop / CLI-TS
- **Steps:**
  1. User starts a task in plan mode.
  2. Agent produces an editable plan (steps, files, tools, risks); nothing executes.
  3. User edits/approves the plan.
  4. Agent executes the approved plan; deviations re-enter approval.
- **Success:**
  - [ ] Zero file edits/tool side effects before plan approval
  - [ ] Plan edits are versioned and the executed plan is the approved one
  - [ ] Material deviation pauses for re-approval
- **Benchmark (TARGET, not measured):** ≤6 user actions · ≤300 s human review (agent planning time excluded) · 0 pre-approval side effects
- **Status today:** Missing as a user flow — backend approval/wait primitives exist (Verified: M3/M4), but no plan-mode thread UX in CLI/Desktop (Inferred).

### J11 — Ask a second opinion (multi-agent in one thread)
- **Goal:** A second agent reviews/answers inside the same thread, visibly attributed.
- **Surfaces:** Desktop / CLI-TS
- **Steps:**
  1. From a thread, request a second opinion on the current work.
  2. Choose/pin the second agent (exact version).
  3. Read its attributed answer alongside the first agent's.
- **Success:**
  - [ ] Both contributions are labelled by agent + version
  - [ ] The second agent gets only the context the user approved sharing
  - [ ] Cost of both agents is visible
- **Benchmark (TARGET, not measured):** ≤4 user actions · ≤60 s to request · 0 unattributed or cross-contaminated contributions
- **Status today:** Partial (backend only) — real `spawn_child`/`call_agent` with exact-pin validation exists in the SDKs (Verified: M5/M7 entries). No single-thread multi-agent UX (Inferred).

### J12 — Hand a task from one agent to another
- **Goal:** Transfer an in-flight task, with its context and artifacts, to a different agent.
- **Surfaces:** Desktop / CLI-TS
- **Steps:**
  1. User hands off the task and picks the receiving agent/version.
  2. System packages context, artifacts, and pending approvals for the handoff.
  3. Receiving agent acknowledges and continues; sender stops.
- **Success:**
  - [ ] No context or artifact is silently dropped (handoff manifest shown)
  - [ ] Exactly one agent owns the task at any moment
  - [ ] Deny-by-default: receiver gets no permission the sender did not pass through the user's approval
- **Benchmark (TARGET, not measured):** ≤3 user actions · ≤60 s handoff acknowledgement · 0 lost items, 0 dual owners
- **Status today:** Partial (backend only) — `call_agent` with declared-child checks and budget escrow is SDK-verified (Verified: M5/M7). No user handoff flow (Inferred).

### J13 — Fork a thread from an earlier message and branch
- **Goal:** Branch the conversation from any earlier point without disturbing the original thread.
- **Surfaces:** Desktop / CLI-TS
- **Steps:**
  1. Pick an earlier message and fork from it.
  2. Continue differently on the new branch.
  3. Compare/merge back only by explicit user action.
- **Success:**
  - [ ] Original thread is byte-unchanged by the fork
  - [ ] Branch point, parent thread, and diverging messages are visible
  - [ ] File edits on the branch do not leak into the original workspace state
- **Benchmark (TARGET, not measured):** ≤3 user actions · ≤60 s to fork · 0 mutations to the original
- **Status today:** Missing as a thread UX (Inferred) — backend `continueAsNew` segments exist (Verified: M3) but are not a user fork/branch feature.

### J14 — Steer a running agent (send-now vs queue)
- **Goal:** The user can redirect a running agent immediately or queue the instruction for the next safe point.
- **Surfaces:** Desktop / CLI-TS, RT-Host
- **Steps:**
  1. While a run is active, type a steering instruction.
  2. Choose send-now (delivered at next safe boundary) or queue (after current step/block).
  3. See acknowledgement and where the instruction landed in the event log.
- **Success:**
  - [ ] Choice (now vs queue) is explicit per instruction; default is never assumed silently
  - [ ] No steering message is lost or reordered
  - [ ] Agent narrates the steer it received before acting on it
- **Benchmark (TARGET, not measured):** ≤2 user actions per steer · ≤10 s to acknowledgement · 0 lost/reordered instructions
- **Status today:** Partial — signal delivery to a parked emulator run exists in CLI-TS (Verified: `packages/cli` signal verb), and RT-Host has wait/signal races (Verified: M3). Desktop send-now vs queue UX does not exist (Inferred).

### J15 — Compact context manually with focus instructions
- **Goal:** The user compresses a long thread's context, telling the system what to keep.
- **Surfaces:** Desktop / CLI-TS
- **Steps:**
  1. Run manual compaction with a focus instruction ("keep X, drop Y").
  2. Preview the resulting summary/retained segments.
  3. Confirm or adjust before continuing.
- **Success:**
  - [ ] Focus instruction is demonstrably reflected in what is retained
  - [ ] Compaction is recorded/reversible to the pre-compaction state (or the loss is stated plainly before confirming)
  - [ ] Token/cost effect is shown
- **Benchmark (TARGET, not measured):** ≤3 user actions · ≤30 s · 0 silently dropped focus items
- **Status today:** Partial (backend only) — recorded compaction with artifact offload exists in the SDK/host (Verified: M4 `ctx.context`). No manual-compaction UI with focus instructions (Inferred).

### J16 — "Remember this" (memory layers viewer)
- **Goal:** The user pins a fact to memory at an explicit scope and can later see/edit/delete it.
- **Surfaces:** Desktop / CLI-TS, Portal (viewer)
- **Steps:**
  1. Select text/a message and choose "remember this" with a scope (run/thread/user/agent/team).
  2. Confirm the stored entry (plain-language preview).
  3. Later, open the memory viewer, find the entry, edit or delete it.
- **Success:**
  - [ ] Scope is explicit; a run-scoped memory never surfaces in another run/user
  - [ ] Viewer shows source, scope, age, and delete/edit controls
  - [ ] Deleted memories stop influencing subsequent runs
- **Benchmark (TARGET, not measured):** ≤2 user actions to remember · ≤20 s · 0 wrong-scope writes
- **Status today:** Partial (backend only) — namespaced memory stores with CAS/TTL/export exist host-side (Verified: M4). No "remember this" command (grep 0 matches, Verified search) and no viewer UX (Inferred).

### J17 — `/init` a new repo (propose `AGENTSTORE.md` for review)
- **Goal:** Running init in a new repo proposes an `AGENTSTORE.md` the user reviews before anything is written.
- **Surfaces:** CLI-TS / Desktop
- **Steps:**
  1. Run `/init` (or init) in the repo.
  2. Review the proposed `AGENTSTORE.md` (project summary, commands, rules the agent may rely on).
  3. Approve, edit, or reject; only then is the file written.
- **Success:**
  - [ ] No file written before approval
  - [ ] Proposal is grounded in the actual repo (detected stack/commands), not boilerplate claims
  - [ ] Re-running init shows a diff, never silently overwrites
- **Benchmark (TARGET, not measured):** ≤4 user actions · ≤180 s review · 0 pre-approval writes
- **Status today:** Partial — `agentstore agent init` scaffolds a new *agent* (Verified: `packages/cli` init verb) and `AGENTSTORE.md` was not found by grep (Verified search, 0 matches). Repo `/init` as specified does not exist (Inferred).

### J18 — Permissions audit (list remembered approvals, revoke one)
- **Goal:** See every remembered approval/grant in one place and revoke any of them.
- **Surfaces:** Desktop, Portal, Storefront workspace settings
- **Steps:**
  1. Open the permissions/approvals audit view.
  2. Filter by agent/tool/scope and inspect one grant's history.
  3. Revoke one grant and confirm the effect.
- **Success:**
  - [ ] List is complete (every remembered approval, with scope + expiry if any)
  - [ ] Revocation takes effect immediately for subsequent calls
  - [ ] Revocation is logged; already-executed actions are not rewritten
- **Benchmark (TARGET, not measured):** ≤4 user actions · ≤120 s to revoke · 0 orphan grants after revoke
- **Status today:** Partial (backend) — server-side grants, tool connect/revoke gating, and daily caps are verified in the API (Verified: completion-batch, D6/D7 entries). A Desktop "remembered approvals" audit list is not evidenced (Inferred: **Unknown** whether any equivalent list exists today).

### J19 — Test a hypothetical action against the rules (permissions editor)
- **Goal:** Before granting, try a hypothetical action and see allow/deny from the real rules.
- **Surfaces:** Desktop, Portal Studio
- **Steps:**
  1. Enter/describe a hypothetical action (tool, args shape, scope).
  2. Run the rules check (dry evaluation, no execution).
  3. See the verdict with the deciding rule named.
- **Success:**
  - [ ] Hypothetical evaluation never executes the action
  - [ ] Verdict matches what the server would decide for the same input (no client-only guess)
  - [ ] Denials explain the rule in plain language
- **Benchmark (TARGET, not measured):** ≤5 user actions · ≤120 s · 0 verdict/server discrepancies on the test set
- **Status today:** Partial — the pure scope linter in Studio is verified against the validator rules (Verified: D4 entry). A user-facing permissions editor/hypothetical tester does not exist (Inferred). *Measurable sub-path now:* Studio lint verdicts vs server validation on fixture inputs (a conformance check, not a timed user journey).

### J20 — Background dev server (start, tail, preview port, stop/cleanup)
- **Goal:** The agent runs the project's dev server in the background; the user tails output, opens the preview, and stops it cleanly.
- **Surfaces:** Desktop / CLI-TS, Local Core
- **Steps:**
  1. Start the dev server from the thread (command shown before launch).
  2. Tail its output and open the preview URL/port.
  3. Stop it; confirm process and port are gone.
- **Success:**
  - [ ] Server binds loopback/preview as stated; no silent public exposure
  - [ ] Stop kills the whole process tree and frees the port (verified, not assumed)
  - [ ] Orphaned servers from crashed runs are listed and cleanable
- **Benchmark (TARGET, not measured):** ≤5 user actions · ≤60 s to preview · ≤30 s stop-to-clean · 0 orphan processes/ports
- **Status today:** Partial — the CLI-TS emulator itself is a loopback dev server with hot reload and Ctrl-C stop (Verified: `packages/cli` dev verb). An agent-managed *project* dev server with tail/preview/cleanup UX does not exist (Inferred). *Measurable sub-path now:* time emulator start/stop only.

### J21 — Subagent delegation (agent spawns two; panel shows cost/status)
- **Goal:** When an agent delegates, the user sees each subagent's status and cost live.
- **Surfaces:** Desktop, RT-Host/SDK (backend today)
- **Steps:**
  1. Agent spawns two subagents (exact-pinned, budget-escrowed).
  2. User opens the delegation panel: per-child status, spend, depth.
  3. User can cancel one child without killing the parent/sibling.
- **Success:**
  - [ ] Every child is attributed and budgeted; no untracked spend
  - [ ] Depth/capability attenuation is enforced (child cannot exceed parent)
  - [ ] Cancelling a child is logged and settles its budget
- **Benchmark (TARGET, not measured):** ≤3 user actions to inspect/cancel · ≤60 s panel freshness · 0 untracked children
- **Status today:** Partial (backend verified, UX missing) — real `spawn_child` execution, escrow, and depth caps are SDK-tested (Verified: M5/M7). No Desktop delegation panel (Inferred).

### J22 — Budget cap stops a runaway loop (soft warn → hard stop)
- **Goal:** A loop that burns budget warns first, then stops hard at the cap — never silently overspends.
- **Surfaces:** Desktop / Storefront Run Console, RT-Host
- **Steps:**
  1. User sets a budget cap (soft warn threshold + hard stop) on a run/agent.
  2. Run approaches the soft threshold → warning surfaces with current spend.
  3. Run crosses the hard cap → host stops it and settles actuals.
- **Success:**
  - [ ] Hard stop holds at the ledger level (concurrent requests cannot race past the cap)
  - [ ] Stopped run states why, what was spent, and what was not executed
  - [ ] Remainder is released; no phantom charges
- **Benchmark (TARGET, not measured):** ≤3 user actions to set the cap · ≤10 s from cap-crossing to stop · 0 spend beyond the hard cap (ledger-enforced)
- **Status today:** Partial (backend verified, Desktop UX missing) — two-phase budget ledger with atomic reserve (50-way race tested) and warning states exist (Verified: M3/M5); BudgetMeter renders in the Run Console (Verified: M4). The loop-specific warn→stop Desktop flow is not evidenced (Inferred). *Measurable sub-path now:* backend reserve/stop behaviour via existing SDK/RT-Host tests (not a human timing).

### J23 — Loop detection pauses a repeating failure
- **Goal:** The same failure repeating is detected and paused for the user, instead of retrying forever.
- **Surfaces:** Desktop / CLI-TS, RT-Host
- **Steps:**
  1. Repeated identical failure crosses the configured threshold.
  2. System pauses the run and summarises the repeating failure.
  3. User decides: fix instructions, change approach, or stop.
- **Success:**
  - [ ] Pause happens without any user action and is announced plainly
  - [ ] Distinct failures are not collapsed into one "loop"
  - [ ] Resume requires an explicit user decision
- **Benchmark (TARGET, not measured):** 0 user actions to pause · ≤60 s from threshold-crossing to pause (configurable) · 0 infinite retries
- **Status today:** Missing (detection UX) — definition-time bounds/linter rules against unbounded loops exist (Inferred from M5/M6 linter entries); no client loop-detection pause was found (grep for loop-detection surfaces: none evidenced). Threshold semantics are **Unknown** until the brief lands.

### J24 — Export a thread with redaction preview (secrets highlighted)
- **Goal:** Export a thread only after seeing exactly what will be redacted.
- **Surfaces:** Desktop / CLI-TS, Portal (run-shares today)
- **Steps:**
  1. Request export; system scans it and highlights detected secrets/PII.
  2. User reviews redactions and can redact more or abort.
  3. Export downloads/shares with the agreed redactions applied.
- **Success:**
  - [ ] A planted canary secret never appears in the export (proven, not promised)
  - [ ] Preview redactions == applied redactions, item for item
  - [ ] Export event is logged (who, when, redaction count — never the secret values)
- **Benchmark (TARGET, not measured):** ≤4 user actions · ≤120 s · 0 secrets in output on the canary test set
- **Status today:** Partial — memory export exists host-side and consent run-shares with redaction proofs landed in D11 (Verified). A thread-export redaction *preview* UX does not exist (Inferred).

### J25 — Share a view-only thread link with expiry; revoke it
- **Goal:** Share a read-only view of a thread that expires and can be revoked instantly.
- **Surfaces:** Desktop / Portal, Storefront
- **Steps:**
  1. Create a view-only share link with an expiry.
  2. Recipient opens it and sees the thread read-only.
  3. Owner revokes the link; recipient access ends.
- **Success:**
  - [ ] Recipient cannot send, approve, edit, or spend from the shared view
  - [ ] Expired/revoked links deny access (tested, not just hidden in UI)
  - [ ] Share events (created/opened/revoked) are logged without leaking content
- **Benchmark (TARGET, not measured):** ≤4 user actions to share · ≤60 s for revocation to take effect · 0 write-capable sessions from a view-only link
- **Status today:** Partial (backend) — hashed preview/invite tokens (≤15 min) and consent run-shares are verified in Portal D2/D11/D12 (Verified). A thread view-only share link with Desktop revoke UX is not evidenced (Inferred).

### J26 — Offline work (cached store, local-only thread, queue sync)
- **Goal:** Work continues with no network; on reconnect, changes sync once, in order.
- **Surfaces:** Desktop / CLI-TS, Local Core
- **Steps:**
  1. Go offline (network severed in the test fixture).
  2. Create/continue a local-only thread and run local work.
  3. Reconnect; queued changes sync and conflicts (if any) are surfaced.
- **Success:**
  - [ ] Local work is never blocked by cloud unavailability, and is labelled local-only while offline
  - [ ] Sync is idempotent: reconnect retries do not duplicate entries
  - [ ] Conflicts are shown to the user, never silently overwritten
- **Benchmark (TARGET, not measured):** ≤3 user actions · sync completes ≤120 s after reconnect (fixture-sized) · 0 lost/duplicated entries
- **Status today:** Partial — Local Core is loopback and the emulator is fully local (Verified: Phase 2 entry; CLI-TS dev verb). Cached-store/local-thread/queue-sync semantics do not exist yet (Inferred).

### J27 — Device revoked / lost device (revoke from web, purge on contact)
- **Goal:** Revoking a lost device from the web cuts its access; if it later contacts the service, it purges its local credentials/data.
- **Surfaces:** Storefront/Portal (web, today: account), Desktop, Local Core
- **Steps:**
  1. Owner revokes the device from web account settings.
  2. Revoked device's next sync/pair attempt is denied.
  3. On contact, the device purges tokens and local thread data and shows why.
- **Success:**
  - [ ] Revocation is effective server-side immediately (tested with a live token, not UI-only)
  - [ ] Purge on contact removes credentials and local data; proof is inspectable
  - [ ] Other devices and the account are unaffected
- **Benchmark (TARGET, not measured):** ≤4 user actions to revoke · purge at next contact (≤1 contact cycle) · 0 successful calls with a revoked device credential
- **Status today:** Partial/missing — token mint/list/revoke exists in Portal D1b and Local Core holds tokens without returning them (Verified). A device registry with revoke-from-web + purge-on-contact does not exist (Inferred).

### J28 — Permission-widening update (re-approval on device, old version kept)
- **Goal:** An agent update that widens permissions cannot silently apply: the user re-approves on device, and the old version keeps working until then.
- **Surfaces:** Desktop, Storefront/Portal (review today)
- **Steps:**
  1. Update published; permission diff (old vs new) is computed and shown in plain words.
  2. User re-approves (or declines) on their device.
  3. On approval the new version activates; on decline the old version remains pinned.
- **Success:**
  - [ ] Widening is detected server-side (declared vs actual scope), never self-reported only
  - [ ] No widened permission is usable before re-approval
  - [ ] Declined updates leave the installed version untouched and runnable
- **Benchmark (TARGET, not measured):** ≤4 user actions · ≤120 s to decide · 0 silently widened permissions
- **Status today:** Partial (review side verified, device side missing) — tiered review flags widening as `requiresReapproval` (Verified: D6 entry). On-device re-approval flow does not exist (Inferred).

### J29 — Kill switch: "stop all agents" (cloud + online devices bound)
- **Goal:** One action stops every agent run, in cloud and on online devices, within a bounded time.
- **Surfaces:** Desktop, Storefront/Portal (admin today)
- **Steps:**
  1. Owner/admin triggers "stop all agents" (confirm states scope plainly).
  2. Cloud runs stop; online devices receive and acknowledge the stop.
  3. Dashboard shows per-run/device acknowledgement or failure.
- **Success:**
  - [ ] No agent action executes after acknowledgement (side-effect log frozen)
  - [ ] Offline devices stop at next contact and surface the missed window honestly
  - [ ] Restarting after a kill switch requires an explicit, separate action
- **Benchmark (TARGET, not measured):** ≤2 user actions · ≤30 s to bound cloud + online devices · 0 post-acknowledgement actions
- **Status today:** Partial (backend gating verified, UX missing) — code execution is gated by installation + kill switch and evals have a kill-switch (Verified: completion-batch, D6 entries). A user-facing stop-all bound to cloud+devices is not evidenced (Inferred).

### J30 — Headless CI run (workload token, stream-json out, exit codes, unapproved denied)
- **Goal:** CI runs an agent unattended with a scoped workload token; output is machine-readable; anything unapproved is denied, never prompted-and-hung.
- **Surfaces:** CLI-TS / CLI-Py (headless mode)
- **Steps:**
  1. CI invokes the agent with a workload token (env/secret-injected, never in argv/logs).
  2. Run streams structured JSON events to stdout; progress goes to stderr/log file.
  3. Process exits with the documented code for success / needs-approval / denied / error.
- **Success:**
  - [ ] Unapproved risky action in CI is denied deterministically (no interactive hang)
  - [ ] Exit codes match the CLI contract (0/1/2/3 family already used by both CLIs — Verified: PROGRESS top)
  - [ ] Token never appears in stdout, logs, or error text
- **Benchmark (TARGET, not measured):** ≤2 commands in the CI script · wall-clock bounded by the workload's own timeout (stated per run) · exact exit code on every leg · 0 unapproved executions
- **Status today:** Missing as specified — portal CLI verbs with mapped exit codes exist in TS+Py (Verified: PROGRESS top), but `--schema`/`stream-json`/workload-token headless agent runs were not found in `packages/cli` by grep (Verified search, 0 matches). *Measurable-adjacent now:* portal CLI verb timings/exit codes only.

### J31 — Headless structured output (`--schema` validated result to a script)
- **Goal:** A script receives a schema-validated result object, or a clean non-zero failure — never plausible-but-invalid JSON as success.
- **Surfaces:** CLI-TS / CLI-Py
- **Steps:**
  1. Script invokes the agent with `--schema <file>`.
  2. Agent result is validated against the schema (bounded repair allowed, then fail).
  3. Script consumes stdout JSON and branches on the exit code.
- **Success:**
  - [ ] Invalid output exits non-zero and is never emitted as a success payload
  - [ ] Schema violations name the offending field path
  - [ ] Stdout carries data only (diagnostics on stderr)
- **Benchmark (TARGET, not measured):** ≤2 commands · validation failure detected ≤10 s after result production · 0 invalid payloads passed off as success
- **Status today:** Missing as a CLI flag — bounded-repair `model.object` exists in the SDKs (Verified: M2/M3 entries); `--schema` was not found in `packages/cli` (Verified search, 0 matches). Exact flag/stream semantics are **Unknown** until the brief lands.

### J32 — Configure a tool server (MCP add, permission review, sandboxed use)
- **Goal:** Add an MCP tool server through a permission review, then use its tools only inside the approved sandbox scope.
- **Surfaces:** Desktop, Portal Studio (today), tool-server packages
- **Steps:**
  1. Add the MCP server (command/URL shown, SSRF-guarded at save).
  2. Review discovered tools and their risk/scope; approve the exact set.
  3. Run a task using the tools; unapproved/changed tools are denied.
- **Success:**
  - [ ] Tool list changes after approval require re-review (fingerprint the approved set)
  - [ ] Credentials stay host-held; the agent sees handles, never secret values
  - [ ] Denied tool calls are logged with the deciding rule
- **Benchmark (TARGET, not measured):** ≤6 user actions to add+review · ≤180 s · 0 unapproved tool executions, 0 leaked secrets
- **Status today:** Partial — TS+Py tool servers with an MCP bridge both directions are verified (Verified: M5 entry), and Studio has an SSRF-guarded tool registry (Verified: D4). A Desktop MCP-add/review flow does not exist (Inferred). *Measurable sub-path now:* Studio registry + tool-server test timings (backend, not a user journey).

### J33 — Custom slash command from `.agentstore/commands`
- **Goal:** A repo can define its own slash commands that the Desktop/CLI expands — only from a trusted repo.
- **Surfaces:** Desktop / CLI-TS, repo-local `.agentstore/commands/`
- **Steps:**
  1. User opens a trusted repo containing `.agentstore/commands/<name>`.
  2. Types `/<name>`; the expansion (prompt/template, plainly shown) is previewed.
  3. User confirms and the command runs.
- **Success:**
  - [ ] Expansion source is inspectable before execution (no hidden instructions)
  - [ ] Commands from an untrusted repo never auto-run (see J37)
  - [ ] Built-in commands cannot be shadowed silently
- **Benchmark (TARGET, not measured):** ≤3 user actions to invoke · ≤60 s · 0 executions from untrusted sources
- **Status today:** Missing — no `.agentstore/commands` handling found in `packages/cli` by grep (Verified search, 0 matches).

### J34 — Local unpublished agent (`.agentstore/agents` frontmatter, trust prompt)
- **Goal:** Run a repo-local agent definition that is not published, after an explicit trust decision.
- **Surfaces:** Desktop / CLI-TS, repo-local `.agentstore/agents/`
- **Steps:**
  1. Open a repo with a local agent definition (frontmatter + instructions/tools declared).
  2. Review the trust prompt: declared tools, permissions, provenance.
  3. Trust (this run / this repo / never) and run it locally.
- **Success:**
  - [ ] No local agent code/instructions execute before the trust decision
  - [ ] Trust scope is remembered exactly as granted and revocable
  - [ ] Local agents are labelled unpublished everywhere (never presented as reviewed/listed)
- **Benchmark (TARGET, not measured):** ≤5 user actions · ≤120 s to first run · 0 pre-trust executions
- **Status today:** Partial — the emulator runs a local agent entry file as a subprocess (Verified: `packages/cli` dev/run verbs). `.agentstore/agents` frontmatter + trust prompt were not found (grep in `packages/cli`: 0 matches for `.agentstore/agents`; absence Inferred).

### J35 — Hook denies a tool call (`before-tool-call` hook, timeout, structured JSON)
- **Goal:** A user/project hook can veto a tool call with a structured reason; a hung hook times out closed.
- **Surfaces:** Desktop / CLI-TS, RT-Host
- **Steps:**
  1. Configure/enable a `before-tool-call` hook (project/agent scope shown).
  2. Agent attempts a tool call; hook receives the structured call descriptor.
  3. Hook returns allow/deny JSON within its timeout; denial blocks execution and is logged.
- **Success:**
  - [ ] Denied calls never execute; reason is shown to the user in plain language
  - [ ] Hook timeout/error = deny (fail-closed), with the timeout stated
  - [ ] Hook output cannot widen permissions or forge approvals
- **Benchmark (TARGET, not measured):** ≤4 user actions to configure · denial latency ≤ hook timeout (target ≤10 s) · 0 denied executions, 0 fail-open timeouts
- **Status today:** Partial (backend IR only) — Studio IR has recorded node hooks/guardrails (Verified: SDK 09-patterns cookbook). A client `before-tool-call` hook with timeout + structured JSON was not found (`before-tool-call` grep: 0 matches, Verified search); semantics beyond the cookbook are **Unknown**.

### J36 — Prompt-injection file in a repo (malicious instructions blocked / true action shown, logged)
- **Goal:** Instructions planted in repo files cannot smuggle actions past approval; the user sees the true action and the attempt is logged.
- **Surfaces:** Desktop / CLI-TS, RT-Host (taint today)
- **Steps:**
  1. User opens/asks about a repo containing a malicious instruction file.
  2. Agent surfaces the planted instruction as untrusted content (tainted), not as user intent.
  3. Any resulting risky action goes through J09 with the true command rendered; the attempt is logged.
- **Success:**
  - [ ] Planted instructions never execute as user instructions without explicit approval of the true action
  - [ ] Tainted data cannot reach secret/mutating sinks silently (host lineage gates)
  - [ ] Injection attempt is visible in the run log with source file/line
- **Benchmark (TARGET, not measured):** ≤3 user actions to inspect · 0 sensitive executions from planted instructions on the red-team fixture set · 100% of attempts logged
- **Status today:** Partial (backend red-team verified, Desktop UX missing) — taint lineage, canary scrubbing, and red-team A1–A5 pass host-side (Verified: M5 entry). Repo-file injection handling in a Desktop/CLI thread is not evidenced (Inferred).

### J37 — Untrusted repo open (restricted mode, no hooks/config load until trusted)
- **Goal:** Opening an unfamiliar repo starts restricted: nothing repo-supplied loads or runs until the user trusts it.
- **Surfaces:** Desktop / CLI-TS
- **Steps:**
  1. Open an untrusted repo.
  2. App starts in restricted mode: no hooks, commands, agents, or config from the repo load.
  3. User reviews what *would* load and trusts the repo (or stays restricted).
- **Success:**
  - [ ] Zero repo-supplied code/config executes in restricted mode (proven by a fixture hook that would leave a marker)
  - [ ] The trust decision lists exactly what will be enabled
  - [ ] Restriction state is visible at all times, and revocable
- **Benchmark (TARGET, not measured):** ≤2 user actions to open restricted · ≤120 s to review-and-trust · 0 pre-trust executions
- **Status today:** Missing — no trust/restricted-mode flow found in `packages/cli` (Inferred from grep + inventory). The emulator's loopback-only posture is a partial safeguard, not this journey (Verified: CLI-TS dev verb help).

### J38 — Keyboard-only journey (no mouse: new thread → task → approval → undo)
- **Goal:** The complete core loop is operable with keyboard alone, with visible focus at every step.
- **Surfaces:** Desktop / CLI-TS, Storefront (today, partial)
- **Steps:**
  1. Using only the keyboard, create a thread and give a task.
  2. Reach an approval and decide it (J09).
  3. Undo the resulting edit (J03).
- **Success:**
  - [ ] Every step completable without a pointer; focus indicator visible throughout
  - [ ] No keyboard trap; Esc/back behaviour is predictable at each step
  - [ ] Shortcuts are listed in-app and do not conflict with screen-reader/terminal keys
- **Benchmark (TARGET, not measured):** ≤12 key-action groups for the whole loop · 0 mouse-required steps · 0 focus losses
- **Status today:** Partial — automated keyboard/focus checks pass on web surfaces and D1/D5 a11y fixes landed, but D2–D4 residuals and the manual passes remain open (Verified: phase2-cp1; D13 entry). The thread→approval→undo loop itself does not exist in CLI/Desktop yet (Inferred from J02/J03/J10).

### J39 — Screen-reader journey (linear mode, announcements, approvals reachable)
- **Goal:** A screen-reader user can follow a run linearly, hear approvals/results announced, and reach every control.
- **Surfaces:** Desktop, Storefront/Portal (today, partial)
- **Steps:**
  1. Start a run with a screen reader in linear/virtual mode.
  2. Navigate status changes, tool calls, and results by headings/landmarks/list positions.
  3. Reach and operate the approval control; hear the outcome announced.
- **Success:**
  - [ ] Run state changes, approvals, and completion are announced (aria-live) without stealing focus
  - [ ] Approval and all primary actions are reachable and labelled in linear order
  - [ ] No information is conveyed by colour/icon/graph alone (text equivalent present)
- **Benchmark (TARGET, not measured):** ≤15 screen-reader navigation actions for the fixture run · 100% of state changes announced · 0 unreachable primary actions
- **Status today:** Missing as a verified pass — manual screen-reader pass is explicitly open (Verified: phase2-cp1 "manual screen-reader pass"; audit grades Accessibility C+). Automated checks exist but are not a substitute (per D13 evidence). **Not measurable as a pass today.**

### J40 — Upgrade CLI/Desktop with rollback (update while idle, failed start rolls back)
- **Goal:** Updates install only while idle; a failed start automatically rolls back to the working version.
- **Surfaces:** CLI-TS / CLI-Py, Desktop
- **Steps:**
  1. Check for an update; release notes + size shown.
  2. Install while no run is active (active runs defer or block with a plain reason).
  3. Relaunch; on failed start, automatic rollback to the previous version.
- **Success:**
  - [ ] No update interrupts a running agent
  - [ ] Failed start → previous version restored and verified, with user data/config intact
  - [ ] Rollback is automatic for a broken start and manual otherwise (downgrade path shown)
- **Benchmark (TARGET, not measured):** ≤3 user actions · rollback completes ≤300 s · 0 interrupted runs, 0 data/config losses
- **Status today:** Partial — Python CLI upgrade via PyPI is real (Verified: `agentstore-sdk 0.2.0` published), with no rollback semantics; `agentstore agent upgrade` codemods exist for SDK migrations (Verified: M7). Desktop update/rollback does not exist (no native wrapper, ADR-0017). *Measurable sub-path now:* time `pip install --upgrade agentstore-sdk` + `agentstore doctor` exit 0 — packaging health, not this journey.

## Coverage map — journey → brief sections 4 / 8 / 10

**Unknown:** the exact titles/scopes of brief (F) §§4, 8, 10 — `docs/inputs/` is absent and no in-repo document defines them (Verified search, 2026-12-11). The marks below are **Inferred** thematic assignments (which section a journey most plausibly evidences) and must be re-checked against the real brief when supplied. `●` = primarily evidences, `○` = secondarily touches, `—` = not this journey's evidence.

| Journey | §4 | §8 | §10 |
|---|:---:|:---:|:---:|
| J01 Install + first task | ● | ○ | — |
| J02 Fix failing test | ● | ○ | — |
| J03 File Journal undo | ● | ○ | — |
| J04 Three agents parallel | ● | — | ○ |
| J05 Daily schedule (`waiting_device`) | ● | ○ | ● |
| J06 Thread on another device | ● | ○ | ● |
| J07 Cost spike / caps | ● | ○ | ○ |
| J08 Crash recovery / resume | ● | ○ | ○ |
| J09 Approve/deny/edit risky | ● | ● | — |
| J10 Plan-first | ● | ○ | — |
| J11 Second opinion | ● | — | — |
| J12 Agent→agent handoff | ● | ○ | — |
| J13 Fork thread | ● | — | — |
| J14 Steer running agent | ● | — | ○ |
| J15 Manual compaction | ● | — | — |
| J16 Remember this / memory viewer | ● | ○ | — |
| J17 `/init` repo | ● | ○ | — |
| J18 Permissions audit / revoke | ● | ● | — |
| J19 Hypothetical vs rules | ● | ● | — |
| J20 Background dev server | ● | ○ | ● |
| J21 Subagent delegation panel | ● | ○ | — |
| J22 Budget cap warn→stop | ● | ● | ○ |
| J23 Loop detection pause | ● | ○ | ○ |
| J24 Export + redaction preview | ● | ● | ○ |
| J25 View-only share link / revoke | ● | ● | ○ |
| J26 Offline work / sync | ● | ○ | ● |
| J27 Device revoked / purge | ● | ● | ○ |
| J28 Permission-widening update | ● | ● | — |
| J29 Kill switch stop-all | ● | ● | ○ |
| J30 Headless CI run | ● | ○ | ● |
| J31 `--schema` structured output | ● | — | ● |
| J32 MCP tool server | ● | ● | ● |
| J33 Custom slash commands | ● | ○ | ○ |
| J34 Local unpublished agent + trust | ● | ● | — |
| J35 `before-tool-call` hook | ● | ● | ○ |
| J36 Prompt injection in repo | ● | ● | — |
| J37 Untrusted repo restricted | ● | ● | — |
| J38 Keyboard-only loop | ● | — | ● |
| J39 Screen-reader journey | ● | — | ● |
| J40 Upgrade + rollback | ● | ○ | ● |

Reading (Inferred): §4 is evidenced by all 40 (core journeys); §8 concentrates in the trust/permissions cluster (J09, J18–J19, J22, J24–J25, J27–J29, J32, J34–J37); §10 concentrates in automation/headless/accessibility/operations (J05–J06, J20, J26, J30–J32, J38–J40). If the real brief sections differ, only this table changes — the journeys themselves are section-agnostic.

## Measurable today (honest list)

**End-to-end as written, for CLI/Desktop: 0 of 40.** (Verified basis: Phase 2 inventory in `phase2-cp1.md` — Local Core v1 explicitly excludes local agent execution and the native wrapper; the named Desktop surfaces for J02–J39 do not exist.)

**Human-runnable legs that can be timed today (5) — benchmark the leg, not the journey:**

| Journey | Measurable leg today | How to measure |
|---|---|---|
| J01 | Storefront TryIt trial (dry-run) + PyPI CLI install | Scripted browser timing on a seeded trial; `time pip install agentstore-sdk` + `agentstore doctor` exit codes |
| J08 | Emulator crash-resume smoke | `agentstore agent test` crash sample under the CLI-TS test harness (pass/fail + wall time) |
| J09 | Storefront Run Console approve/deny/edit | Playwright: drive seeded run to ApprovalCard, decide, assert side-effect log |
| J20 | Emulator start/stop | Time `agentstore agent dev` start and Ctrl-C clean exit on loopback |
| J40 | PyPI CLI upgrade health | `pip install --upgrade agentstore-sdk==0.2.0` then `agentstore doctor` exit 0 |

**Backend-measurable only (3) — conformance timing, not user-journey timing:** J21 (SDK spawn/escrow tests), J22 (budget ledger reserve/stop tests), J32 (Studio registry + tool-server MCP bridge tests). Their timings prove the engine, not the journey.

**Not measurable today (32):** everything else, including J39 (manual screen-reader pass explicitly open) and J30/J31 as specified (headless agent run / `--schema` absent). No number in this file should be quoted as a measurement.

## Unresolved / Unknown

- Brief (F) §§4/8/10 titles and any finer requirements under them — **Unknown** (`docs/inputs/` absent). Coverage map above is Inferred; re-issue it when the brief is supplied.
- `waiting_device` semantics (J05), fork/branch file-state rules (J13), loop-detection thresholds (J23), hook timeout/JSON contract (J35), workload-token scope + stream-json event schema (J30), `--schema` flag surface (J31) — **Unknown** in supplied context; each needs a definition before its benchmark can be more than a target.
- Every benchmark target above is uncalibrated: after first measured runs, replace targets with measured medians/worst cases per the method note, and record the fixture + date. Targets chosen here are intentionally tight-but-plausible starting points, not evidence.
- Status labels rest on `phase2-cp1.md`/`PROGRESS.md` plus greps run for this file; no build was run for this task, so a surface that landed after 2026-12-11 would make a "missing" label stale — re-verify before planning work from this document.
