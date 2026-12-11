# Shared session model — AgentStore clients (Brief F §4, v1 spec)

> Status: v1 spec + tranche-1 mapping (2026-12-11). "Today" = verified in code at commit `dcf003c` unless labelled target. Companion: `docs/clients/FEATURE-MATRIX.md` (per-feature status), ADR-0018 (program decisions).

## Constants (define once, rename everywhere)

| Constant | Value |
|---|---|
| `COMMAND` | `agentstore` |
| `DESKTOP_NAME` | `AgentStore Desktop` |
| `HOSTD_NAME` | `hostd` (today: embedded harness engine in `packages/cli` + companion daemon `services/local-core`) |
| `PROJECT_INSTRUCTIONS` | `AGENTSTORE.md` |
| `TRUST_FILE` | `.agentstore/trust.json` (project-local, git-ignored) |
| `HOME_DIR` | `$AGENTSTORE_HOME` or `~/.agentstore` |

## Entities

| Entity | Definition | Today |
|---|---|---|
| **Session / Thread** | Container of messages + runs for one job; pinned project, agent(s), location, mode; auto-title editable | **Partial.** No Thread entity yet (cloud C-1 unbuilt). Harness v1: in-process session = one Emulator run context per task; persistence/resume is tranche 2. Web Run Console views cloud runs, not threads. |
| **Run (turn)** | One unit of agent work started by a person message; durable history, timers, signals | **Done (engine).** Runtime-host history store + coordinator; cloud runs via API; emulator runs locally. |
| **Project** | Chosen folder with grants/instructions/history; device-scoped id + git remote fingerprint | **Partial.** Local Core scans agent dirs; harness v1 uses cwd + `.agentstore/trust.json`. Fingerprint/registry = target. |
| **Device** | Registered install (Desktop/CLI/IDE host) with keys + trust state | **Missing** (C-2). Local Core pairing token is the v1 stand-in. |
| **Grant** | Scoped permission (agent × project × level) with origin (who/when/how long) | **Partial.** Cloud permission kernel + approvals exist; local grants taxonomy (C-4 scopes) target. |
| **Approval** | Hash-bound decision over exact action (ADR-0015): tool, args, cwd, profile, paths | **Done (binding).** Host-rendered preview + hash-bound resume in runtime; CLI harness surfaces exact text. |
| **File Journal entry** | Before/after snapshot per agent write, grouped by run/step | **Missing** (L2). Undo = target; v1 says so honestly. |
| **Egress ledger entry** | What left the device: time, category, size, content classes, run/agent, secret-scan result | **Missing locally** (cloud audit exists). `agentstore privacy` = target. |

## State model (target; v1 subset marked)

```text
Session:  new -> active <-> waiting_approval | waiting_input
                 |            (engine)         |
                 +-> completed | failed | stopped | archived
RunView (per turn, mirrors runtime-host): queued -> running
   -> waiting_input* -> running -> completed | failed | cancelled
   (* approval/input parks; surrogate `waiting_input` per ADR-0013)
```

Tranche 1 implements: active session in CLI process, per-task runs through the Emulator, approval parks surfaced inline. Resume/fork/pin/archive/search/export = tranche 2 against a persisted session store (SQLite Local Store, P2-L2).

## Turn loop (F §4.2 → v1)

- Streaming: run events printed as they arrive (compact default; `/verbose` full JSON). ✔ v1
- Interrupt: Ctrl+C during run stops the run (fence via Emulator), state returns to prompt. ✔ v1
- Retry/loop-detection/limits: engine retries exist for transport; per-turn step/cost caps = headless `--max-steps` ✔ v1 (cost caps partial — ledger-metered cloud only).
- Two display levels: compact lines + `/verbose`. ✔ v1

## Context & compaction (F §4.3)

Today: durable history + artifact spillover in the engine; no client context meter, no compaction. Target: meter in status line, auto/manual compaction preserving plan/tasks/approvals, truncation with artifact paging. **v1 does not claim any of this** — status line shows agent/mode/location only.

## Memory & instruction layers (F §4.4)

Precedence target: managed org > user > project (`AGENTSTORE.md` + git-ignored local override) > nested > agent long-term memory (SDK memory service exists) > thread memory. Today: SDK memory service + namespaces exist cloud-side; project instructions loading, `@imports`, `/init`, layer viewer = target. Untrusted-until-trusted rule applies from v1 (trust file gates any future loading; v1 loads no project instructions).

## Modes & permission rules (F §4.5)

Target modes: `plan` (read-only → plan doc), `ask`, `edit`, `auto`, `restricted`. Rules: allow/ask/deny over {tool, command prefix/pattern, path glob, domain, tool-server tool, agent}; precedence managed > deny > ask > allow, narrower > broader; scopes managed/user/project/local/session. Every prompt explains its rule and offers the narrowest remember-scope.

Tranche 1 (honest scope): modes are **CLI-side approval policy** in the harness — `plan`/`restricted` auto-deny with notice, `ask` prompts all, `edit`/`auto` prompt all (no invented risk field). The shared rules engine + editor is L2 (P2 §7.5) with cloud parity tests; cloud kernel semantics (deny-by-default, scoped grants, hash-bound approvals) already exist server-side.

## Plan mode, task list, checkpoints (F §4.6–4.8)

Target: versioned plan doc in-thread; agent-maintained task list surviving compaction; automatic checkpoints + File Journal rewind (files/conversation/both, 3-way merge warning). Today: **missing** (no journal, no plan doc entity). Recorded in matrix; v1 `/undo` etc. print honest not-in-v1 messages. No silent git manipulation ever.

## Subagents, background tasks, steering (F §4.9–4.11)

Engine today: `spawn_child`/`agent.call` with attenuation + budgets (SDK M5), tool-server + trigger machinery cloud-side. Client panels (subagent list, background task manager with handles/tail/ports) = target. V1 harness: single-agent foreground runs; steer = stop + new task (labelled); queue/branch = target.

## Cost, quality tiers, multi-agent (F §4.12–4.14)

Cloud ledger metering exists (credits, budgets, daily caps); local-run metering C-8 target. Effort tiers: manifest capability tiers exist (`capabilityTier`); per-message picker = target. Multi-agent attribution in one thread = target (engine supports spawn; thread attribution entity missing).

## Handoff, sharing, export (F §4.15)

Today: consent run-shares (redacted) cloud-side; Local Core pairing connects device↔cloud account. Target: cross-client session continuity via hostd/sync, encrypted local export bundles, redaction-preview export (md/json/html), view-only links. V1: none claimed.

## Attention & search (F §4.16–4.17)

Today: web Run Console states + approval UIs; CLI bell = target (v1 prints notices). Local full-text session search = target (cloud search exists for catalog, not sessions).

## Security invariants carried into every surface

1. Deny by default; approvals bind exact action by hash (ADR-0015); secret values never enter the sandbox (ADR-0014).
2. Agent/tool output is untrusted text: sanitized before display (escape/control stripping), never executed as instructions.
3. Where it runs is always visible (device/cloud); what it may touch is visible before it touches it.
4. Fail closed: no sandbox capability → refuse local execution, offer cloud. No silent unsandboxed runs.
