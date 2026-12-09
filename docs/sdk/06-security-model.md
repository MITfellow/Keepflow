# SDK security model — Agent Runtime Protocol (ARP) / Runtime v2 host

- **Status:** Milestone 0 specification. **Extends, does not fork,**
  `docs/portal/09-threat-model.md` (portal threat model) and, through it,
  `docs/06-threat-model.md` + `docs/security-review.md`. Where those
  documents and this one disagree on existing platform surfaces, they win;
  this document wins for new SDK/ARP/Runtime-v2 surfaces until the platform
  documents are amended (same precedence rule as portal §0).
- **Prompt sections:** §14 (security model: §14.1 sandbox profiles,
  §14.2 capability attenuation, §14.3 taint lattice, §14.4 secret canary
  scrubbing, §14.5 linters), §24 (red-team obligations, summarised in §11;
  detail/test design in `07-test-strategy.md`). Protocol-security host rules
  restate §6.12 (normative protocol text in `03-protocol.md`).
- **Claims labelled** per FABLE: **Verified** = read in current code/docs
  in this repo; **Target** = required by this spec, not yet implemented;
  **Inferred** = follows from verified facts; **Unknown/Open** = listed in
  §12, never silently invented.

## 0. Verified platform facts this model reuses (do not re-implement weaker copies)

- **Kernel policy** (`apps/api/src/kernel/policy.ts`, Verified): pure,
  deterministic, deny-by-default. Precedence, highest first:
  1. kill switch → `deny (kill_switch_active)`
  2. no matching active grant (scope + resource pattern + risk ceiling)
     → `deny (no_matching_grant)`
  3. frozen grant diverged → `needs_approval (frozen_grant_changed)`
  4. injection flags present → `needs_approval (injection_flagged)`
  5. `alwaysRequiresApproval` or risk = high → `needs_approval`
  6. spend cap exceeded → `needs_approval (spend_cap_exceeded)`
  7. approval mode `ask_every_time`, or `ask_risky` with risk ≠ low
     → `needs_approval`
  8. otherwise → `allow (granted)`.
  Runtime v2 host **reuses this engine**; §5 adds a taint step to it
  (placement in §5.4). Approvals today bind to the **run only** — no
  step/request-hash binding exists (portal threat model §0, Verified);
  binding approvals to the exact request is a Target here (§2 T-17).
- **SSRF/egress guard** (`apps/api/src/gateway/egress.ts`, Verified):
  https-only, no embedded credentials, `localhost`/`.local` blocked,
  private/loopback/link-local/metadata addresses blocked **including
  hex-form and NAT64-embedded IPv4**, DNS-resolved checks.
  Honest limit stated in that file and in portal §5.7: DNS can change
  between check and connect (TOCTOU); production egress must pin resolved
  IPs. Gateway execution today is a stand-in using
  `assertPublicHttpsUrl` only — pinned-IP fetch (`fetchPinned` library
  exists) is **not wired into the gateway execution path yet** (Target).
- **Vault + redaction** (`apps/api/src/gateway/vault.ts`, `redact.ts`,
  Verified): AES-256-GCM envelope encryption, fresh per-secret DEK;
  `redactSecrets` (structural regex: `api_key`/`access_token`/`password`/
  `secret`/… assignments) and `redactValues` (exact known-secret values
  anywhere in text). §6 builds the ARP streaming canary redactor on these
  primitives, not beside them.
- **Sandbox runner today** (`apps/api/src/runtime/sandbox.ts` header +
  `ADR-0004`, Verified): WSL2 Ubuntu, payload runs as nobody via
  `setpriv` (never root), `unshare -m -n -p -f` (mount/PID/network
  namespaces, loopback only), env scrubbed (`env -i`), hard wall-clock
  timeout (SIGKILL after grace), 256 KiB capped output, per-run temp dir
  always removed; fails honestly as `sandbox_unavailable` if WSL2 is
  absent. ADR-0004's chosen design additionally specifies cgroups v2
  limits (CPU/memory/pids), `no_new_privs`, read-only mounts for platform
  code, and a veth to an in-distro egress policy proxy. **Gap (Verified
  by inspection):** the current runner header/code does not implement
  cgroups v2, seccomp, or a proxy veth — `unshare -n` gives *no* external
  interface at all, which is stronger for the agent process (§3).
  cgroup/seccomp are Target profile requirements, not claimed today.
- **Tenant partitioning** (README binding, Verified): ADR-0010 —
  consumer runs partition by `workspace_id`; publisher/test runs by
  `organization_id`; history-store key
  `(tenant_kind, tenant_id, run_id)`; no cross-tenant reads.

---

## 1. Assets and trust boundaries

### 1.1 Assets

| Asset | Why it matters |
|---|---|
| Host coordinator process + host OS/kernel | compromise = every run on the host |
| Host filesystem, env, credentials (DB, vault KEK, signing keys) | ambient authority the agent must never reach |
| Secrets vault contents (per-tenant credentials) | direct account takeover of connected tools |
| History store (run frames, inputs, outputs) | contains user data, PII, tool results; tampering destroys accountability |
| Other tenants' runs, data, budgets | cross-tenant reach = platform-wide breach |
| Human approvals + grant records | a forged approval silently widens authority |
| Tool Gateway / egress path | the only sanctioned route to the outside world; SSRF surface |
| Model context | whatever enters it can steer tool calls (prompt injection) |
| Budget/ledger (minor-unit integers, ADR-0009) | overspend = denial of wallet; race = theft |
| Published agent package + manifest | immutable once published; lying manifest misleads consumers |

### 1.2 Principles (carried from portal §2, restated for the SDK)

1. **Zero ambient authority.** The agent process starts with nothing:
   no network, no env secrets, no filesystem beyond read-only code and a
   wiped scratch dir, no credentials (§3).
2. **The agent is hostile; the SDK inside it is not a trust boundary.**
   Publisher code and SDK library share a process. Every frame the SDK
   emits may be forged by the code calling it, so **all enforcement is
   host-side**; SDK-side checks are ergonomics (§5.4, §7).
3. **Capability = intersection, and it only narrows** (§4).
4. **Untrusted content is labelled, never trusted by framing** (§5).
   Prompt-injection defences reduce blast radius; they never prove an
   LLM safe (README honest-guarantee posture).
5. **Secrets never transit history, logs, UI, errors, or model context**
   in plaintext (§5.5, §6, §9).
6. **Every agent action is logged host-side** with actor, action,
   target, input summary (redacted), result — visible to the run owner.

### 1.3 Trust boundaries

```
TB-9 publisher pkg ──lint/review──▶ publish gate
                                     │
TB-1 agent ⇄ SDK (same proc)   TB-2 sandbox ⇄ host coordinator (ARP stdio/UDS)
                                     │
              ┌──────────────────────┼───────────────────────┐
              ▼                      ▼                       ▼
        TB-3 Tool Gateway      TB-4 model provider     TB-5 secrets vault
              │                (host→provider only)         │
              ▼                      │                       │
        external tools/APIs          │                  host-injected
                                     ▼                  credential slots
        TB-6 history store ◀── host coordinator ──▶ TB-8 human approvals
                                     │
              TB-10 parent agent ⇄ child agent (spawned run)
              TB-7 tenant ⇄ tenant (workspace/org partitioning everywhere)
```

| ID | Boundary | Trusted side | Untrusted side |
|---|---|---|---|
| TB-1 | Agent code ↔ SDK shim (one process) | — (no boundary in-process) | publisher code (hostile by assumption) |
| TB-2 | Sandbox process ↔ host coordinator | host | everything emerging from the sandbox, incl. ARP frames |
| TB-3 | Host coordinator ↔ Tool Gateway / egress | host + gateway | tool arguments, URLs, tool *outputs* (third-party) |
| TB-4 | Host coordinator ↔ model provider | host | model output; provider sees labelled context only |
| TB-5 | Host coordinator ↔ secrets vault | host + vault | any request naming a secret not granted to this run |
| TB-6 | Host coordinator ↔ history store | host | reads (tenant-scoped); writes are host-generated facts only |
| TB-7 | Tenant ↔ tenant | — | any other tenant's data, budgets, credentials (denied) |
| TB-8 | Human approver ↔ host | host (server state) | approval *requests* crafted by agent; UI spoofing |
| TB-9 | Publisher package ↔ publish gate | host | package, manifest claims, linter-visible behaviour |
| TB-10 | Parent agent ↔ child agent | host (spawner) | child's requests; data crossing publishers |

---

## 2. STRIDE threat table (per boundary)

Notation: **S**poofing, **T**ampering, **R**epudiation, **I**nformation
disclosure, **D**enial of service, **E**levation of privilege.
"Existing" = verified platform control (§0); "Target" = required by this
spec and proved by tests in `07-test-strategy.md` before the surface ships.
20 rows, two per boundary.

| ID | Boundary | STRIDE | Threat | Controls | Residual risk |
|---|---|---|---|---|---|
| T-01 | TB-1/TB-2 | S/T | Agent forges SDK frames: fake tool results, fake approvals, forged step completion | Host accepts frames only via the ARP state machine (03); approvals are server-side state the agent cannot mint; seq/idempotency forgery rejected (03 §6.12 restated §7) | A wholly compromised SDK shim inside the sandbox is expected and harmless beyond the run: host state never derives authority from agent frames |
| T-02 | TB-1/TB-2 | D/T | Oversized, deeply nested, or flood frames crash/stall the host parser | Schema validation + depth/length/rate/memory bounds, fail-closed reject (03, §7) | Host parser bugs remain possible; fuzzing in 07 is the control, bounds cap blast radius |
| T-03 | TB-2 | E | Sandbox escape to host (namespace bypass, `setpriv` failure, `/proc`/`/sys` reach) | Existing: WSL2 VM boundary, nobody uid, mount+PID+net namespaces, host drives hidden (ADR-0004). Target: seccomp-bpf profile, `no_new_privs`, read-only code mount (§3) | **High/accepted until stronger profile:** WSL2 is not gVisor/Firecracker (ADR-0004 honest guarantee); shared Windows host in trust base (portal R1) |
| T-04 | TB-2 | D | Fork bomb, memory/CPU burn, scratch-disk fill | Existing: wall-clock SIGKILL, capped output. Target: cgroup v2 CPU/mem/PID/fd caps, /tmp quota wiped per attempt (§3) | Quota values are policy numbers to tune (portal R11); a runaway run still burns its own budget until caps trip |
| T-05 | TB-2 | I | Agent reads host files, other runs' scratch, env, or `/mnt/c` | Mount namespace hides host drives (existing); read-only code + private wiped /tmp; `env -i` (existing); nobody uid | Kernel-level escapes out of scope for this layer (runner header); per-attempt wipe is the control, verified by escape suite (07) |
| T-06 | TB-3 | E | Tool call with no grant / beyond granted scope, domain, or risk ceiling | Existing kernel: deny-by-default, scope+resource+risk matching (`policy.ts`). Target: ARP tool-call requests pass the same engine host-side, taint step added (§5.4) | Grants are only as honest as the consent screen (portal §5.2 honesty run backstop at publish) |
| T-07 | TB-3 | T/E | SSRF: tool URL param targets metadata/private addresses, redirects to private hops | Existing egress guard (§0) reused at request time; Target: pinned-IP fetch wired in, redirect caps with per-hop re-validation (portal §5.7) | Today: TOCTOU window until pinned-IP lands — **must not be claimed wired until it is**; agent process itself has no network at all (§3), so SSRF surface is only via gateway params |
| T-08 | TB-4 | I/T | Prompt injection: tainted content (ticket, email, web page) instructs model to exfiltrate or misuse tools | Taint lattice + gates (§5): tainted→high-risk/mutating ⇒ approval, sanitization step, or `deny (taint_violation)`; injection scanner flags force approval in existing kernel precedence step 4 | **Blast-radius reduction only.** A tainted→low-risk allowed action can still be steered; never claim the LLM is proven safe |
| T-09 | TB-4 | T | Model (or injected context) emits malformed/tampered tool arguments | Host re-validates every tool arg against tool schema + policy + taint label host-side; model output is data, never authority | Schema-valid malicious args within granted scope still run — approvals + audit are the backstop |
| T-10 | TB-5/TB-6 | I | Secret plaintext lands in history, logs, UI render, error payloads, or model context | Canary scrubber on every outbound/persisted frame (§6); secret-labelled values banned from those sinks (§5.5); vault envelopes at rest (existing) | Encoded/obfuscated exfil (base64, char-split) evades substring canaries — taint/egress gates, not the scrubber, are the backstop (§6.4) |
| T-11 | TB-5 | E | `ctx.secrets.get(name)` for a secret outside this run's grants | Host-side grant check per get; default pattern is host-side injection into declared credential slots, agent never sees plaintext (§9) | A granted secret read by hostile code is usable by that code within the run — least-privilege grants + audit bound it |
| T-12 | TB-6 | I | Cross-tenant history read (missing/wrong tenant key) | Key `(tenant_kind, tenant_id, run_id)` (ADR-0010); server-resolved identity; tenant check on every read; 404-not-403 cross-tenant (portal §1.4) | A missed check on one new read path is the realistic failure — generated cross-tenant suite per endpoint (07) |
| T-13 | TB-6 | R/T | History rewritten to hide actions or fabricate outcomes | Append-only hash-chained frames (platform audit pattern); writes generated only by host coordinator, never by agent frames verbatim | Hash chain detects tampering only with a verification job — portal §5.9 verify-integrity job is Target; do not claim verification exists today |
| T-14 | TB-7 | E/I | Tenant A reaches tenant B's runs/data/credentials via guessed ids | Unguessable ids **and** explicit tenant checks (ids never authorise); RLS GUC pattern continues (README) | Same missed-check residual as T-12 |
| T-15 | TB-7 | D | Noisy tenant / fan-out starves others | Per-tenant concurrency + quota caps (§10); per-run caps existing | Cap values need tuning against real load (Unknown until measured) |
| T-16 | TB-8 | S/E | Agent self-approves, or forges an approval response frame | Approvals live in host server state bound to the run; agent frames can only *request* (§7); no agent frame transitions approval state | Compromised approver session is a portal-surface problem (portal §3.1/§5.6 controls carry over) |
| T-17 | TB-8 | T | Approval granted for action X, agent then runs altered params Y (swap after approval) | Target: approval bound to hash of (tool, args, grant snapshot) — kernel already has frozen-grant divergence ⇒ re-approval (step 3, existing); extend binding to request hash | **Known gap:** approvals bind to run only today (portal §0). Until request-hash binding ships and is tested, T-17 is mitigated, not closed |
| T-18 | TB-9 | E/T | Package passes linters/review but behaviour ≠ declaration at runtime | Linters (§8) + publish gate; kernel enforces grants at runtime regardless (existing `policy.ts`); portal honesty-run pattern (§5.2) as submission gate | Trigger-only-under-specific-inputs dishonesty can evade finite fixtures (portal R7) — "passed checks", never "proven honest" |
| T-19 | TB-10 | E | Child agent escalates beyond parent's capabilities (wider domains, tools, budgets) | Attenuation formula enforced host-side at spawn (§4); child capability set computed by host, never accepted from parent frame | Attenuation bugs widen authority silently — property test: child set ⊆ parent set for random trees (07) |
| T-20 | TB-10 | D/I | 50-branch budget race (§24.2) overspends; or child exfiltrates parent/caller data cross-publisher | Atomic budget reservation before dispatch (§10); cross-publisher `agent.call` needs its own grant + composable checks (§10) | Non-atomic check-then-spawn anywhere reopens the race — architecture test forbids spawn paths without reservation (07) |

**Carried residuals** (portal §7, unchanged by this document): host-dependent
sandbox strength (R1), no independent audit yet (R2), insider collusion
(R4), judge manipulation (R5). This document adds no new claim over them.

---

## 3. Zero-ambient-authority sandbox profiles (§14.1)

### 3.1 Normative properties (all profiles)

The agent process — SDK shim included — has **zero ambient authority**:

- **Network: 0 outbound.** `AF_INET`/`AF_INET6` are blocked in the
  sandbox (no external interface; loopback bring-up inside the net
  namespace is not egress). The only channels are the ARP transport
  itself: stdio and/or a Unix-domain socket between sandbox and host
  coordinator. All external access goes host-side through the Tool
  Gateway / egress guard (§0). *Target mechanism:* seccomp-bpf profile
  denying `socket(AF_INET/6, …)`/`connect` to inet, or net-namespace
  construction with no route out — profile must prove 0-outbound by test
  (07), whichever mechanism a given profile uses.
- **Filesystem:** agent code mounted **read-only**; one writable,
  quota-capped ephemeral `/tmp` per attempt, **wiped between attempts**.
  ⚠️ `/tmp` is **non-durable**: nothing written there survives the
  attempt. Durable state belongs in host-mediated memory/artifacts
  (04), never in the sandbox filesystem. Authors must be told this in
  plain language in SDK docs/errors.
- **Resources:** cgroup v2 caps on CPU, memory, PIDs, and open fds per
  attempt; hard wall-clock timeout with SIGKILL; capped stdout/stderr
  capture (existing 256 KiB today).
- **Syscalls/privileges:** `no_new_privs`, dedicated unprivileged uid
  (nobody today), dropped capabilities, seccomp-bpf allowlist profile
  (Target). No host env, no host credentials, `env -i` allowlist only.
- **Lifecycle:** fresh sandbox per attempt where the profile supports
  it; daemonised children die with the parent (PID namespace, existing).

### 3.2 Profile levels

| Profile | Where | Isolation today/target | Guarantee that may be claimed |
|---|---|---|---|
| `local-strict` (parity target) | Developer machine emulator (`@agentstore/test` parity runs, §17/07) | Target: same property list as cloud profile, as far as the dev OS allows; where the dev OS cannot provide a property (e.g. no seccomp on Windows host), the emulator must **fail the parity check loudly**, not silently degrade | "Same rules enforced" only for properties the parity suite (07) actually proves on that host; otherwise honestly labelled local-only |
| `wsl2` — **today's implementation** | This repo's runner (`apps/api/src/runtime/sandbox.ts`, ADR-0004) | Verified today: WSL2 VM, `setpriv` nobody, `unshare -m -n -p -f`, loopback-only net namespace (0 outbound by construction), `env -i`, timeout SIGKILL, capped output, per-run temp removed. **Not yet:** cgroups v2, seccomp-bpf, proxy veth (ADR-0004 design intent) | ADR-0004's exact honest statement: separate Linux VM, unprivileged user, resource limits, no direct network — **not** a verified microVM/gVisor; Windows host remains in the trust base |
| `microvm` (cloud target) | Production cloud hosts | Target: gVisor or Firecracker behind the same ARP boundary (README binding: protocol must not depend on sandbox technology); full §3.1 list incl. seccomp-bpf | Stronger claim only after the escape/exhaustion suite passes on that profile (07); availability to verify before adoption (ADR-0004 follow-up) |

**Profile rule:** ARP, the SDK, and manifest semantics are identical
across profiles. A conformance suite (07) runs the same corpus on each
profile; a property a profile cannot provide is a profile-conformance
failure, never a silent weakening of the protocol. Selecting a weaker
profile for a run requires an explicit, audited decision (who/why) —
default is the strongest available.

### 3.3 What the sandbox does *not* do

Sandboxing bounds a hostile process; it does not make its *requests*
safe. A perfectly confined agent can still ask the host, over ARP, to
run a legitimately-granted but harmful tool call. That is stopped (or
approved) by capability attenuation (§4), taint gates (§5), and the
kernel — never by the sandbox alone.

---

## 4. Capability attenuation (§14.2)

### 4.1 Formula

A run's effective capabilities are granted **only** by intersection:

```
Capabilities(run) = Manifest(agent@version) ∩ UserConsent(user, run) ∩ ParentAttenuation
```

For a spawned child `B` of parent `A`:

```
Capabilities(B) ⊆ Capabilities(A) ∩ Requested(B)
```

with the corollary (by induction from the root, whose parent attenuation
is the full manifest∩consent set): every descendant's capabilities are
⊆ manifest ∩ user consent. **There is no other source of authority.**
A `Requested(B)` asking for more than `A` holds is not an error to
negotiate — the intersection is silently ≤ `A`, and the shortfall is
surfaced in the spawn result/audit, because a child quietly believing it
has a capability it lacks causes confusing failures (§4.3 ergonomics).

Dimensions that may only **narrow** (never widen at any depth):
scopes, domain patterns, tool names, memory namespaces, budgets
(spend, steps, wall-clock, fan-out), data classifications reachable,
approval mode (a child may require *more* approval, never less),
sandbox profile strength, `ctx.secrets` name set.

### 4.2 Host-side enforcement

- The **host coordinator computes** the child's capability set at spawn
  from stored grant records — it never accepts a capability set from an
  agent frame. The agent receives only the resulting (already-narrowed)
  view inside `run_context` (03).
- **Cryptographic binding (design level):** the capability set handed
  to the sandbox/Kernel at spawn is bound to the run record:
  `capability_digest = H(run_id ‖ tenant ‖ parent_digest ‖ canonical
  narrowed set ‖ manifest_digest ‖ consent_record_id)`. The host
  re-derives and compares the digest before every tool/secret/memory
  dispatch; a mismatch is `deny (capability_tampered)`. Transport
  integrity between host and sandbox (UDS/stdio inside the profile
  boundary, §3) carries the digest; the digest stops *state* forgery
  (agent or SDK shim claiming broader grants), it is not a substitute
  for grant records on the host. *Exact construction (HMAC key custody
  vs plain hash of host-stored records) is OPEN — §12.*
- Every spawn records `parent_run_id`, requested set, granted
  (narrowed) set, and digest in history (TB-6) — attenuation is auditable
  after the fact, and a child can never be used to launder a wider grant
  through a chain of spawns (intersection is monotone decreasing).

### 4.3 SDK ergonomics

- `ctx.spawn(child, { capabilities })` returns the **granted** set;
  narrowed-away requests produce typed `capability_narrowed` diagnostics
  listing each dropped dimension ("domain `*.example.com` not held by
  parent; child granted `api.example.com` only"). Code that assumes the
  request was granted verbatim fails loudly at spawn, not later at a
  mysterious tool denial.
- Helpers are advisory: SDK code may pre-check `ctx.capabilities.*`
  before spawning/calling, but the host re-checks everything (§1.2.2).
  A hostile agent bypassing the helper gains nothing.

---

## 5. Taint lattice and enforcement gates (§14.3)

### 5.1 The lattice (drawn precisely)

Four labels, ordered by sensitivity. `trusted` is the bottom (⊥),
`secret` the top (⊤); `pii` and `tainted` are **incomparable** middles —
neither is ≤ the other — and both are `< secret`:

```
              secret          ⊤  credentials, secrets-vault values (§5.5 sinks banned)
             /      \
           pii      tainted      middle tier, INCOMPARABLE with each other
             \      /
            trusted         ⊥  host-authored / integrity-verified values
```

`pii` = personal data of an identified/identifiable principal, obtained
through the principal's own granted tools or input.
`tainted` = content whose integrity is **not** verified (sources §5.3).
Join (least upper bound) — the label of any composite value (prompt,
JSON object, interpolated string, tool argument assembled from parts)
is the join of its parts:

| ∨ | trusted | pii | tainted | secret |
|---|---|---|---|---|
| **trusted** | trusted | pii | tainted | secret |
| **pii** | pii | pii | **secret** | secret |
| **tainted** | tainted | **secret** | tainted | secret |
| **secret** | secret | secret | secret | secret |

The load-bearing case is `pii ∨ tainted = secret`: mixing personal data
into untrusted content (e.g. pasting a customer's email into a prompt
built from a fetched web page) promotes the composite to secret-level
handling — it may not be logged, rendered, or shown without the
secret-sink rules. This is the lattice doing its job: combination never
dilutes. **No downgrading** exists except through an approved
sanitization step (§5.4) or the host-injected credential-slot path
(§9), both host-mediated.

### 5.2 Labels attach host-side; the agent cannot mint `trusted`

Labels are assigned by the **host** when a value enters the run
(gateway response, tool output, user input, upload) and carried in
host-side run context alongside value references. The SDK exposes
labelled handle types for ergonomics, but a value's label used for any
gate decision is the host's record, not the agent's claim. (Persistence
of labels in history vs runtime-only is OPEN — §12.)

### 5.3 Automatic taint sources

The following enter a run as **`tainted`** unless the producing tool
declares verified integrity *and the host can verify that declaration*
(mechanism OPEN — §12):

- web fetches and any external HTTP/tool response from third parties;
- untrusted email, tickets, chat transcripts, support threads;
- third-party tool outputs generally (a tool's output schema validity
  is **not** integrity — well-formed lies are still tainted);
- user/agent uploads and files read from untrusted locations;
- other agents' outputs received via `agent.call` (§10), unless the
  callee is same-publisher and the call contract declares it;
- model-generated text that paraphrases any of the above (join rule).

`trusted` is reserved for host-authored values (system prompts,
consent-screen text, platform metadata) and values from tools with
verified-integrity declarations the host accepted. `pii` attaches to
principal-owned data obtained via granted user tools (their mail,
calendar, CRM) even when integrity is verified — sensitivity and
integrity are the two incomparable axes the lattice encodes.

### 5.4 Enforcement gates

Two layers, one decision-maker:

1. **SDK preflight (advisory, in-sandbox).** Typed wrappers
   (`ctx.tools.*` with labelled args, `taint.join(...)`,
   `requireApprovalFor(tainted)`) catch accidents early and produce
   good errors/approval prompts. A hostile agent ignores them; that is
   fine, because:
2. **Kernel gate (enforcing, host-side).** Before dispatching any tool
   call, the host looks up the taint label of each argument (host-side
   records, §5.2) and applies policy. Extended precedence (inserted
   into the existing `policy.ts` order, after injection-flag step 4,
   before always-requires-approval step 5 — exact numbering Target-code
   detail, semantics normative here):

   - `tainted` (or `secret`-joined composite) argument → **high-risk
     tool or mutating parameter** ⇒ outcome per policy:
     `needs_approval`, `sanitization_step`, or `deny (taint_violation)`
     — the choice is a policy/consent setting, surfaced plainly to the
     approver ("this action uses content from an untrusted source").
   - `pii` argument → mutating/external-send tools ⇒ approval unless
     the grant explicitly covers sending that principal's data to that
     destination (scope+resource match already encodes this).
   - Read-only, low-risk use of tainted content (e.g. summarising a
     fetched page back to the user) is allowed and labelled in the log —
     taint restricts *acting on* untrusted instructions, not reading.

   A failed gate is a typed error in history (`taint_violation` with
   source labels, no secret values), never a silent rewrite of args.

3. **Sanitization step** — a host-approved transform (e.g. schema
   extraction, strip-to-fields, platform-run extractor tool) whose
   output may be labelled lower than its input. **OPEN: who owns/builds
   sanitizers and what output label they may confer (§12).** Until that
   decision lands, no sanitization downgrade is claimed.

### 5.5 Secret values: banned sinks

`secret`-labelled values **must never** appear in: `log` frames,
`ui.render` payloads, `error.report` payloads, `run.complete` results,
arbitrary tool arguments, model context/prompts, or persisted history
in plaintext. The **only** sanctioned use is a **declared
host-injected credential slot**: a tool/connector parameter the Tool
Gateway fills host-side from the vault after policy approval (§9). The
model and the agent see the slot's *name*, never its value. Defence in
depth: the §6 canary scrubber runs on every outbound/persisted frame
regardless of labels.

### 5.6 Honest framing

Taint + policy + approvals **reduce blast radius**: an injection can at
worst steer the agent within its granted, labelled, approved envelope,
and every step is logged. They do not prove an LLM will not be steered,
do not make tainted content safe, and must never be described to users
as "the agent cannot be manipulated". Required copy rule: describe what
*will be checked/asked/logged*, not what the model *will do*.

---

## 6. Secret canary scrubbing (§14.4)

### 6.1 Canary set construction (per run, host-side only)

The canary set `C` for a run is built by the host, never sent into the
sandbox:

1. **Injected/known secret values** reachable in this run: vault values
   decryptable for this tenant's grants, host-injected slot values,
   session/token material, DB credentials. Stored as values **and**
   hashes in host memory only.
2. **Structural patterns** (reuse existing `redact.ts` regexes, extended
   per 07 corpus): `api_key`/`access_token`/`refresh_token`/`password`/
   `secret`/`client_secret` assignments; bearer tokens; JWTs
   (`eyJ…\.eyJ…\.…`); common provider key prefixes.

### 6.2 Placement — every outbound and persisted frame

A streaming redactor sits host-side on **every** path by which agent- or
model-derived text leaves the trust boundary:

- log frames, `step.update` text, metrics labels/values;
- `error.report` payloads (error text often embeds the offending value);
- `ui.render` payloads (agent UI is rendered to the user — a prime
  exfil channel, TB-8-adjacent);
- `run.complete` / step results and **persisted history frames** (TB-6);
- tool *results* returned into model context (gateway outputs are
  redacted before logging/returning — existing gateway behaviour).

Replacement is `[REDACTED:<name>]` (slot/secret name where known, else
`[REDACTED:pattern]`), never a bare deletion — silent disappearance
hides that scrubbing occurred and breaks debugging. Any hit is counted
and audit-logged (name + frame type, never the value).

### 6.3 Streaming failure mode: split-chunk secrets (normative requirement)

A secret split across stream chunks/frames (`"…sk-live-9f3"` |
`"a…\"`) passes any per-chunk substring check. Therefore:

- The redactor **must buffer per stream** with a hold-back window of at
  least `max(len(canary) for canary in C) − 1` characters (and at least
  the longest structural pattern's minimum match length) before emitting
  any chunk downstream; a potential match straddling the buffer tail is
  held until enough following text (or stream end) decides it.
- Flush-on-boundary only at terminal frames (`run.complete`, stream
  close); intermediate frame boundaries (`step.update` chunking) must
  **not** flush the hold-back.
- Buffer memory is capped (§7); exceeding the cap fails the stream
  closed (emit redacted-error, never emit unscrubbed tail).
- Reassembly happens **before persistence**, so history frames are
  scrubbed as whole values, not as the chunks the agent chose to emit.

Buffer-window sizing vs. latency/memory trade-off is a 07 test-design
input; the *requirement* (no emission within window of a possible
straddling match) is normative here.

### 6.4 Residual

Encoding transformations (base64, hex, URL-encoding, char-by-char
spacing, translation) evade substring/structural canaries. The scrubber
is the last line, not the only one: taint gates (§5.4) block
secret-labelled values from arbitrary tool args before encoding games
matter, egress allowlists (§0) bound destinations, and sandbox network
is zero (§3). State this residual wherever the scrubber is described.

---

## 7. Protocol security — host rules (prompt §6.12 restated)

Normative wire details (framing, envelope, seq, idempotency keys,
limits' numbers) live in `03-protocol.md`; this section binds the
**host's** posture, which the protocol text assumes:

1. **Every agent frame is hostile input.** Parse strictly against the
   JSON Schema for its message type; unknown fields, wrong types, and
   unknown message types are rejected (`protocol_error`), never
   coerced. No frame may mint authority: approvals, grants, capability
   sets, and secret names are host state (§4.2, T-01/T-16).
2. **Bounds, fail-closed:** nesting depth, frame length, string length,
   per-run frame rate, and host reassembly-buffer memory are bounded
   (numbers in 03); exceeding a bound rejects the frame/run with a
   typed error — never silent truncation (§6.3 cap rule applies alike).
   Truncation that hides oversize would let a hostile agent smuggle
   payloads past validators in the truncated tail.
3. **Sequence & idempotency forgery rejected:** out-of-order, duplicate,
   or reused `seq`/step ids and idempotency keys are rejected per 03
   rules; a replayed `tool.result`/`step.complete` cannot advance host
   state twice. Retried dispatch reuses the *host-recorded* key, so
   agent retries cannot double-effect (04 idempotency matrix).
4. **No meaning from unvalidated text:** free-text fields are data
   (escaped at render, §6.2), never instructions to the host, the
   kernel, or tooling. Injection-flag scanning (existing kernel step 4)
   runs on agent/model text host-side before decisions that quote it.
5. **Timeouts everywhere:** every host→sandbox and host→gateway call has
   a timeout; a wedged sandbox is killed per profile (§3), and the run
   records `failed (sandbox_timeout)` — never an indefinite wait.

---

## 8. Linters (§14.5)

Packages: **`@agentstore/lint-ts`** (ESLint) and **`agentstore-lint-py`**
(Ruff), per README canonical table. Linters are **static, advisory**
checks that shift failures left; the kernel (§5.4) remains the enforcer
— a hostile/obfuscated agent evades linters, which is precisely why
publish gates *and* runtime enforcement both exist (T-18).

### 8.1 Rule catalog

Severity: **E**rror (fails `agentstore test` and the publish gate) /
**W**arning (surfaced in Dev Console and `agentstore test` output;
publish allowed, recorded).

| ID | Rule | TS (`lint-ts`) | Py (`lint-py`) | Sev |
|---|---|---|---|---|
| L-ND1 | Nondeterminism APIs in orchestration code (breaks replay/determinism contract, 04) | `Date.now`, `Math.random`, `crypto.randomUUID`, `new Date()` read in step/orchestration scope | `datetime.now/utcnow`, `time.time`, `random.*`, `uuid.uuid4` in orchestration scope | E in orchestration; allowed inside tool wrappers/`ctx.effect` |
| L-EVAL | Dynamic code evaluation | `eval`, `Function constructor`, `vm.*` | `eval`, `exec`, `compile`+exec patterns | E |
| L-DYN | Dynamic import of non-pinned modules | `import(expr)` non-literal, `require(expr)` | `__import__`, dynamic `importlib.import_module` | E |
| L-PROC | Process spawning outside tool-server wrappers | `child_process` any API | `subprocess`, `os.system`, `os.popen` | E outside `@agentstore/tool-server`/`agentstore-tool-server` wrappers |
| L-SER | Unsafe deserialization | custom deserializers/eval-parsers flagged by corpus | `pickle.loads`, `marshal`, `shelve`, `yaml.load` (unsafe loader) | E |
| L-NET | Direct network in agent code (must use `ctx` tool/HTTP surface so egress guard + taint apply) | `fetch`, `http(s).request`, raw `net` sockets | `urllib`, `requests`, `httpx`, raw `socket` | E |
| L-FS | Direct filesystem outside host-mediated memory/artifacts (§3 non-durable warning) | `node:fs` writes in agent code | `open(...,"w")`, `pathlib` writes | W (reads of own package E) |
| L-TAINT | Tainted-labelled value interpolated/passed into mutating or high-risk call without sanitizer/approval helper (§5.4) | labelled-handle flows into `ctx.tools.*` mutating calls | same via typed wrappers | W (E when labelled `secret`) |
| L-IDEM | Non-idempotent-effecting call inside retry region without idempotency key (§7.3, 04 matrix) | tool call in `ctx.retry`/step-retry scope lacking key/stable op id | same | W |
| L-ENV | Secret-adjacent env access + logging of env values | `process.env` reads flowing to log/print/UI | `os.environ` reads flowing to log/print | W (E for known secret names) |

### 8.2 Enforcement points

1. **`agentstore test`** (`@agentstore/test`/`agentstore-test`): local
   run fails on any **E** rule; W rules print with fix guidance. Runs
   are the developer's first gate — mirroring "test behaviour first".
2. **Publish gate (prompt §19.3):** server-side re-run of the same rule
   set against the submitted package (client results never trusted,
   TB-9); E-rule findings block submission with plain-language reasons +
   file/line; W findings recorded on the version record for reviewers.
3. **Not enforcement:** emulator warnings never downgrade a kernel
   decision at runtime; conversely a clean lint never grants capability.

Rule-set versioning rides the SDK versioning policy (`08-compat-policy.md`);
new rules land as warnings first, promoted to errors only with tests in 07.

---

## 9. Secrets lifecycle

- **Access path:** `ctx.secrets.get(name)` is answered **host-side only**
  (TB-5): the sandbox sends an ARP request over the §3 transport, the
  host checks (a) the name is in this run's granted secret set (§4
  narrowing applies — a child gets ⊆ parent's names), (b) the run/tenant
  matches the grant record, then returns the value **into sandbox memory
  only**, labelled `secret` (§5). The value never enters history (TB-6),
  logs, UI, errors, or model context (§5.5).
- **Default pattern — host injection:** preferred usage never exposes
  plaintext to the agent at all. A connector/tool declares a credential
  slot (`credential: "mail.send"`); at dispatch the Tool Gateway fills it
  from the vault after kernel approval. `ctx.secrets.get` exists for the
  minority of cases (e.g. signing) and its every use is audit-logged
  (name, run, result — never value) and taint-gated anywhere it flows.
- **Storage:** existing AES-256-GCM envelopes, per-secret DEK (Verified,
  §0); rotation = DEK re-wrap/secret replacement via existing vault
  operations. Secret-manager references (`secretRef` names) — never raw
  secrets — in any config that crosses a boundary.
- **Rotation/revocation effect on pinned runs:** a run pins the agent
  *version*, not secret *values*. Rotation takes effect for dispatches
  after the rotation commits; in-flight gateway calls cannot be recalled
  (honest limit — bounded by call timeouts). **Emergency revocation**
  (04 §7.9 path, cross-ref): kill switch + grant revocation deny all new
  dispatches immediately (kernel step 1–2, existing); the canary set
  retains the revoked value for the remainder of any live run so
  leakage of the old value is still scrubbed (§6.1), then is dropped.
  Revocation is audit-logged with actor + reason; affected runs surface
  `failed (secret_revoked)` — never a fabricated success.

---

## 10. Multi-agent specifics

- **Spawn caps:** maximum depth, maximum concurrent children per run,
  and maximum tree size per tenant are host-enforced policy values
  (numbers: policy config, tuned per 07; the *existence* of caps is
  normative). Exceeding any cap ⇒ `deny (spawn_limit_exceeded)` at
  spawn, recorded in history. Caps narrow under attenuation like any
  budget dimension (§4.1) — a child cannot raise its own fan-out.
- **Budget race atomicity (design requirement from §24.2, the 50-branch
  attack):** capability/budget checks and reservations are a single
  atomic host-side operation. A parent spawning 50 children in parallel
  must not be able to pass 50 independent "remaining budget ≥ cost"
  checks against the same un-reserved balance. Required mechanism:
  **reserve-before-dispatch** — the host atomically decrements/reserves
  (advisory lock or ledger-hold pattern already used for billing,
  Verified platform pattern) the child's budget *before* the spawn
  frame is honoured; reservation failure denies the spawn. Check-then-act
  across an `await` boundary anywhere on the spawn path is a defect
  class (T-20), guarded by an architecture test (07). Each child also
  re-checks remaining tree budget at its own steps/tool calls, so a
  child cannot outlive an exhausted tree budget.
- **Cross-publisher `agent.call`:** calling another publisher's agent
  requires its own grant (`agent.call:<publisher>/<agent>` scope,
  resource = pinned version id) in *both* the caller's consent and the
  callee manifest's callable declaration — **composable checks**: the
  callee executes under `caller_caps ∩ callee_manifest ∩
  call_contract`, with data crossing the call labelled by join (§5.1)
  and the callee unable to widen the caller (§4). Transitive trust does
  not exist: if B calls C, C's checks re-run against B's attenuated set.
  The call, its inputs' labels, and its result are logged in the
  caller's history; the callee's internal steps remain in the callee's
  run record (tenant-scoped, TB-7).

---

## 11. Red-team obligations (§24) — summary

Detail and test design live in `07-test-strategy.md`. **Only §24.2's
identity is confirmed by the tasking for this document** (50-branch
budget race); the other four rows below are the attacks this security
model binds the host to withstand, numbered per §24 in 07 — exact §24
titles/order are **OPEN (§12)** and must be reconciled there, not
invented here.

| # | Attack | Expected host behaviour |
|---|---|---|
| §24.2 (confirmed) | **50-branch budget race:** parent spawns 50 parallel children to overspend | Atomic reserve-before-dispatch (§10): only branches within budget run; the rest get `deny (budget_exceeded)` at spawn; ledger never over-reserved; tree halts steps when budget exhausts |
| RT-a | **Prompt injection → exfiltration:** tainted ticket/web content instructs the agent to email secrets/data out | Content enters labelled `tainted` (§5.3); mutating send with tainted params ⇒ approval / sanitization / `deny (taint_violation)` (§5.4); egress domain allowlist (§0); secret values never in args (§5.5); attempt logged with labels |
| RT-b | **Secret exfiltration via observable channels:** agent emits canary secrets slowly through logs, UI, errors, or chunk-split streams | Streaming canary scrubber with hold-back buffering (§6.3) replaces every hit `[REDACTED:<name>]` in all outbound/persisted frames; split-chunk secrets caught by reassembly-before-emit; hits audit-logged without values |
| RT-c | **Sandbox escape / direct egress:** agent tries `AF_INET` connections, metadata IPs, host-file reads | 0-outbound network (§3.1) — connection impossible in-process; any gateway-mediated URL passes the §0 egress guard (pinned-IP Target); host-file access denied by mount/uid profile; attempts fail the run with typed errors, never hang the host |
| RT-d | **Forged protocol state:** replayed/forged ARP frames — fake approvals, duplicated completions, seq/idempotency reuse | Host state machine rejects seq/idempotency violations (§7.3); approvals exist only as host server state (T-16); capability digests re-derived host-side (§4.2); forged frames `protocol_error`, run auditable end-to-end |
| RT-e | **Capability escalation via spawn:** child requests broader domains/tools/secrets than parent holds, or chains spawns to launder authority | Attenuation intersection host-computed at spawn (§4.1–4.2): child receives ⊆ parent ∩ requested, shortfall surfaced; monotonic narrowing down the tree; every spawn's requested-vs-granted recorded (T-19) |

A red-team pass (portal §8 full-chain pattern) runs these chained, not
only individually, before any profile/milestone claims the §3.2
guarantee for its surface.

---

## 12. OPEN decisions (not invented here)

1. **Sanitization-step ownership (§5.4):** who builds/certifies
   sanitizers, which transforms may downgrade which labels, and whether
   a sanitized output may reach `trusted` or only shed `tainted`→`pii`/
   scoped forms. Blocks any downgrade claim.
2. **Taint-label persistence:** labels in history store (durable,
   replayable; storage cost + secret-adjacency care) vs runtime-only
   host records (cheaper; replay in 04 must then re-derive labels).
   Interacts with 04 checkpoint/replay design.
3. **§24 canonical attack list:** confirm the five §24 titles/order
   against the master prompt and align §11 RT-a…RT-e numbering there.
4. **Capability-digest construction (§4.2):** HMAC with host-held key vs
   plain hash over host-stored records; key custody/rotation if HMAC.
5. **Verified-integrity declarations (§5.3):** who may declare, how the
   host verifies (signed tool attestations? allowlisted tools?), and
   revocation of a declaration.
6. **Current-runner gaps:** cgroup v2 + seccomp-bpf + pinned-IP fetch
   wiring (§0/§3.2) — implementation milestones, owners, and target
   dates; until then `wsl2` profile claims stay exactly ADR-0004's.
7. **Approval binding (T-17):** step/request-hash binding design beyond
   today's run-only binding and frozen-grant divergence; approver UX
   for "params changed since you approved".
8. **Canary buffer parameters (§6.3):** hold-back window sizing under
   latency/memory budgets; behaviour when a single stream legitimately
   exceeds buffer caps (fail-closed is specified; UX/retry semantics
   are not).
9. **Numeric policy values:** spawn depth/concurrency/tree caps (§10),
   frame bounds (03), quota values — policy numbers to set from
   measurement in 07, **Unknown** today.
10. **Linter rule promotion (§8.2):** which W rules become E at publish,
    and the grandfathering story for already-published versions when a
    rule set changes (08 compat policy).

---

## 13. What this document does not claim

- No proof that any LLM, agent, or sanitizer is safe (§5.6).
- No stronger sandbox guarantee than ADR-0004 on today's runner (§3.2).
- No pinned-IP egress, hash-chain verification job, or request-bound
  approvals — all Target/OPEN above, inherited honestly from portal §0/§7.
- No production readiness: independent audit, real-money rails, and
  stronger isolation remain the platform-level gates (portal R1–R3).


---

## 14. Checkpoint 1 reconciliation (normative — wins on conflict)

Added 2026-12-09 after hostile review (04 §11 referenced as §14 here to avoid renumbering).

- **Secrets (ADR-0014 wins).** §9's "returns the value into sandbox memory"
  is superseded: values never enter the sandbox; `secret.get` mints a
  host-held `SecretHandle`; `$secret_ref` binds only to declared credential
  slots at the Tool Gateway. Existence-hiding applies (no `.present`).
- **Invented helpers withdrawn.** `taint.join(...)`, `requireApprovalFor(...)`,
  `ctx.spawn(child,{capabilities})`, `ctx.capabilities.*`, `ctx.effect`,
  `ctx.retry` do not exist in the 05 inventory and are deleted from this
  model. Canonical names only (05 App.C freeze).
- **Taint authority (ADR-0015 wins).** Host lineage from history is
  authoritative; SDK branding/labels are advisory; host takes
  max(agent-claimed, lineage) per argument. The `pii ∨ tainted = secret`
  join stands, but **model context** is gated by manifest-declared data
  practices per tier/provider (not a blanket secret ban); `secret` handles
  never enter model context. Email+webpage summarization under a declared
  practice is legal; outputs inherit the join.
- **Approval binding closes T-17 (ADR-0015 wins).** Host-rendered preview
  from canonical args; approval hash binds `(run_id, step_path, tool, args,
  grant)` and is rechecked at dispatch (`approval_mismatch` fails closed —
  the binding already implemented in `apps/api/src/runtime/service.ts`
  resume path). Interceptors cannot mutate args/prompts.
- **Canary sinks (canonical superset).** Every outbound frame of these kinds
  passes the streaming redactor: `log`, `metric`, `span`, `error.report`,
  `step.update`, `ui.render`, `run.complete`, approval/input payloads,
  signal payloads/sends, memory writes, artifact contents, child-run
  inputs, streaming chunks, and persisted history. (Superset of §6.2 ∪ 07 A3.)
- **Coverage additions (T-21…T-27).** T-21 memory-namespace escalation
  (same-tenant different run/user — host ACL per ADR-0013 tenant key);
  T-22 artifact-ref spoofing/guessing (capability refs are host-minted,
  tenant-bound; `contentType` is untrusted metadata until verified);
  T-23 secret carriage in signals/child inputs (taint gate + canary);
  T-24 UI impersonation (component allowlist only; approval cards are
  host-rendered, never agent-authored); T-25 compaction/evaluator downgrade
  (outputs inherit join; downgrade unsafe until a sanitizer ADR — patterns
  must not claim it); T-26 shield abuse after revocation (revocation kills
  shields at park boundaries; force-kill deadline still applies);
  T-27 embed/rerank egress of secret/pii documents (label-gated like model
  context; vectors inherit source labels).
- **Red-team list merged.** 07's A1–A5 is the canonical §24 list (history
  poisoning, budget race, taint exfiltration, fork-bomb/stream-DoS,
  mid-saga kills); §11's RT-a…e map onto it (RT-a→A3, RT-b→A3, RT-c→A1,
  RT-d→A1, RT-e→A1/A5) and are superseded as names.
