# 03 — Agent Runtime Protocol (ARP): normative specification

**Status:** Milestone 0 draft. This document is the normative text that the
M1 `packages/arp-spec` schemas, codegen, and golden transcripts will
implement. It defines no executable schema by itself; where a field shape is
not fully pinned here it is flagged `OPEN:` and listed in Appendix A.

**Binding inputs (read first, in this order):**

1. `docs/sdk/README.md` — canonical names, inherited decisions. In
   particular: protocol name `arp/1` (`arp/<major>`); `run.source` closed
   enum (§6.4.5); tenancy keying (§6.4.5); honest exactly-once posture
   (§6.9.4); Runtime v2 host is the integration point, sandbox technology
   (ADR-0004 WSL2 today, gVisor/Firecracker target) is behind this boundary.
2. `docs/portal/04-dev-api.md` — platform HTTP conventions at `/dev/v1` to
   **harmonize with, not duplicate**: server-resolved identity (never
   body-supplied tenant), cross-tenant access yields not-found (no existence
   leak), strict validation at the boundary, `Idempotency-Key` discipline on
   mutations, integer minor units for money, request ids in structured logs.
   ARP messages are not HTTP requests; §6.2.2 and §6.8 state the deliberate
   deltas (ARP error envelope is distinct from `/dev/v1` `problem+json`,
   exactly as `/dev/v1` is distinct from storefront `/v1`).
3. `docs/portal/05-release-pipeline.md` §12 and
   `docs/portal/09-threat-model.md` (preview tokens) — the platform's
   short-lived signed token pattern: signed, expiring (≤15 min for listing
   preview), revocable, single-scope, bound to subject + hash + expiry, no
   anonymous access, replay/expiry/wrong-scope tested. §6.2.2 adapts that
   pattern to run-scoped remote tokens; it does not redefine preview tokens,
   and a preview/listing token never grants a run.

Companion documents own their parts and are referenced, not restated:
durability/replay semantics, step/saga/timer/wait rules (`04-semantics.md`);
Layer 0/1 API surfaces and language idioms (`05-api-design.md`); threat
model, sandbox profiles, taint lattice enforcement detail
(`06-security-model.md`); conformance/crash-fuzz/virtual-time detail
(`07-test-strategy.md`); versioning/support windows (`08-compat-policy.md`).

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHOULD**,
**SHOULD NOT**, **RECOMMENDED**, **MAY**, and **OPTIONAL** are to be
interpreted as described in RFC 2119 / RFC 8174 when, and only when, they
appear in all capitals.

An implementer is expected to be able to build Layer 0 (framing, envelope,
handshake, dispatch, streaming, error mapping) from this document alone;
every point this document deliberately does not decide is marked `OPEN:`.

---

## 6.1 Goals and non-goals

### 6.1.1 Goals

1. **One protocol, two agent kinds.** The same ARP semantics, message
   catalog, sequencing, and error model serve (a) platform-sandboxed code
   agents run by the Runtime v2 host and (b) publisher-hosted remote agents
   connected over a network transport. An agent author writes against one
   catalog; only the transport and the trust establishment differ (§6.2).
2. **Durable execution over an explicit wire.** History, checkpoints,
   steps, timers, signals, approvals, and inputs are protocol operations,
   not SDK-local conventions, so crash/replay, sandbox suspension, and
   host migration are host behaviours defined in `04-semantics.md` that any
   conforming Layer 0 can participate in.
3. **Deny by default, least privilege.** Capabilities are granted by
   intersection (§6.4.4), scopes are names only, secrets are never ambient,
   and tenant identity is server-resolved (§6.4.5). The protocol exposes no
   operation the host has not explicitly granted for this run.
4. **Honest delivery guarantees.** Ordering, at-least-once replay, and
   idempotency dedupe are stated precisely (§6.9), including the condition
   under which an external effect is exactly-once and the (common) case
   where it is not.
5. **Language neutrality with typed errors.** ARP is JSON data plus a
   closed method/error registry (§6.5, §6.8), generated into TS/Python/Go
   bindings in M1. Every protocol error code maps 1:1 to a language
   exception/error type (§6.8.3).
6. **Observable by construction.** Every message carries `run_id`,
   `attempt`, `step_path`, W3C trace context, and a deadline (§6.3), so
   logs, spans, and audit events correlate without a side channel.

### 6.1.2 Non-goals (explicit)

| Non-goal | Rule |
|---|---|
| Raw sockets, filesystem, or process control from the agent | The catalog is closed (§6.5). There is no ARP method for sockets, paths, subprocesses, or environment access; agent code reaches the outside only via granted `tool.call`, `model.*`, `memory.*`, `artifact.*`, etc. Filesystem/socket needs of a tool are the tool server's problem, reached through the tool gateway. |
| LLM vendor wire formats | `model.generate/embed/rerank/count_tokens` params/results are ARP shapes. OpenAI/Anthropic (or any vendor) request/response JSON MUST NOT appear on the ARP wire; hosts translate to/from vendor APIs internally (§6.5.2). |
| Executable or language-specific payloads | JSON values only (§6.10). No pickle/marshal/eval, no code strings executed by the host, no host-side deserialization of agent bytes into objects. |
| Payments/checkout | Budgets are accounting reservations in integer minor units (§6.5.3). ARP moves no money; ledger settlement stays in `apps/api` billing (ADR-0009). |
| Publication lifecycle | The 18-state release pipeline (`docs/portal/05`) is a different state machine from the SDK run machine; ARP never transitions agent versions. |
| Sandbox technology | ARP must not depend on WSL2/gVisor/Firecracker specifics (ADR-0004). Process signals named in §6.7 are host-to-sandbox-supervisor mechanics, observed by the agent only as transport close / `cancel`. |
| Exactly-once external effects, unconditionally | See §6.9.4. ARP offers dedupe, not magic. |
| UI rendering engine | `ui.render` carries an S-UI payload (§6.5.2) defined in `05-api-design.md`; ARP transports and acknowledges it, it does not render it. |

---

## 6.2 Transports and framing

ARP has two transport profiles with **identical message semantics** after
de-framing: identical envelope, `seq` spaces, catalog, and error model.
A conforming implementation MUST support the local profile (Layer 0
target). A host that accepts remote agents MUST support at least one
remote profile (§6.2.2).

### 6.2.1 Local transport: stdio or Unix domain socket, length-prefixed

For sandboxed code agents the host (sandbox supervisor) connects to the
agent process over its stdin/stdout or over a Unix domain socket (UDS)
inherited/allocated by the supervisor.

Framing is fixed and binary-safe:

```text
+-------------------------------+---------------------------+
| 4-byte unsigned big-endian N  | N bytes: one UTF-8 JSON   |
| (length of the JSON body)     | value (one ARP message)   |
+-------------------------------+---------------------------+
```

Normative rules:

1. The length prefix is **exactly 4 bytes, big-endian, unsigned**, and
   counts only the JSON body bytes that follow it.
2. Senders MUST NOT use NDJSON (newline-delimited JSON) on this transport,
   at any version. Newlines may of course occur *inside* a JSON value
   (e.g. in a string); they have no framing meaning. (JSON-lines files in
   the M1 `arp-spec` package are test fixtures, never wire format.)
3. The body MUST be valid UTF-8 JSON encoding exactly one ARP message
   (§6.3). Zero-length frames are REQUIRED to be rejected.
4. **Maximum frame size.** The negotiated `limits.max_frame_bytes`
   (§6.4.4) bounds the JSON body. A receiver that reads a length prefix
   greater than the applicable bound MUST NOT attempt to read/allocate
   the claimed body; it MUST send one ARP error response with code
   `invalid_argument` (message: frame too large, no peer-controlled data
   echoed) if the connection is still usable, and then MUST close the
   transport. Before the handshake completes the applicable bound is the
   pre-negotiation default: `OPEN: OPEN-01` (default/min/max values, and
   where the chunk cap of §6.6 lives, are not pinned in M0).
5. A body that is not valid UTF-8, not valid JSON, or not a single JSON
   value is a transport-level protocol failure: the receiver MUST close
   the transport (it MAY first send a JSON-RPC parse-error response,
   §6.8.2, reason `protocol_error`). It MUST NOT attempt resynchronization
   by scanning for the next length prefix — a desynchronized stream is
   dead.
6. Duplicate keys inside a JSON object are parser-dependent.
   `OPEN: OPEN-17` (whether receivers MUST reject duplicate keys, and the
   numeric depth/length/id bounds for M1 schemas) — until decided, Layer 0
   implementations MUST NOT rely on duplicate-key behaviour, and hosts
   SHOULD reject duplicates where the platform JSON parser can detect them.
7. UDS peer identity: on POSIX the supervisor SHOULD verify peer
   credentials for the socket; on Windows the equivalent mechanism is
   `OPEN: OPEN-21` (named-pipe equivalence and the WSL2 boundary — the
   current runner is WSL2, ADR-0004, so a Linux-side UDS may be all a
   local profile ever needs).

### 6.2.2 Remote transport: HTTP/2 SSE+POST or WebSocket over TLS 1.3

For publisher-hosted remote agents the host establishes one logical ARP
session over a network connection. Two profiles are defined; a host
SHOULD offer one and MAY offer both. `OPEN: OPEN-18` (who selects the
profile, endpoint discovery, and the token profile details below).

| Profile | Agent→Host | Host→Agent | Framing after de-framing |
|---|---|---|---|
| HTTP/2, SSE+POST | `POST` per ARP message, body = one JSON ARP message | `GET` `text/event-stream` (`data:` lines, one JSON ARP message per event) | HTTP provides message boundaries; the body/event payload **is** the JSON message (no length prefix) |
| WebSocket (RFC 6455) over TLS 1.3 | WS text messages | WS text messages | One WS message = one JSON ARP message; binary WS frames MUST be rejected (`OPEN: OPEN-18` — confirm, vs. allowing binary only for codec-wrapped frames §6.10.3) |

Rules common to both profiles:

1. **TLS 1.3 is REQUIRED** for remote ARP. Cleartext remote transport is
   forbidden. (Loopback-only local development exemptions are
   `OPEN: OPEN-18`.)
2. **Authentication is a short-lived, run-scoped token**, presented when
   the connection is established (`Authorization: Bearer …` for POST/WS
   handshake). Adapting the platform preview-token pattern
   (`docs/portal/05-release-pipeline.md` §12 table, `12-roadmap.md`,
   `09-threat-model.md`): the token MUST be signed, expiring, revocable,
   single-scope, and bound to at least `{tenant, run_id, agent_id,
   agent_version, expiry}` (`attempt` binding: `OPEN: OPEN-18`); a token
   for run X MUST NOT open a session for run Y, agent P, or another
   tenant (cross-tenant attempt yields transport 404 semantics before a
   session exists, then ARP `not_found`/`unauthenticated` in-band,
   §6.8 — harmonized with `/dev/v1` server-resolved identity and
   no-existence-leak rules, `04-dev-api.md` §1–2). Replay of a token
   after revocation/expiry MUST be rejected; `jti` replay handling and
   refresh-before-expiry for long runs are `OPEN: OPEN-18` (contrast
   listing-preview tokens ≤15 min and OIDC-exchange tokens ≤10 min,
   `04-dev-api.md` §2 — a durable run may outlive any fixed token
   lifetime, so renewal on reconnect is expected but unspecified).
3. **Optional mTLS.** A deployment MAY require mutual TLS in addition to
   (not instead of, unless the security ADR decides otherwise) the
   run-scoped token. `OPEN: OPEN-18` (when mTLS is required).
4. Logical direction is independent of transport initiator: an ARP
   *Agent→Host request* is a message the agent process sends, whoever
   dialed. In particular `initialize` (§6.4) is always an Agent→Host
   request even if the host opened the WebSocket.
5. Identical semantics: `seq` (§6.3.2), meta, catalog, streaming credits,
   deadlines, and errors are defined over de-framed messages and MUST NOT
   differ between local and remote profiles. Transport-only signals
   (HTTP status before session establishment, WS close codes) MUST be
   mapped by SDKs to the in-band error codes of §6.8 where a message
   exchange is in flight.
6. Reconnect/resume on the remote profiles is defined in §6.7.4
   (`run_id`, `attempt`, `last_acked_peer_seq`, ring-buffer replay). The
   local profile has no transport reconnect of a live process; process
   restart is a new attempt (§6.7.4).

### 6.2.3 Codec hook placement (framing layer)

Compression (zstd) and/or envelope encryption MAY be applied **below**
ARP framing, as a transport codec: wire bytes = codec(JSON frame bytes),
with the length prefix counting *wire* bytes on the local profile.
Codecs MUST be negotiated out-of-band of individual messages and MUST NOT
alter `seq`, `id`, idempotency keys, or dedupe semantics (dedupe at the
host is over the decoded logical request, §6.9.3). Placement details,
negotiation field, decoded-vs-wire bound for `max_frame_bytes`, and key
management: §6.10.3, `OPEN: OPEN-13`.

### 6.2.4 gRPC

gRPC is **deferred to an ADR**. No gRPC mapping of the catalog is defined
in `arp/1`; method names in §6.5 MUST NOT be read as protobuf service
definitions. If a future ADR adopts gRPC, it must preserve §6.3–§6.12
semantics or bump `arp/<major>` (§6.11). `OPEN: OPEN-22`.

---

## 6.3 Message envelope and meta

### 6.3.1 Envelope (JSON-RPC 2.0 profile)

Every ARP message is a JSON object with this shape (an ARP profile of
JSON-RPC 2.0, RFC 2119 keywords per §6.3.4 on deviations):

Request (either direction, when the sender expects a response):

```json
{
  "jsonrpc": "2.0",
  "id": "req-0001",
  "method": "tool.call",
  "params": { "...": "method-specific object" },
  "meta": { "...": "see 6.3.2" }
}
```

Notification (no response is sent):

```json
{
  "jsonrpc": "2.0",
  "method": "log",
  "params": { "...": "..." },
  "meta": { "...": "..." }
}
```

Response (success; error form in §6.8.1):

```json
{
  "jsonrpc": "2.0",
  "id": "req-0001",
  "result": { "...": "..." },
  "meta": { "...": "..." }
}
```

Rules:

1. `jsonrpc` MUST be `"2.0"`.
2. `method` MUST be a string naming a method in the closed registry
   (§6.5, plus `initialize` §6.4). Names are lowercase dot-separated
   segments, with a closed list of single-segment names (`initialize`,
   `initialized`, `log`, `metric`, `span`, `heartbeat`, `ping`, `pause`,
   `cancel`). A syntactically malformed method string is
   `invalid_argument`; a well-formed but unknown method is `unsupported`
   (§6.4.6).
3. `params`, when present, MUST be a JSON object (never an array, never a
   scalar) for every method in §6.5/§6.4. Methods with no parameters take
   `{}`. `result`, when present, likewise MUST be an object.
4. `id` (requests/responses): the sender MUST choose it; ARP senders MUST
   use non-empty strings, unique among that sender's in-flight requests
   (length bound: `OPEN: OPEN-17`). The responder MUST echo `id`
   exactly. Notifications MUST NOT carry `id`. A response whose `id`
   matches no in-flight request MUST be discarded (and counted as a
   protocol anomaly by the receiver), not treated as fatal by itself.
5. Every message MUST carry `meta` (§6.3.2). A message without `meta`, or
   with a required meta field of the wrong type, is `protocol_error`
   (host→agent direction: the agent SDK surfaces a typed error to the
   awaiting call and logs; presumption of connection death is
   `OPEN: OPEN-17`).

### 6.3.2 Meta fields (mandatory object, per-kind presence)

`meta` is present on requests, notifications, and responses. Field
semantics are identical in all directions; presence/value rules vary by
message kind as tabled.

| Field | Type | Rule |
|---|---|---|
| `seq` | integer ≥ 1 | Sender-direction sequence number (§6.3.3). Present on **every** message sent, including responses and notifications. |
| `run_id` | string | The run this message belongs to, copied from the session binding (`run_context.run_id`, §6.4.5). After handshake, every message MUST carry the bound `run_id`; a mismatch is `protocol_error` and the transport SHOULD be closed. Before the binding exists (the `initialize` request itself) `run_id` MUST be `null` or absent — `OPEN: OPEN-01` covers which; Layer 0 MUST accept both pre-handshake. |
| `attempt` | integer ≥ 1, or `null` pre-handshake | Execution attempt of the run (§6.7.4). Same pre-handshake allowance as `run_id`. |
| `step_path` | array of strings | Structured-concurrency/step nesting path of the sender's current step. Root is `[]`. Grammar of segments: `OPEN: OPEN-03` (`04-semantics.md` owns the grammar; the transport carries it verbatim and compares by equality only). On responses it echoes the originating request's `step_path`. |
| `trace` | object `{traceparent: string, tracestate?: string}` | W3C Trace Context propagation. `traceparent` MUST be a syntactically valid W3C `traceparent` value when present; strictness of validation: `OPEN: OPEN-17`. Responses SHOULD keep the same trace-id; whether they mint a new parent-id or echo verbatim: `OPEN: OPEN-17`. |
| `deadline` | string (RFC 3339) or `null` | Absolute deadline for processing a **request**. MUST be present (non-null) on requests that can do work. On notifications it is the sender's processing horizon (may be `null` where not meaningful, e.g. `heartbeat`). On responses it echoes the originating request's deadline and MUST NOT be enforced. Deadlines in the past on a fresh request: §6.7.1. Clock-skew/max-horizon sanity bounds: `OPEN: OPEN-17`. |
| `idempotency_key` | string or `null` | Field MUST be present on requests. MUST be a non-empty string on state-mutating durable and external-effect requests (§6.5 legend, §6.9.2); missing/`null` there is `invalid_argument` and the request MUST NOT execute. MUST be `null` on notifications. On responses it echoes the originating request's key (or `null`). Key format/length/retention: `OPEN: OPEN-10`. |
| `labels` | array of strings, possibly empty | Security labels of this message's payload (§6.10.4): subset of `secret`, `tainted`, `pii`, `trusted`. Closed enum — an unknown label value is `invalid_argument`. Empty array `[]` means "no special handling labels", which is **not** the same as `trusted` (trusted is an affirmative host/platform assertion, §6.10.4). |

Meta is not a scratch space: senders MUST NOT put secrets, PII beyond the
payload's own labels, or free-form data in `meta`; receivers MUST NOT
trust `meta` fields for authorization (identity, tenant, scopes are
server/session-resolved, §6.4.5 — `run_id`/`attempt` in meta are
consistency checks against the session binding, not authority).

### 6.3.3 Sequence numbers

1. **Scope:** `seq` is scoped to `(run_id, attempt, direction)`. Each
   direction numbers its own messages independently, starting at **1**,
   increasing by exactly 1 per message sent in that direction (requests,
   notifications, and responses all consume numbers).
2. **New attempt, new space:** when a run restarts as a new `attempt`
   (§6.7.4), both directions restart `seq` at 1. Transport reconnect
   within the same attempt continues the same `seq` space (remote
   profile, §6.7.4); the local profile has no same-attempt reconnect.
   `OPEN: OPEN-04` (confirm seq-scope wording with `04-semantics.md`).
3. Receivers MUST track the highest contiguous `seq` received per
   direction (`last_received_seq`). A message with `seq` ≤
   `last_received_seq` is a duplicate: it MUST be dropped without
   re-execution (for requests, §6.9.3 dedupe may still produce the stored
   response). A gap (`seq` > expected) over the local ordered transport
   indicates loss/desync or a reconnect replay in progress; handling is
   §6.7.4 (remote) or connection failure (local).

### 6.3.4 Unknown fields

Additive evolution within a major version (§6.11) requires tolerant
receivers, but tolerant parsing must not become mass assignment
(harmonized with `04-dev-api.md` §1 strict-validation intent):

1. Receivers MUST ignore unknown fields in `meta`, `params`, and `result`
   objects. **MUST NOT** copy unknown fields into persistent state,
   history events, or downstream calls — only schema-known fields
   (M1 `arp-spec`) are persisted/forwarded.
2. Known fields with wrong types/values MUST be rejected
   (`invalid_argument`), never coerced.
3. Identity/tenant fields supplied by the agent (e.g. any
   `tenant_id`/`workspace_id`/`organization_id`/`user_id` in params)
   MUST NOT be trusted for authorization or persistence under any
   circumstances. Whether their mere presence is itself an error is
   `OPEN: OPEN-08` (this document's default: ignore-for-authority, do not
   persist); SDKs MUST NOT send them.
4. Unknown fields at the envelope top level (outside `jsonrpc`, `id`,
   `method`, `params`, `result`, `error`, `meta`) MUST be ignored.
5. Unknown capability strings (§6.4.3) MUST be ignored. Unknown label
   values MUST NOT be ignored (§6.3.2 — security-closed enum). Unknown
   error codes from a peer MUST be preserved as their string code and
   mapped to the generic exception type by SDKs (§6.8.3).

---

## 6.4 Handshake

### 6.4.1 State machine and the `initialized` gate

```text
        agent                         host
          │  initialize (request)      │
          ├───────────────────────────▶│  PREINIT
          │  initialize (response)     │
          │◀───────────────────────────┤
          │  initialized (notification)│
          ├───────────────────────────▶│  READY ── run.start …
          │        … catalog …         │
          │  shutdown.prepare / close  │  DRAINING → CLOSED
```

1. The **only** message permitted before the exchange completes is the
   `initialize` request/response pair. Any other message before
   `initialized` is a protocol violation (`protocol_error`; the host
   SHOULD close). This binds both peers: the host MUST NOT send
   `run.start` (or anything else) before receiving `initialized`, and
   the agent MUST NOT send any catalog message before sending
   `initialized`.
2. `initialized` is an Agent→Host **notification** (§6.5.4) with
   `params: {}`. On receipt the session is READY and the host proceeds
   with `run.start`/`run.resume` (§6.5.5).
3. Handshake timeout (agent never sends `initialize`, or never sends
   `initialized`): `OPEN: OPEN-02`.
4. On reconnect (remote, §6.7.4) the same handshake repeats;
   `run_context.replay_info` (§6.4.5) tells the agent this is a resume.

### 6.4.2 `initialize` request (Agent→Host)

```json
{
  "jsonrpc": "2.0",
  "id": "init-1",
  "method": "initialize",
  "params": {
    "supported_versions": ["arp/1"],
    "sdk": {
      "name": "@agentstore/agent",
      "version": "0.0.0",
      "language": "typescript",
      "runtime_version": "node 22.x"
    },
    "requested_capabilities": ["durable_replay", "memory", "artifacts"]
  },
  "meta": { "seq": 1, "run_id": null, "attempt": null,
            "step_path": [], "trace": {"traceparent": "00-…"},
            "deadline": "2026-12-09T12:00:00Z",
            "idempotency_key": null, "labels": [] }
}
```

| Field | Type | Rule |
|---|---|---|
| `supported_versions` | string[] | Every `arp/<major>` version this SDK implements, any order. MUST be non-empty. |
| `sdk.name` | string | Canonical package name (`README.md` name table, e.g. `@agentstore/agent`, `agentstore-agent`, `github.com/agentstore/sdk-go`). |
| `sdk.version` | string | SDK package version (semver where the ecosystem uses it). |
| `sdk.language` | string | `typescript` \| `python` \| `go` \| … (registry in M1; unknown values MUST be ignored by the host beyond logging). |
| `sdk.runtime_version` | string | Language runtime version string, informational. |
| `requested_capabilities` | string[] | Capabilities the agent wants (§6.4.3). MAY be empty. Unknown strings ignored (§6.3.4). Requesting a capability grants nothing by itself (§6.4.4). |

Reconnect cursor on remote resume (`last_acked_peer_seq` etc.):
`OPEN: OPEN-04` — the field name/shape for "last host-direction seq I
received" in `initialize` params is not pinned in M0; §6.7.4 defines the
semantics it must carry.

### 6.4.3 Capability registry (v1)

`requested_capabilities` / `granted_capabilities` values are exactly
these strings in `arp/1`:

| Capability | Gates |
|---|---|
| `durable_replay` | `history.read/append`, replay-mode execution (`execution_mode: durable`, §6.4.5) |
| `checkpoint` | `checkpoint.save/load`, `execution_mode: checkpoint` |
| `streaming_model` | streaming `model.generate/embed/rerank` (§6.5.2, §6.6) |
| `streaming_tool` | streaming `tool.call` (§6.6) |
| `memory` | `memory.*` (§6.5.2) |
| `artifacts` | `artifact.*` (§6.5.2) |
| `ui` | `ui.render`, `approval.request`, `input.request`, `notify.user` user-facing surfaces |
| `children` | `run.spawn_child`, `run.await` |
| `a2a` | `agent.call` |
| `triggers` | `trigger.register/unregister`, receiving `trigger.fired` |
| `taint_labels` | Sending/receiving non-empty `labels` (§6.10.4); without it, messages MUST carry `labels: []` and payloads are treated as unlabelled host-side |

Streaming for artifacts/memory export: `OPEN: OPEN-11`.

### 6.4.4 `initialize` response (Host→Agent) and granting

```json
{
  "jsonrpc": "2.0",
  "id": "init-1",
  "result": {
    "selected_version": "arp/1",
    "granted_capabilities": ["durable_replay", "memory"],
    "limits": {
      "max_frame_bytes": 1048576,
      "max_history_events": 100000,
      "max_history_bytes": 268435456,
      "max_inline_payload_bytes": 262144,
      "max_concurrent_commands": 8,
      "rate_limits": { }
    },
    "run_context": { }
  },
  "meta": { "seq": 1, "...": "..." }
}
```

(Numeric values above are illustrative shape only; normative defaults are
`OPEN: OPEN-01` / `OPEN: OPEN-14`.)

| Field | Rule |
|---|---|
| `selected_version` | The single `arp/<major>` both peers will use for this session. MUST be in both the agent's `supported_versions` and the host's supported set (§6.11 — host supports N and N−1). |
| `granted_capabilities` | **Intersection**: `requested ∩ manifest-declared ∩ tenant-tier-entitled ∩ host-supported`. The agent is granted a capability only if all four hold; the host MUST NOT grant an unrequested capability. Order: host emits in registry order (§6.4.3); agents MUST NOT depend on order. |
| `limits.max_frame_bytes` | Hard bound on one JSON frame body (§6.2.1). Breach → `invalid_argument` + close. |
| `limits.max_history_events` / `max_history_bytes` | Durable history size bounds for this run; exceeding at `history.append` is `quota_exceeded`. (Size accounting rules: `04-semantics.md`.) |
| `limits.max_inline_payload_bytes` | Inline payload bound; default **262144 (256 KiB)** where not overridden (§6.10.2). |
| `limits.max_concurrent_commands` | Max in-flight Agent→Host requests the host will admit; excess is `rate_limited`/`quota_exceeded` per §6.8 (choice: `OPEN: OPEN-14`). |
| `limits.rate_limits` | Per-method/per-class buckets. Shape, units, and field names: `OPEN: OPEN-14`. Values here are limits, not quotas consumed; consumption surfaces as `rate_limited` + `retry_after_ms`. |

Calling a method whose gating capability was **not granted** (but which
the host otherwise implements) MUST fail with `permission_denied`.
Calling a method the host does not implement at all MUST fail with
`unsupported` (§6.4.6). The distinction is deliberate: agents feature-check
`granted_capabilities` and MUST treat `permission_denied` as "not
available in this run", not as a transient.

`run_context` is specified in §6.4.5. If no version intersects, the host
MUST respond with the §6.8 error envelope code `unsupported`
(`details.supported_versions` listing the host's versions) and close the
transport after the response. If the session cannot be bound to a run
(bad/revoked token remotely, tenant mismatch), the host MUST fail the
handshake with `unauthenticated` or `not_found` respectively
(no-existence-leak harmonization, `04-dev-api.md` §1) and close.

### 6.4.5 `run_context` (inside the initialize result)

The host is the authority for every field. The agent MUST treat
`run_context` as read-only session truth and MUST echo `run_id`/
`attempt` in `meta` thereafter (§6.3.2).

```json
"run_context": {
  "run_id": "7f3c…",
  "attempt": 1,
  "agent_id": "com.example.agent",
  "agent_version": "1.4.0",
  "source": "production",
  "dry_run": false,
  "locale": "en-US",
  "timezone": "UTC",
  "granted_scopes": ["calendar:read", "tools:weather"],
  "budget_snapshot": { },
  "parent_run_id": null,
  "root_run_id": "7f3c…",
  "trigger_event": null,
  "execution_mode": "durable",
  "replay_info": {
    "is_replay": false,
    "history_event_count": 0,
    "resume_seq": 1
  }
}
```

| Field | Type | Rule |
|---|---|---|
| `run_id` | string | Opaque run identity (platform ids are UUIDs; ARP treats it as opaque). |
| `attempt` | integer ≥ 1 | Execution attempt (§6.7.4). |
| `agent_id`, `agent_version` | string, string | The pinned agent and exact version being run (published versions immutable, README invariants). |
| `source` | enum | **Exactly** `production` \| `developer_test` \| `preview` \| `eval` \| `reviewer` (ADR-0008, README). Set by the host/launcher, never by the agent. Only `production` counts toward storefront stats (host-side rule, `05-release-pipeline.md` §12); `preview` runs come only from named-tester channels. Agents MUST NOT behave differently in ways that misrepresent source (e.g. a test flag that suppresses logging) — source-keyed host policy (budgets, approval bypass in dev, metering) is host-enforced. |
| `dry_run` | boolean | When true, side-effecting operations follow host dry-run policy (`04-semantics.md`; e.g. eval harness). The agent MUST still issue the same protocol messages; the host simulates/refuses effects and marks results accordingly (`OPEN: OPEN-08` — how dry-run outcomes are flagged in results). |
| `locale`, `timezone` | string, IANA tz name | Presentation/context hints; all wire timestamps remain RFC 3339 UTC (§6.3.2 deadlines, trigger/timer times). |
| `granted_scopes` | string[] | **Names only.** E.g. `calendar:read`. MUST NOT contain values, tokens, URLs with credentials, or secret material. Host checks scope use server-side per message. |
| `budget_snapshot` | object | Host-computed snapshot at session start (shape: `OPEN: OPEN-15`; amounts are integer minor units, currency explicit — ADR-0009/README). Live changes arrive via `budget.*` results and `budget.warning` (§6.5). |
| `parent_run_id` | string \| null | Spawning run for child runs; `null` for roots. For `continue_as_new` successors see GT-9 (§6.13.3) — lineage field mapping: `OPEN: OPEN-24`. |
| `root_run_id` | string | Topmost run of the spawn tree; equals `run_id` for roots. Preserved across `continue_as_new`. |
| `trigger_event` | object \| null | The event that started this run (trigger-fired payload snapshot), if any. Shape: `OPEN: OPEN-08`. |
| `execution_mode` | `durable` \| `checkpoint` | `durable` = replay-based (history/`history.*`), `checkpoint` = snapshot-based (`checkpoint.*`). Granted capability must match (`durable_replay`/`checkpoint`). Calling checkpoint APIs in durable mode (or vice versa): error code choice `OPEN: OPEN-24` (this doc's default: `permission_denied` since the capability isn't granted for this run). Full semantics in `04-semantics.md`. |
| `replay_info.is_replay` | boolean | True when this session resumes a run with existing history/checkpoint state. |
| `replay_info.history_event_count` | integer ≥ 0 | Host's count of durable history events at handshake. |
| `replay_info.resume_seq` | integer ≥ 1 | Proposed meaning: the next Agent→Host transport `seq` the host expects in this attempt (i.e. last received + 1; `1` on a fresh attempt). Confirmation/alteration: `OPEN: OPEN-04`. |

**Tenancy (binding).** Consumer runs partition by `workspace_id`;
publisher/test runs (portal, preview, eval, reviewer) partition by
`organization_id` (ADR-0010, README). The tenant is bound to the session
server-side (sandbox spawn context locally; run-scoped token remotely)
and is **not** an agent-supplied field in `initialize` or any message.
History/checkpoint/memory/artifact/secret/budget lookups are keyed
`(tenant_kind, tenant_id, run_id)` host-side (`02-architecture.md`);
an agent presenting another run's id MUST receive `not_found` semantics,
never data. Cross-tenant reads are a protocol-security failure (§6.12).

### 6.4.6 Unknown capabilities and methods

1. Unknown capability string in `requested_capabilities`: ignored
   (§6.3.4). It is not an error and not granted.
2. Unknown **method** (well-formed, not in the registry): the receiver
   MUST respond (if it is a request) with error code `unsupported`
   (JSON-RPC `-32601`, §6.8.2) and MUST keep the session open. Unknown
   notifications MUST be dropped silently (counted/logged host-side).
3. A method this host implements but the run's capability set does not
   grant: `permission_denied` (§6.4.4), session stays open.
4. Methods added in later minor revisions within `arp/1` (§6.11) are
   safe precisely because of rules 2–3: an old peer answers `unsupported`
   and the new-feature call site degrades.

---

## 6.5 Message catalog (complete, closed)

The registry below is **closed**: these 72 method names (71 catalog
methods + `initialize`) are the entire `arp/1` surface. Responses are
JSON-RPC responses, not methods, and are not counted. Direction labels:
**A→H** agent-to-host, **H→A** host-to-agent.

| Group | Count |
|---|---|
| `initialize` (handshake, §6.4) | 1 |
| Agent→Host requests (§6.5.1–§6.5.3) | 45 |
| Agent→Host notifications (§6.5.4) | 8 |
| Host→Agent requests (§6.5.5) | 5 |
| Host→Agent notifications (§6.5.6) | 9 |
| Streaming quartet, bidirectional (§6.5.7) | 4 |
| **Total distinct method names** | **72** |

Legend for the Idempotency column: **DUR** = state-mutating durable
request, `meta.idempotency_key` REQUIRED (§6.9.2); **EXT** =
external-effect/cost request, key REQUIRED; **RO** = read-only, key
SHOULD be `null`; **OPT** = honoured if present, not required;
**PEND** = pending pattern (request returns a pending id immediately;
completion arrives as a Host→Agent notification — §6.5.0). Full param/
result JSON schemas are M1 `arp-spec` artefacts (`OPEN: OPEN-08`); the
tables pin purpose, key params, result, and error semantics.

### 6.5.0 Common catalog conventions

1. `params`/`result` are objects (§6.3.1). Field-level types are
   M1-pinned (`OPEN: OPEN-08`); where this doc names types (e.g. integer
   minor units, RFC 3339, label arrays) they are normative.
2. **Pending pattern.** For `approval.request`, `input.request`,
   `signal.wait`, `run.await`: the request durably registers a wait and
   returns immediately with a pending id and `status: "pending"` (or an
   already-terminal status if the outcome is already known). Completion
   is delivered by the paired Host→Agent notification. Whether the SDK
   surface blocks the user coroutine on this is a Layer 1 concern
   (`05-api-design.md`); the wire is non-blocking so that deadlines,
   heartbeats, and `query.invoke` remain live during human waits.
   `OPEN: OPEN-09` (if `04-semantics.md` instead chooses blocking
   requests, this subsection and GT-2/GT-5 change together).
3. **Terminal requests** `run.complete`, `run.fail`,
   `run.continue_as_new` end the run's execution (semantics in
   `04-semantics.md`). After a successful terminal response, the agent
   MUST NOT send further catalog requests on this session except
   idempotent replays; the host MUST reject post-terminal requests with
   `conflict` (replay of the same terminal request with the same
   idempotency key returns the stored response, §6.9.3).
4. Every request is subject to capability gating (§6.4.4), deadline
   (§6.7.1), labels (§6.10.4), and rate limits (§6.4.4) unless a row says
   otherwise. Error rows say "common" = `invalid_argument`,
   `rate_limited`, `quota_exceeded`, `deadline_exceeded`, `cancelled`,
   `unavailable`, `internal` (§6.8) in addition to row-specific codes.
5. Audit: hosts MUST audit (server-side, tamper-evident) at minimum:
   `tool.call`, `model.*` (cost-bearing), `approval.*`, `input.*`,
   `secret.get` (allow **and** deny), `budget.reserve/release/split`,
   `memory.export`, `artifact.put/delete`, `agent.call`,
   `run.spawn_child`, terminal requests, and every `permission_denied`/
   `taint_violation`. Audit records carry run/attempt/step_path/trace
   and a safe input summary — never payloads labelled `secret` (§6.12).

### 6.5.1 Durable execution: history, checkpoint, steps (A→H requests)

| Method | Purpose & key params | Result | Errors / idem. |
|---|---|---|---|
| `history.read` | Read durable history events (replay mode). Params: `{after_event_seq?, limit?, step_path?}` — field names `OPEN: OPEN-03`. | `{events: [...], next_after_event_seq?, has_more, history_event_count}`; events are host-recorded, opaque-typed per `04-semantics.md` | RO. `permission_denied` (no `durable_replay`), `not_found` (run mismatch), `history_gap` (cursor pruned/expired → snapshot recovery, §6.8), common |
| `history.append` | Append agent-recorded history events. Params: `{events: [{kind, step_path, payload, labels?}]}` (event `kind` registry: `04-semantics.md`). | `{event_seqs: [...]}` host-assigned, monotonic per run | DUR. `conflict` if an event position already exists with different content under same key (§6.9.3), `quota_exceeded` (history bounds), common |
| `checkpoint.save` | Persist an opaque checkpoint (checkpoint mode). Params: `{payload}` inline or `{$artifact,…}` spillover (§6.10.2), `{format_version}` | `{checkpoint_id, sha256, bytes}` | DUR. `permission_denied` (no `checkpoint`), `payload_too_large` beyond checkpoint-store caps (`OPEN: OPEN-24`), common |
| `checkpoint.load` | Load latest (or addressed) checkpoint. Params: `{checkpoint_id?}` | `{checkpoint_id, payload|\$artifact, sha256, bytes, format_version}` | RO. `not_found`, `checkpoint_invalid` (corrupt/version-skew) |
| `step.begin` | Open a durable step. Params: `{step_id?, name, kind?, parent_step_path?}` (`step_id` host-assigned if omitted — `OPEN: OPEN-08`) | `{step_id, step_path}` | DUR. Common |
| `step.update` | Progress/health update inside an open step. Params: `{step_id, progress?, message?}` field shapes `OPEN: OPEN-08`. **Ephemeral**: MUST NOT be relied on for durable semantics; host MAY coalesce/drop progress content (but MUST still respond) | `{}` (acknowledged) | OPT (`OPEN: OPEN-10`). Unknown `step_id` → `not_found` |
| `step.end` | Close a step. Params: `{step_id, outcome: completed\|failed\|cancelled, result_summary?, error?}` (summary only; the durable result proper is recorded via history/tool results per `04-semantics.md`) | `{}` | DUR. `conflict` (already ended with different outcome), common |

### 6.5.2 Tools, models, human interaction, user output (A→H requests)

| Method | Purpose & key params | Result | Errors / idem. |
|---|---|---|---|
| `tool.call` | Invoke a granted tool via the host tool gateway. Params: `{tool_id, args, stream?, initial_stream_credits?, approval_id?, timeout?}` (`timeout` relative-vs-deadline-only: `OPEN: OPEN-08` — meta `deadline` is authoritative). Args are ARP JSON, validated by host against the tool's declared schema before dispatch | Non-streaming: `{result, labels?, usage?}`. Streaming (`streaming_tool` granted and `stream:true`): `{stream_id, streaming:true}` then §6.6 chunks | EXT (gateway MUST receive the idempotency key, §6.9.4). `permission_denied` (tool/scope not granted), `not_found` (unknown tool), `invalid_argument` (args schema), `taint_violation` (labels vs tool's declared data classes, §6.10.4), `unavailable`/`deadline_exceeded` (downstream, `cause` distinguishes), common |
| `tool.cancel` | Cancel an in-flight `tool.call`. Params: `{target_id}` — target identification (agent's JSON-RPC `id` vs host `call_id`): `OPEN: OPEN-23` (this doc's default: the JSON-RPC `id` the agent SDK assigned, which it knows before any response) | `{cancelled: true\|false}` (`false` = already finished/unknown; not an error) | OPT. Cancelling is naturally idempotent; a `cancelled` error (§6.8) is delivered to the original `tool.call` waiter |
| `model.generate` | Text generation via host model gateway. Params: `{model?, messages/prompt, tools?, stream?, initial_stream_credits?, max_output_tokens?, labels?}` — **ARP-canonical shapes only**, no vendor wire format (§6.1.2); canonical message schema: `OPEN: OPEN-08`. `model` is a host-routed logical alias, not a vendor name, unless the manifest declares provider pinning | `{content, finish_reason?, usage?, model_ref?}` or streaming `{stream_id,…}` (`streaming_model`) | EXT. `permission_denied` (model/budget), `budget_exceeded`, `taint_violation` (§6.10.4), `invalid_argument`, `unavailable` (provider down, retryable), common |
| `model.embed` | Embeddings. Params: `{model?, inputs: [...], labels?}` | `{vectors: [...], usage?}` | EXT. As `model.generate` minus streaming in v1 (streaming embed: `OPEN: OPEN-11`) |
| `model.rerank` | Reranking. Params: `{model?, query, documents: [...]}` | `{ranked: [{index, score}]}` preserving input indices | EXT. As `model.generate` |
| `model.count_tokens` | Token counting for a (model, input). Params: `{model?, input}` where `input` uses the same canonical shape as generate (`OPEN: OPEN-08`) | `{tokens: integer}` | RO (host MAY still rate-limit). `invalid_argument` (unencodable input) |
| `approval.request` | Request human approval for a scoped action/scope-set. Params: `{prompt (plain language), scopes?, risk_summary?, approval_id?}`; expiry = deny (platform kernel rule, `05-release-pipeline.md` §1). Expiry field/shape: `OPEN: OPEN-08` | PEND: `{approval_id, status: pending}` | DUR. `permission_denied` (scope not grantable), `taint_violation` (labelled secret in prompt), common. Resolution via `approval.resolved` (§6.5.6) |
| `input.request` | Request structured/end-user input. Params: `{prompt, input_schema (JSON-Schema-like, §6.10.1 restrictions), input_id?}` | PEND: `{input_id, status: pending}` | DUR. `invalid_argument` (schema outside allowed subset), common. Resolution via `input.provided` |
| `ui.render` | Render an S-UI payload to the user surface. Params: `{render_id?, ui (S-UI component tree per 05-api-design), step_path?}` | `{render_id}` acknowledged | OPT (`OPEN: OPEN-10`). `permission_denied` (no `ui`), `invalid_argument` (payload outside S-UI schema). Ephemeral: a replayed render re-renders under the same `render_id` if supplied |
| `notify.user` | Send a user-visible notification. Params: `{message (plain text), severity?, render_id?}` (severity enum: `OPEN: OPEN-08`) | `{notification_id}` | EXT (user-visible duplicate suppression needs the key, §6.9.4). `permission_denied` (no `ui`) |

### 6.5.3 Data, timers, multi-agent, budget, secrets, triggers, terminal (A→H requests)

| Method | Purpose & key params | Result | Errors / idem. |
|---|---|---|---|
| `memory.get` | Read a memory entry. Params: `{key, namespace?}` (default namespace: `OPEN: OPEN-12` — memory scoping tenant/agent/run) | `{key, value, version, labels}` — `version` is the CAS token | RO. `not_found`, common |
| `memory.put` | Write an entry. Params: `{key, value, namespace?, expected_version?, create_only?, ttl?}` (fields beyond key/value: `OPEN: OPEN-08`/`OPEN-12`) | `{key, version}` | DUR. `precondition_failed` (expected version mismatch / exists under `create_only`) |
| `memory.cas` | Compare-and-swap. Params: `{key, expected_version, value, namespace?}` | `{key, version}` (new version) | DUR. `precondition_failed` on mismatch (retryable=false; app-level retry with fresh read) |
| `memory.delete` | Delete an entry. Params: `{key, namespace?, expected_version?}` | `{deleted: boolean}` (absent key is `deleted:false`, not an error) | DUR |
| `memory.query` | Query entries by predicate. Params: `{predicate, namespace?, limit?, cursor?}` — predicate language: `OPEN: OPEN-08` | `{items: [{key, value, version}], next_cursor?}` | RO. `invalid_argument` (predicate outside allowed language) |
| `memory.list` | List entry keys/metadata. Params: `{namespace?, prefix?, limit?, cursor?}` | `{items: [{key, version, …}], next_cursor?}` — whether values are included: `OPEN: OPEN-12` (default: metadata only) | RO |
| `memory.export` | Export a memory scope (snapshot). Params: `{namespace?, cursor?, format?}` | `{export_id}` and/or artifact reference / stream (`OPEN: OPEN-11`/`OPEN-12`) | DUR+EXT. `permission_denied` (export needs scope+policy, §6.12), `taint_violation` |
| `artifact.put` | Store a blob. Params: `{content}` inline **or** streaming (`stream:true` → `stream_id`, §6.6) **or** `{$artifact,…}` is *only* a spillover reference produced by a sender (§6.10.2), plus `{media_type?, filename?, labels?}` (`filename` is display metadata only, never a path) | `{artifact_id, sha256, bytes}` | DUR. `quota_exceeded` (storage caps: `OPEN: OPEN-12`), common |
| `artifact.get` | Fetch a blob. Params: `{artifact_id}` | `{content\|$artifact-ref, sha256, bytes, media_type?, labels}` — receiver MUST verify sha256/bytes (§6.10.2). Delivery for large/host-produced payloads (pull vs stream vs signed URL): `OPEN: OPEN-12` (signed URLs would leave the ARP boundary; default in this doc: via ARP only) | RO. `not_found` (incl. cross-tenant, no leak) |
| `artifact.list` | List artifacts. Params: `{cursor?, limit?, prefix?}` | `{items: [{artifact_id, sha256, bytes, media_type, created_at}], next_cursor?}` | RO |
| `artifact.delete` | Delete an artifact. Params: `{artifact_id}` | `{deleted: boolean}` | DUR |
| `timer.start` | Schedule a durable wake-up. Params: `{timer_id?, wake_at (RFC 3339), delay_ms?}` — exactly one of them; which field names win: `OPEN: OPEN-08` (this doc: `wake_at` preferred, `delay_ms` alternative) | `{timer_id, wake_at}` | DUR. `invalid_argument` (past time / both forms), `quota_exceeded` (concurrent timers cap: `OPEN: OPEN-12`) |
| `timer.cancel` | Cancel a pending timer. Params: `{timer_id}` | `{cancelled: true\|false}` (already fired → `false`) | DUR |
| `signal.wait` | Register a durable wait for a named signal. Params: `{signal_name, wait_id?}` | PEND: `{wait_id, status: pending}` (or terminal if already delivered per buffer rules in `04-semantics.md` — `OPEN: OPEN-09`) | DUR. Resolution via `signal.deliver` |
| `signal.send` | Send a named signal. Params: `{signal_name, target?, payload, labels?}` — target addressing (self/parent/child/broadcast): `OPEN: OPEN-23` | `{delivered?, queued?}` counts are best-effort (`OPEN: OPEN-08`) | DUR. `permission_denied` (target not in spawn tree), `not_found` (unknown child run — no leak) |
| `run.spawn_child` | Spawn a child run. Params: `{agent_ref?, input, budget_share?, labels?}` — same-agent vs cross-agent addressing and version pinning: `OPEN: OPEN-23` | `{child_run_id}` | DUR+EXT. `permission_denied` (no `children`), `budget_exceeded` (share > parent remaining), common |
| `run.await` | Await a child. Params: `{child_run_id, timeout?}` (timeout semantics: `OPEN: OPEN-08`; meta deadline still applies) | PEND: `{child_run_id, status: pending}`; if already finished, `{status: completed\|failed\|cancelled, outcome?}` immediately | DUR. `not_found` (not my child), common. Resolution via `child.completed` |
| `agent.call` | Synchronous agent-to-agent call (spawn+await fused). Params: `{agent_ref, input, budget_share?, labels?}` | `{output, usage?}` | EXT. `permission_denied` (no `a2a`), `budget_exceeded`, `deadline_exceeded`, common. Child linkage rules as `run.spawn_child` |
| `budget.query` | Read current budget. Params: `{}` | `{budget_snapshot}` (§6.4.5 shape, `OPEN: OPEN-15`) | RO |
| `budget.reserve` | Reserve funds for upcoming spend. Params: `{amount_minor, currency, purpose?}` (unit field naming: `OPEN: OPEN-15`) | `{reservation_id, budget_snapshot}` | DUR. `budget_exceeded`, `invalid_argument` (non-positive/non-integer) |
| `budget.release` | Release a reservation (in whole or part). Params: `{reservation_id, amount_minor?}` (omit = full release) | `{budget_snapshot}` | DUR. `not_found` (unknown reservation), `conflict` (double release with different key) |
| `budget.split` | Carve a share to a child/recipient. Params: `{child_run_id\|recipient, amount_minor, currency}` | `{transfer_id?, child_budget_snapshot, budget_snapshot}` (fields: `OPEN: OPEN-15`) | DUR. `budget_exceeded` (share > unreserved parent balance), `permission_denied` |
| `secret.get` | Fetch a granted secret value by logical name. Params: `{secret_name, purpose?}` — name only; the agent never supplies a store path/URL | `{value, labels: ["secret", …]}` | RO (audited every attempt). **Existence-hiding:** not-granted and non-existent MUST both return `permission_denied`; `taint_violation` when the requesting step's labels/policy forbid secret materialisation (`OPEN: OPEN-15` enforcement points, `06-security-model.md`). Value MUST be redacted from logs/errors (§6.12) |
| `trigger.register` | Register a durable trigger for this agent/run. Params: `{trigger_spec}` — spec grammar (schedule/webhook/event filter): `OPEN: OPEN-08` | `{trigger_id}` | DUR. `permission_denied` (no `triggers`), `invalid_argument` (spec outside grammar) |
| `trigger.unregister` | Remove a trigger. Params: `{trigger_id}` | `{unregistered: true\|false}` | DUR |
| `run.complete` | Terminate run successfully. Params: `{output_summary?}` (full output delivery path: `OPEN: OPEN-08`, `04-semantics.md`) | `{}` | DUR. Post-terminal rules §6.5.0(3) |
| `run.fail` | Terminate run as failed. Params: `{code (§6.8 closed set), message (safe, no internals), details?}` | `{}` | DUR. Agent-supplied `code` outside §6.8 → `invalid_argument` (host records `internal` instead and flags the agent) |
| `run.continue_as_new` | End this run and start a successor with transferred state. Params: `{input?, state}` where `state` is inline payload, `{$artifact,…}`, or checkpoint id (`OPEN: OPEN-24` limits/format) | `{new_run_id}` | DUR. `quota_exceeded` (state size), common. GT-9 |

### 6.5.4 Agent→Host notifications (no response)

| Method | Purpose & key params | Semantics |
|---|---|---|
| `initialized` | Handshake gate (§6.4.1). Params `{}` | MUST be the agent's first post-handshake message; host MUST NOT act before it |
| `log` | Application log line. Params: `{level, message, fields?}` (level enum: `OPEN: OPEN-08`) | Ephemeral, ordered while connected; host MUST scan/redact (§6.12), MUST NOT persist labelled-`secret` content verbatim. Loss on crash is acceptable and MUST NOT be presented as durable |
| `metric` | Counter/gauge/histogram sample. Params: `{name, value, dimensions?}` — `dimensions` (string map) is **not** `meta.labels` (security labels); naming chosen to avoid collision, confirm in M1 (`OPEN: OPEN-08`) | Ephemeral observability; host MAY aggregate/drop under load |
| `span` | Span event. Params: `{name, traceparent?, start?, end?, attributes?}` | W3C-aligned (§6.3.2); observability only, no execution effect |
| `event.emit` | Fire-and-forget app event. Params: `{event_name, payload}` | **Ephemeral by default** — durable recording requires `history.append`. Whether hosts persist `event.emit` for audit: `OPEN: OPEN-10` |
| `error.report` | Non-terminal error signal. Params: `{error (§6.8 envelope, redacted), step_path?}` | Observability/audit feed; does not fail the run or the step by itself |
| `heartbeat` | Liveness (§6.7.3). Params: `{}` (meta `seq`/`deadline` carry the timing) | Agent process alive. Cadence/timeout: `OPEN: OPEN-06` |
| `status.set` | Advisory display status. Params: `{status}` (enum values: `OPEN: OPEN-19` — host run state remains authoritative; agent status MUST NOT drive lifecycle transitions) | Display only |

Notifications with unknown names are dropped (§6.4.6). Notifications
MUST carry `idempotency_key: null` (§6.3.2).

### 6.5.5 Host→Agent requests (agent responds)

| Method | Purpose & key params | Result / semantics |
|---|---|---|
| `run.start` | Begin a fresh run. Params: `{run_id, attempt, input, step_path: []}` — `input` is the initial task/user input as JSON | `{}` accepted. MUST be sent only after `initialized`. Duplicate `run.start` for same `(run_id, attempt)` → stored ack/`conflict` per §6.9.3 |
| `run.resume` | Resume after crash/pause/reconnect. Params: `{run_id, attempt, replay_info, checkpoint_ref?}` (`replay_info` mirrors §6.4.5; checkpoint ref form: `OPEN: OPEN-08`) | `{}` accepted; agent then replays/reads history or loads checkpoint per `execution_mode` |
| `query.invoke` | Invoke an agent-registered query handler (debug console / Dev Console, `04-semantics.md`). Params: `{query_name, payload}` — registration/discovery of handlers: `OPEN: OPEN-19` | `{payload}` or `unsupported` if no such handler; `unavailable` if agent cannot serve concurrently. Queries MUST NOT mutate agent state; host MUST treat query results as untrusted debug data |
| `ping` | Liveness probe (§6.7.3). Params `{}` | `{}` (pong semantics). No state effect |
| `shutdown.prepare` | Graceful shutdown warning. Params: `{reason, grace_deadline (RFC 3339)}` | `{ready: boolean}` — agent reports whether it has flushed/quiesced; after `grace_deadline` host escalates per §6.7.2 (SIGKILL locally / transport close remotely) |

### 6.5.6 Host→Agent notifications (no response)

| Method | Purpose & key params | Semantics |
|---|---|---|
| `timer.fired` | Timer expiry. Params: `{timer_id, fired_at, wake_at}` | Resolve `timer.start`. Duplicate delivery MUST be deduped by SDK on `timer_id` (§6.9.1) |
| `signal.deliver` | Signal arrival. Params: `{signal_id, signal_name, payload, sender_run_id?, labels?}` | Resolve `signal.wait`. `signal_id` is the dedupe key across reconnect replay |
| `approval.resolved` | Approval outcome. Params: `{approval_id, decision: approved\|denied\|expired, reason?}` | Resolve `approval.request`. Expiry = deny semantics |
| `input.provided` | User/system input arrived. Params: `{input_id, value, labels?}` | Resolve `input.request` |
| `child.completed` | Child finished. Params: `{child_run_id, outcome: completed\|failed\|cancelled, result_summary?, error?}` | Resolve `run.await` (and informational for `agent.call` parents). Full child output retrieval path: `OPEN: OPEN-08` |
| `trigger.fired` | Trigger fired. Params: `{trigger_id, event_id, fired_at, payload}` | Starts/continues work per `04-semantics.md`; `event_id` is dedupe key (at-least-once firing, §6.9) |
| `budget.warning` | Budget threshold crossed. Params: `{budget_snapshot, threshold?}` (threshold semantics: `OPEN: OPEN-15`) | Advisory; agent SHOULD wind down optional spend. Not a denial by itself |
| `pause` | Host asks agent to park execution. Params: `{reason}` | Agent MUST park at next step boundary (`04-semantics.md`). There is **no** paired resume notification in `arp/1` — resumption is `run.resume` (§6.5.5). Confirm: `OPEN: OPEN-19` |
| `cancel` | Cooperative cancellation. Params: `{grace_deadline (RFC 3339, REQUIRED), reason?}` | §6.7.2 in full: stop new work, cancel in-flight calls (`tool.cancel`/stream cancel), terminate steps, end with `run.fail{code: "cancelled"}` (or `run.complete` if already finished), exit before `grace_deadline` |

### 6.5.7 Streaming quartet (bidirectional, §6.6)

Stream messages are **notifications** correlated by `stream_id`; the
stream is initiated by the producer's response to the originating request
(`{stream_id, streaming: true}` — producer is the host for
`model.*`/`tool.call` streams, the agent for `artifact.put`/export-style
streams) and governed by §6.6.

| Method | Direction | Key params | Semantics |
|---|---|---|---|
| `stream.chunk` | producer→consumer | `{stream_id, chunk_seq (0-based, contiguous), data (JSON value), labels?}` | One chunk. `chunk_seq` starts at 0 and increments by 1 (§6.6). `data` MUST respect chunk cap or be artifact-spilled (§6.6) |
| `stream.end` | producer→consumer | `{stream_id, chunk_count?, sha256?, reason: completed\|cancelled\|failed\|quota_exceeded, usage?}` (`usage` placement: `OPEN: OPEN-11`) | Terminal for the stream. A stream without `stream.end` is incomplete; partial data MUST NOT be treated as a completed result |
| `stream.credit` | consumer→producer | `{stream_id, chunk_credits?, byte_credits?}` (delta vs cumulative encoding: `OPEN: OPEN-11` — this doc's default: **additive deltas**) | Replenishes flow-control credits (§6.6) |
| `stream.cancel` | consumer→producer (either peer MAY abort) | `{stream_id, reason}` | Producer MUST stop sending promptly and MUST send `stream.end{reason:"cancelled"}` unless transport is dead (§6.6) |

---

## 6.6 Credit-based flow control (streaming)

Applies to every stream (§6.5.7). Credit is the consumer's explicit
permission for the producer to send; it exists so a fast producer cannot
overwhelm a slow sandbox consumer (or vice versa) regardless of transport
buffering.

1. **Initial credits.** When initiating a stream the consumer grants
   initial credits: on the originating request (`initial_stream_credits:
   {chunks, bytes}` for host-produced streams) or in the producer's
   initiation response for agent-produced streams. If the consumer omits
   them, defaults apply: `OPEN: OPEN-11` (numeric defaults not pinned in
   M0; Layer 0 MUST have finite defaults, never infinite).
2. **Hard bound.** The producer MUST NOT send a `stream.chunk` if chunk
   credits are exhausted, nor a chunk whose byte cost exceeds remaining
   byte credits. Byte cost = UTF-8 length of the serialized `data` value
   (canonicalization for counting: `OPEN: OPEN-11`).
3. **Exceeding credits** is a protocol violation by the producer. The
   consumer MUST terminate the stream: send `stream.cancel
   {reason: "quota_exceeded"}`, discard the stream's partial result, and
   surface error code `quota_exceeded` to the awaiting operation. A
   wholesale producer that exceeds credits repeatedly MAY have its
   session closed (`protocol_error`) — a hostile/buggy peer MUST NOT be
   able to convert flow-control violations into unbounded memory use.
4. **Replenishment.** The consumer replenishes with `stream.credit`
   notifications. Credits are additive deltas (`OPEN: OPEN-11` to
   confirm vs cumulative-until counters). The producer MAY pause between
   chunks indefinitely when credits are 0; stream deadlines (§6.7.1)
   still apply to the originating operation.
5. **Chunk numbering.** `chunk_seq` is 0-based and contiguous per
   `stream_id`. A gap or duplicate (other than reconnect replay of the
   same `seq`-level message, §6.7.4) is `protocol_error` for the stream:
   cancel it as in rule 3 with reason `protocol_error`.
6. **Chunk size cap.** Default maximum encoded chunk payload is
   **64 KiB (65536 bytes)**. The negotiated home of this limit (within
   `limits` vs `rate_limits`) is `OPEN: OPEN-01`; absent negotiation the
   default applies. A payload larger than the cap MUST be spilled via
   artifact reference (§6.10.2) — either as the `data` of a chunk
   (`{$artifact, sha256, bytes}`) or by putting the whole stream payload
   in an artifact and ending the stream with a reference in
   `stream.end` (`OPEN: OPEN-11` which placement wins per method — M1
   schemas decide per method).
7. **Cancel semantics.** Either peer MAY `stream.cancel` at any time.
   The producer MUST then stop as promptly as its platform allows and
   send `stream.end{reason:"cancelled"}` if the transport survives. The
   consumer MUST discard partial results of cancelled streams unless the
   method's schema explicitly defines resumable partials (none in v1).
   Originating-operation cancellation (§6.7.2) cancels all its streams.
8. **Limits interaction.** `max_frame_bytes` (§6.4.4) still bounds every
   individual frame; a chunk frame is one frame. `max_concurrent_commands`
   counts an open stream as one in-flight command until `stream.end`.
9. **Crash cleanup.** Streams are bound to `(run_id, attempt, session)`.
   Process death or transport close aborts all open streams; partial
   streamed artifact uploads MUST NOT be promoted to readable artifacts
   (quarantine/delete: retention detail `OPEN: OPEN-12`). On resume, a
   stream is restarted or failed by the originating operation's replay
   rules (`04-semantics.md`), never silently continued from a partial
   chunk log held only in the dead process.

---

## 6.7 Deadlines, cancellation, heartbeats, reconnect

### 6.7.1 Deadlines

1. Every request carries `meta.deadline` (RFC 3339, §6.3.2). The
   responding peer MUST check it before executing: a request arriving
   already past deadline MUST NOT execute and MUST fail with
   `deadline_exceeded` — **except** idempotent replay (§6.9.3): if the
   `(run_id, idempotency_key)` is already recorded, the stored result is
   returned regardless of the new request's deadline.
2. During a long operation the executor SHOULD abort at the deadline and
   return `deadline_exceeded`. Abort-check frequency for CPU-bound agent
   code is a Layer 1 concern (`OPEN: OPEN-06` folds heartbeat cadence
   here too); the wire contract is only that post-deadline completion is
   not guaranteed and MUST NOT be assumed by either peer.
3. Effects already committed before the deadline are not rolled back by
   deadline expiry (durable state: transactional dedupe, §6.9.3;
   external effects: §6.9.4). `deadline_exceeded.retryable` is set by the
   host per-instance (§6.8): true only when nothing was committed.
4. Streaming operations: the originating request's deadline bounds the
   whole stream, not each chunk. Producers MUST stop at the deadline and
   end streams with `reason:"failed"` + `deadline_exceeded` context in
   the originating response/error path.

### 6.7.2 Cancellation (cooperative, then forced)

1. Host→Agent `cancel {grace_deadline}` (§6.5.6) is **cooperative**:
   the agent MUST stop starting new work, cancel in-flight tool/model/
   stream operations (`tool.cancel`, `stream.cancel`), unwind steps
   (saga compensations per `04-semantics.md` are the one permitted
   continuation), terminate the run (`run.fail` with `cancelled`, or
   `run.complete` if genuinely already complete), and exit — all before
   `grace_deadline`.
2. After `grace_deadline` the host escalates: for platform-sandboxed
   agents, SIGKILL to the sandbox process (then sandbox teardown); for
   remote publisher-hosted agents the host closes the transport and
   fences the attempt (it cannot SIGKILL a publisher's process —
   `OPEN: OPEN-07`). Requested-but-not-received terminations are
   recorded host-side as the cancelled outcome.
3. **Stop-latency bound (reference, not a new number):** platform kill
   propagation for suspended/revoked versions targets ≤30 s from kernel
   commit to in-flight run stop (`docs/portal/05-release-pipeline.md`
   §13, "measured per event; breach alerts ops"). ARP's `grace_deadline`
   mechanism must fit inside host policy bounds set by
   `04-semantics.md`; the default grace value itself is
   `OPEN: OPEN-07`.
4. Agent-initiated cancellation of its own in-flight calls uses
   `tool.cancel`/`stream.cancel` (§6.5.2/§6.5.7) — distinct from
   host→agent whole-run `cancel`.
5. A second `cancel` for an already-terminating run is a no-op
   acknowledgement from the host's perspective; agents MUST tolerate
   duplicate `cancel` notifications (dedupe by session state, §6.9.1).

### 6.7.3 Heartbeats and `ping`

1. While an agent process is alive and READY, the agent SDK SHOULD send
   `heartbeat` notifications periodically, **especially** during long
   synchronous work (tool/model calls in flight, CPU-bound steps) where
   no other message flows. The host MAY also probe with `ping` requests
   (§6.5.5); the agent MUST answer promptly (Layer 0 level, even if user
   code is busy — `ping` handling MUST NOT require the step loop).
2. Cadence, timeout multiplier, and the exact silence that constitutes
   death: `OPEN: OPEN-06`. Semantics regardless of numbers:
   `heartbeat_timeout` is a **host-side classification** of a dead
   attempt (recorded as the run's failure code + audit), delivered to no
   live peer. It aborts open streams (§6.6.9), releases session-level
   leases, and makes the run eligible for restart as a new attempt
   (`run.resume` after re-handshake, §6.7.4).
3. Process liveness ≠ run state: a run parked in `waiting_input`/
   `sleeping` with a live process still heartbeats; a checkpoint-mode
   run whose process was suspended/reaped by the host is **not** subject
   to heartbeat timeout (there is no process to heartbeat) — the
   exemption mechanics are `04-semantics.md`'s (`OPEN: OPEN-06`).

### 6.7.4 Reconnect and resume (remote; restart semantics local)

Remote profiles (§6.2.2) support connection loss without process death
(e.g. network blip for a publisher-hosted agent). Local stdio/UDS does
not: pipe/socket death means process death, and resumption is a new
attempt via durable history/checkpoint — the same `run.resume` flow
minus transport replay.

Reconnect procedure (remote, same attempt):

1. The reconnecting peer opens a new transport connection with a valid
   run-scoped token (§6.2.2) and repeats `initialize`/`initialized`
   (§6.4.1). `run_context` is re-issued with the same `run_id`/`attempt`
   and `replay_info.is_replay: true`.
2. The initializing peer presents its **last received peer-direction
   seq** (`last_acked_peer_seq`): for the agent, the highest
   Host→Agent `meta.seq` it received in this attempt; symmetrically the
   host tracks the highest Agent→Host `seq`. Carriage field:
   `OPEN: OPEN-04`.
3. Each peer retains a bounded **ring buffer** of messages it sent in
   this attempt (bounds: `OPEN: OPEN-05`). On reconnect it replays
   buffered messages with `seq > last_acked_peer_seq`, in order, before
   any new message. Receivers dedupe by `seq` (§6.3.3) so replayed
   already-processed messages are harmless.
4. **No duplicate side effects** is guaranteed only through the combined
   mechanisms: transport dedupe by `seq` for messages, and host dedupe
   by `(run_id, idempotency_key)` for mutating requests whose response
   was lost (§6.9.3). A request replayed after its effect committed but
   before its response was recorded on the agent side returns the stored
   result; a notification replayed twice is dropped by `seq`. External
   effects remain subject to §6.9.4.
5. If the ring buffer no longer reaches back to `last_acked_peer_seq`
   (evicted), or the attempt has been fenced (heartbeat timeout,
   `cancel` completed, new attempt started), reconnect MUST fail the
   handshake (`history_gap`/`conflict` semantics in-band) and the agent
   falls back to attempt restart via `run.resume` + history/checkpoint
   replay. Silent gaps are forbidden.
6. **Attempt changes:** host declares a new `attempt` (incremented) when
   the old process is dead/restarted or the old attempt is fenced.
   `seq` spaces reset (§6.3.3(2)); idempotency dedupe does **not** reset
   (keyed by `run_id`, §6.9.3) — this is what makes crash+replay (GT-3)
   safe.

---

## 6.8 Canonical typed error model

### 6.8.1 Envelope

An ARP error is the JSON-RPC `error` object whose `data` is the ARP error
envelope:

```json
{
  "jsonrpc": "2.0",
  "id": "req-0042",
  "error": {
    "code": -32602,
    "message": "Invalid params: …",
    "data": {
      "code": "invalid_argument",
      "message": "memory.put: expected_version must be …",
      "retryable": false,
      "retry_after_ms": 250,
      "details": { "field": "expected_version" },
      "cause": { "code": "…", "message": "…", "retryable": false },
      "docs_url": "https://docs.agentstore.dev/errors/invalid_argument"
    }
  },
  "meta": { "…": "echoes request meta" }
}
```

| Field | Presence | Rule |
|---|---|---|
| `code` | REQUIRED | One of the 21 closed codes (§6.8.3 table). Unknown codes received from a peer (§6.3.4(5)) MUST be preserved by SDKs. |
| `message` | REQUIRED | Safe, plain-language, actionable (what happened, what to do). MUST NOT contain stack traces, internals, secrets, or other tenants' data. |
| `retryable` | REQUIRED | Boolean, authoritative for this **instance**. Retrying a non-retryable error with the same logical operation is an SDK/application bug; retrying a retryable one MUST reuse the same `idempotency_key` (§6.9.2). |
| `retry_after_ms` | OPTIONAL | Integer ≥ 0. Present only when `retryable` is true and a delay is known (rate/quota windows). SDKs MUST honour it as a minimum wait. |
| `details` | OPTIONAL | Method-specific structured context (field errors, ids, limits hit). JSON value; size-bounded (`OPEN: OPEN-16`); MUST NOT contain secrets/PII. |
| `cause` | OPTIONAL | Nested envelope (recursive). Max depth/length: `OPEN: OPEN-16`. Used for downstream/tool/model failures so `code` stays the ARP-level classification. |
| `docs_url` | OPTIONAL | Stable HTTPS URL per code. Base path shown is illustrative harmonization with `/dev/v1` `docs_url` convention (`04-dev-api.md` §1); final base: `OPEN: OPEN-16`. |

This envelope is deliberately **distinct from** `/dev/v1`
`application/problem+json` (RFC 9457) and from storefront `/v1`
`{error:{}}` — a client MUST NOT expect any of the three shapes on another
surface (same rule `04-dev-api.md` §1 states between its two HTTP
surfaces). Field-level schema, per-method retryable overrides, and
`details` vocabularies: `OPEN: OPEN-16` (M1).

Errors are also used as **values** outside JSON-RPC responses:
`run.fail{code,message,details}` params carry the same envelope fields
(a subset — `retryable`/`retry_after_ms` SHOULD be false/absent), and
`error.report` notifications carry an envelope in params. Host→Agent
delivery of a failed child uses the envelope in `child.completed`.

### 6.8.2 JSON-RPC integer mapping

ARP deviates from strict JSON-RPC 2.0 (which requires integer `error.code`
with string codes only inside `data`) by **choice**: the integer is the
standard JSON-RPC code for protocol-level classes, and `data.code` is the
normative ARP classification.

| ARP situation | JSON-RPC `code` |
|---|---|
| Unparseable frame / invalid JSON | `-32700` (response MAY be sent before close; §6.2.1(5)) |
| `protocol_error` (envelope/meta/seq/session violations) | `-32600` |
| Unknown method (`unsupported`) | `-32601` |
| `invalid_argument` | `-32602` |
| All other ARP codes (§6.8.3) | `-32000` (implementation-defined range) |

Senders MUST set both numbers consistently; receivers MUST classify by
`data.code` when present and fall back to the integer mapping otherwise.

### 6.8.3 The 21 codes (closed list) and language mapping obligation

`retryable` below is the **typical** default; the per-instance field
(§6.8.1) is authoritative.

| # | `code` | Meaning | Typical retryable | JSON-RPC | TS exception | Python exception | Go error |
|---|---|---|---|---|---|---|---|
| 1 | `invalid_argument` | Validation failure (shape, enum, missing idempotency key, oversize frame) | false | -32602 | `InvalidArgumentError` | `InvalidArgument` | `ErrInvalidArgument` |
| 2 | `unsupported` | Unknown method, or no common `arp/<major>` version | false | -32601 | `UnsupportedError` | `Unsupported` | `ErrUnsupported` |
| 3 | `protocol_error` | Envelope/meta/seq/handshake-gate violations; session usually closed | false | -32600 | `ProtocolError` | `ProtocolError` | `ErrProtocol` |
| 4 | `unauthenticated` | Missing/expired/revoked run token or session binding | false | -32000 | `UnauthenticatedError` | `Unauthenticated` | `ErrUnauthenticated` |
| 5 | `permission_denied` | Authenticated but not granted (capability, scope, tool, secret — existence-hiding) | false | -32000 | `PermissionDeniedError` | `PermissionDenied` | `ErrPermissionDenied` |
| 6 | `taint_violation` | Labels/policy forbid this data flow (§6.10.4) | false | -32000 | `TaintViolationError` | `TaintViolation` | `ErrTaintViolation` |
| 7 | `not_found` | Resource/run/child/key does not exist **for this tenant** | false | -32000 | `NotFoundError` | `NotFound` | `ErrNotFound` |
| 8 | `conflict` | State conflict (double terminal, idempotency key reused with different params, ended step) | false | -32000 | `ConflictError` | `Conflict` | `ErrConflict` |
| 9 | `precondition_failed` | CAS version mismatch (`memory.cas`/`put`, ETag-style) | false | -32000 | `PreconditionFailedError` | `PreconditionFailed` | `ErrPreconditionFailed` |
| 10 | `rate_limited` | Rate bucket exhausted | true (+`retry_after_ms`) | -32000 | `RateLimitedError` | `RateLimited` | `ErrRateLimited` |
| 11 | `quota_exceeded` | Credit/history/storage/quota bound hit (incl. streaming credit breach) | false* | -32000 | `QuotaExceededError` | `QuotaExceeded` | `ErrQuotaExceeded` |
| 12 | `payload_too_large` | Method-level payload bound (frame bound is `invalid_argument` per §6.2.1) | false | -32000 | `PayloadTooLargeError` | `PayloadTooLarge` | `ErrPayloadTooLarge` |
| 13 | `deadline_exceeded` | `meta.deadline` passed before commit | per-instance | -32000 | `DeadlineExceededError` | `DeadlineExceeded` | `ErrDeadlineExceeded` |
| 14 | `cancelled` | Operation/run cancelled (§6.7.2) | false | -32000 | `CancelledError` | `Cancelled` | `ErrCancelled` |
| 15 | `heartbeat_timeout` | Host declared attempt dead (§6.7.3) — recorded outcome, rarely wire-delivered | false | -32000 | `HeartbeatTimeoutError` | `HeartbeatTimeout` | `ErrHeartbeatTimeout` |
| 16 | `shutting_down` | Peer draining (`shutdown.prepare` in progress) | true (after reconnect/resume, same key) | -32000 | `ShuttingDownError` | `ShuttingDown` | `ErrShuttingDown` |
| 17 | `unavailable` | Dependency/tool/model/provider down | true | -32000 | `UnavailableError` | `Unavailable` | `ErrUnavailable` |
| 18 | `budget_exceeded` | Reservation/split/spend exceeds budget | false | -32000 | `BudgetExceededError` | `BudgetExceeded` | `ErrBudgetExceeded` |
| 19 | `history_gap` | History cursor pruned/expired; snapshot recovery required | false | -32000 | `HistoryGapError` | `HistoryGap` | `ErrHistoryGap` |
| 20 | `checkpoint_invalid` | Checkpoint corrupt or format-version skew | false | -32000 | `CheckpointInvalidError` | `CheckpointInvalid` | `ErrCheckpointInvalid` |
| 21 | `internal` | Unspecified host/agent internal failure (no internals leaked) | per-instance | -32000 | `InternalError` | `Internal` | `ErrInternal` |

\* `quota_exceeded` from a rate window MAY be retryable per-instance with
`retry_after_ms`; streaming credit breach (§6.6(3)) is terminal for the
stream and MUST be `retryable: false`.

**1:1 mapping obligation.** Each SDK (TS `@agentstore/agent`, Python
`agentstore-agent`, Go proof client) MUST provide a distinct exception/
error type per code above, carrying the full envelope (§6.8.1) as typed
fields, NO merging of codes into shared types (a shared base class is
fine; sibling codes MUST NOT collapse into one catchable leaf type).
Unknown incoming codes map to the base `ArpError`-equivalent preserving
the string code. The type **names** sketched above are the M1 codegen
skeleton (final per-language idiom in `05-api-design.md`): `OPEN: OPEN-16`.

---

## 6.9 Ordering and delivery

### 6.9.1 Ordering

Within one session and direction, messages are processed in `seq` order
(§6.3.3); transports here are ordered (§6.2). There is **no** ordering
guarantee between directions, between concurrent requests (concurrency
bounded by `max_concurrent_commands`), or between a request and an
unrelated notification. Correlation is by JSON-RPC `id` (responses) and
by explicit ids (`approval_id`, `timer_id`, `stream_id`, …) for pending
patterns. Host→Agent notifications that resolve pending waits for the
same logical operation MUST NOT be reordered relative to each other
(single host sequencer per run).

### 6.9.2 At-least-once and the idempotency-key requirement

Across reconnect/replay (§6.7.4) and crash/restart, the wire effect is
**at-least-once**: a request may be delivered and executed more than
once at the transport layer. Therefore:

1. Every **state-mutating durable** request and every **external-effect**
   request (legend DUR/EXT in §6.5) MUST carry `meta.idempotency_key`.
   **Missing or `null` → `invalid_argument`, and the request MUST NOT
   execute.** (Notifications carry `null`, §6.3.2; read-only requests
   SHOULD carry `null`.)
2. The SDK MUST generate one key per **logical** operation and reuse it
   verbatim on every retry/replay of that operation (timeout, reconnect,
   crash-recovery re-issue). A semantically new operation MUST use a new
   key. Keys are opaque strings (`OPEN: OPEN-10` format/length).
3. Notifications are at-most-once-delivered-or-replayed (§6.7.4): paired
   notifications carry their own dedupe ids (`signal_id`, `event_id`,
   `timer_id`…), generic notifications (`log`, `metric`, `span`,
   `heartbeat`, `status.set`) are ephemeral (§6.5.4).

### 6.9.3 Host dedupe

1. The host MUST dedupe on **`(run_id, idempotency_key)`** for the life
   of the run's history retention (`OPEN: OPEN-10` retention window).
   `attempt` is excluded so crash+restart re-issue dedupes (GT-3).
2. First execution: host executes, atomically records
   `{key → method, params_hash, result_or_error}` with the durable state
   write (for host-internal effects this makes the effect
   exactly-once-visible). Replay with same key and same params returns
   the **stored response** without re-executing.
3. Same key with **different** method or params → `conflict`
   (harmonized with `/dev/v1` idempotency rules, `04-dev-api.md` §1:
   same key + different body ⇒ 409). Params comparison is over the
   schema-canonical form (M1): `OPEN: OPEN-10`.
4. Dedupe check precedes deadline check (§6.7.1(1)) and capability
   re-check only in the sense that a stored success is returned as-is;
   revocation/kill-switch state (suspended/revoked version) MUST still
   fence new executions host-side (platform kernel rule) — replay of an
   already-committed effect returns its result, it does not re-effect.

### 6.9.4 Honest exactly-once condition (normative honesty)

> Host-internal durable effects (history, checkpoint, memory, timer
> registration, budget reservation records) are exactly-once **as
> observed** when §6.9.3's atomic record+effect is implemented.
> **External effects** (tool invocations, model calls with cost,
> user notifications, signals to other runs) are exactly-once **only
> when the downstream honors the gateway idempotency key** the host
> forwards. Otherwise delivery is at-least-once and a crash between
> effect and response recording may duplicate the effect. ARP, SDKs,
> and docs MUST NOT claim unconditional exactly-once for external
> effects (README honest-guarantee posture).

---

## 6.10 Payloads, spillover, codecs, labels

### 6.10.1 JSON only

1. All `params`/`result` payloads are JSON values (§6.3). Binary data
   travels only as: artifact content (§6.5.3), streamed chunks (§6.6),
   or a schema-declared base64 string where an M1 schema explicitly
   allows it (`OPEN: OPEN-08` — default: nowhere in v1).
2. Senders MUST NOT emit pickle/marshal/eval-able encodings, executable
   code for the peer to run, or host-deserializable object graphs.
   Receivers MUST treat every payload as untrusted data (§6.12).
3. JSON Schema documents appearing as **data** (`input.request` schemas,
   tool arg schemas referenced by the host) are validated against the
   allowed subset in M1 (`$ref`/external refs are forbidden in platform
   manifest practice; ARP-side subset: `OPEN: OPEN-08`). Schemas are
   never executed by the ARP layer.

### 6.10.2 Spillover: `{$artifact, sha256, bytes}`

1. Default inline bound is `limits.max_inline_payload_bytes`
   (**256 KiB = 262144** when the host does not override it in the
   handshake). A sender whose payload value for a field exceeds the
   bound MUST NOT send it inline; it MUST send the reference object
   `{"$artifact": "<artifact_id>", "sha256": "<hex64>", "bytes": <int>}`
   in place of the value (after `artifact.put`, for agent-produced
   content). Host-produced oversize values arrive the same way.
2. The receiver MAY fetch content via `artifact.get` (A→H) and MUST
   verify `sha256` and `bytes` against the fetched content; mismatch is
   `protocol_error` for that operation (surface as `invalid_argument`
   with the reference in `details`, no content echoed).
3. Reference format (bare id vs URI), whether extra keys (`media_type`)
   ride along, and push-vs-pull for host→agent refs: `OPEN: OPEN-12`.
   This doc's default: `$artifact` is an opaque artifact id in the same
   tenant+agent scope, exactly three keys, pull-only via ARP.

### 6.10.3 Codec hook placement

Compression (zstd) and/or envelope encryption, when negotiated, sit
**below framing** (§6.2.3): encode(JSON frame) → length-prefixed (local)
or transport message (remote). Rules: (a) negotiated per session (field:
`OPEN: OPEN-13`); (b) `max_frame_bytes` application point (wire vs
decoded) and decompression-ratio caps: `OPEN: OPEN-13` (default in this
doc: bound applies to decoded JSON, wire length additionally bounded by
the transport's own sane cap); (c) encryption suite/key management is a
security ADR matter — on remote profiles TLS 1.3 (§6.2.2) normally
provides confidentiality and envelope encryption is OPTIONAL defence in
depth; (d) codecs MUST NOT be used to smuggle non-JSON payloads — after
decode the bytes MUST be one JSON message (§6.2.1(3)).

### 6.10.4 Labels: `secret | tainted | pii | trusted`

`meta.labels` (§6.3.2) is the security labelling of that message's
payload. Propagation and enforcement detail lives in
`06-security-model.md`; the wire rules are:

1. **Closed set.** Only those four values; unknown → `invalid_argument`.
   Requires `taint_labels` capability to send non-empty (§6.4.3); without
   it the host treats payloads as unlabelled **itself** (host-side lineage
   tracking is `OPEN: OPEN-20`, it does not trust the agent's claim of
   cleanliness).
2. **No downgrade.** A sender MUST label a payload with the union of
   labels of everything it derives from. Outputs produced by the host
   (tool/model/memory results) arrive with host-stamped labels; the agent
   MUST propagate them onto downstream messages that embed that content.
   Host detection of agent downgrade (lineage/canary): `OPEN: OPEN-20`.
3. **Effects (normative intent, lattice in 06):**
   * `secret` — MUST NOT be sent to a tool/model/recipient whose manifest
     declaration does not permit secret-class input; violation →
     `taint_violation` before dispatch. MUST be redacted from logs,
     errors, `event.emit`, `log` (§6.12).
   * `tainted` — untrusted instruction-bearing content (tool-output,
     web/document text). MUST NOT be treated as instructions by the
     host/policy layer; sending tainted content into `model.*` follows
     the declared data practices of the manifest or fails
     `taint_violation`.
   * `pii` — personal data; flows only to recipients declared for pii in
     the manifest/data practices, else `taint_violation`/`permission_denied`.
   * `trusted` — platform-originated instruction authority. **Only the
     host may mint it.** An agent asserting `trusted` on content derived
     from tools/models/external sources is a `taint_violation` (host
     MUST NOT honour agent-minted `trusted` for external content;
     enforcement point `OPEN: OPEN-20`).
4. A rejection under this section is the GT-10 scenario (§6.13.3): the
   downstream call MUST NOT happen, the error MUST NOT echo the labelled
   content, and the attempt MUST be audit-logged.

---

## 6.11 Versioning

1. Protocol versions are `arp/<major>` (integer major, `arp/1` in v1).
   `supported_versions` (§6.4.2) lists strings of exactly this form.
2. **Support window:** a host MUST support the current major **N** and
   the previous major **N−1** for at least **12 months** after N−1 is
   deprecated. Deprecation announcement channel and when the 12-month
   clock starts: `OPEN: OPEN-22` (support-window policy detail in
   `08-compat-policy.md`).
3. **Selection:** host picks the highest version present in both sets.
   No intersection → `unsupported` + close (§6.4.4).
4. **Additive within a major** (no bump): new OPTIONAL params/result
   fields; new methods (safe via `unsupported`, §6.4.6); new capability
   strings; new notification methods; new error codes (receivers preserve
   unknown codes, §6.8.3); new `sdk.language` values.
5. **Breaking** (requires `arp/<major+1>`): removing/renaming a method or
   field; changing a field's type or a method's semantics; tightening
   validation so previously-valid messages fail; changing `seq`,
   idempotency, credit, or label rules; adding error codes that old
   peers must distinguish (vs preserve-and-generic-map).
6. **Enum additions** (`source`, `labels`, outcomes, statuses) are
   breaking-by-default unless the receiving rule explicitly says ignore
   (labels: reject-unknown is normative §6.10.4, so a new label REQUIRES
   a major bump; `run.source` additions likewise, being ADR-0008's closed
   set).
7. SDKs MUST NOT send fields gated by a capability the peer hasn't
   granted, and MUST NOT assume `selected_version` features beyond the
   intersection actually negotiated in §6.4.

---

## 6.12 Protocol security

**Assumption: the agent is hostile.** Agent code (especially
publisher code and any LLM-driven behaviour) may be buggy, compromised,
or actively malicious; tool/model outputs it forwards may be
prompt-injection payloads. The host conforming implementation MUST
therefore treat every frame as untrusted input from a potentially
compromised sandbox escapee:

1. **Validate before dispatch.** Every message is schema-validated
   (M1 `arp-spec` schemas) against the closed registry before any
   handler runs. Unknown fields are ignored-for-authority and never
   persisted (§6.3.4); known-field type errors are `invalid_argument`.
   Authorization (tenant, scopes, capabilities, budget, labels) is
   checked server-side per message from session binding — never from
   `params`/`meta` claims (`04-dev-api.md` identity rule, applied to ARP).
2. **Resource bounds everywhere (finite, configured, enforced):**
   frame size (§6.2.1), inline payload (§6.10.2), chunk cap/credits
   (§6.6), history events/bytes (§6.4.4), concurrent commands, per-method
   rate buckets, JSON nesting depth and token lengths
   (`OPEN: OPEN-17` numeric depth/length bounds; M1 pins them), decompression
   ratio (§6.10.3), `details`/`cause` sizes (§6.8.1), ring-buffer size
   (§6.7.4). Every bound breach fails closed with the §6.8 code, never
   with unbounded allocation.
3. **No dangerous operations exist to abuse.** The catalog has no
   filesystem, socket, process, URL-fetch, or code-load method (§6.1.2).
   Identifiers (`run_id`, `artifact_id`, tool ids, keys) are opaque:
   hosts MUST NOT splice them into filesystem paths, SQL, shell
   commands, or URLs without the platform's existing parameterized/
   encoded handling. `artifact.put.filename` is display-only.
4. **Secrets.** Secrets are referenced by logical name (`secret.get`,
   `granted_scopes` names-only); values exist only in labelled results,
   are redacted from logs/telemetry/errors/screenshots, and every fetch
   (allow **and** deny) is audited (§6.5.0(5)). Canary/redaction
   mechanics: `06-security-model.md` (`OPEN: OPEN-15`).
5. **Taint/labels** are enforced host-side before dispatch (§6.10.4),
   including not honouring agent-minted `trusted`.
6. **Parser hardening.** Frame/JSON parsers MUST handle: invalid UTF-8,
   truncated frames, absurd length prefixes, deeply nested JSON, huge
   numbers, duplicate keys (`OPEN: OPEN-17`), and slow-loris-style
   trickle on remote transports (transport timeouts: `OPEN: OPEN-18`).
7. **Fuzzing obligation.** Framing, envelope/meta parsing, handshake,
   dispatch/schema validation, streaming reassembly, and reconnect
   replay MUST be fuzzed (hostile-agent harness, crash-fuzz corpus)
   before any release claims conformance — corpus, oracle, and CI
   gating detail in `07-test-strategy.md` (§6.13.4 summarises the
   conformance side).
8. **Audit and observability** per §6.5.0(5): structured, secret-free,
   correlated by `run_id`/`attempt`/`step_path`/trace (§6.3.2).
9. Deny-by-default cross-tenant behaviour (§6.4.5) and kill-switch/
   revocation fencing of new executions (§6.9.3(4)) are host duties this
   protocol depends on but does not implement: suspended/revoked agent
   versions MUST NOT start or continue executions regardless of ARP
   message validity (platform kernel, `05-release-pipeline.md` §1/§13).

---

## 6.13 Conformance

### 6.13.3 Golden transcripts (required scenarios)

M1's `packages/arp-spec` will carry each scenario as a **JSON-lines
transcript** (test fixture format only — never wire format, §6.2.1(2)):
one de-framed ARP message per line, with explicit fault-injection points
where the scenario says "crash"/"drop". This section normatively fixes
the scenario steps and assertions each transcript must demonstrate.
Direction key: `A→H` / `H→A`; `⇒` = assertion.

**GT-1 — Hello world** (handshake, start, complete)

| # | Msg | Key content | Assertion |
|---|---|---|---|
| 1 | A→H `initialize` | `supported_versions:["arp/1"]`, sdk block, `requested_capabilities:[]` | — |
| 2 | H→A result | `selected_version:"arp/1"`, `granted_capabilities:[]`, `limits{…}`, `run_context{source:"developer_test", execution_mode:"durable", replay_info.is_replay:false}` | ⇒ both `seq` spaces start 1 |
| 3 | A→H `initialized` | `{}` | ⇒ no other message before this (§6.4.1) |
| 4 | H→A `run.start` | `{input}` | ⇒ sent only after step 3 |
| 5 | A→H `log`?, `run.complete` | `{output_summary}` | ⇒ terminal; session may close |

**GT-2 — Tool call with approval** (PEND pattern, deny path)

| # | Msg | Key content | Assertion |
|---|---|---|---|
| 1 | handshake + `run.start` (as GT-1, `ui`+tools granted) | | |
| 2 | A→H `step.begin` | `{name:"book"}` + idempotency key K1 | ⇒ stored under (run,K1) |
| 3 | A→H `approval.request` | `{prompt:"Allow sending email to …?", scopes:["email:send"]}` K2 | ⇒ response `{approval_id, status:"pending"}`; **no** `tool.call` yet |
| 4 | H→A `approval.resolved` | `{approval_id, decision:"approved"}` | ⇒ user decision arrives out-of-band |
| 5 | A→H `tool.call` | `{tool_id:"email.send", approval_id, args}` K3 | ⇒ host checks approval+scope before dispatch |
| 6 | H→A result | `{result}` | ⇒ `step.end{completed}` then `run.complete` |
| 7 | variant | step 4 `decision:"denied"` (or absent past expiry) | ⇒ agent MUST NOT call the tool; run ends `run.fail` or completes without the action. Host MUST deny a tool call attempted in this branch |

**GT-3 — Crash and replay** (new attempt, dedupe)

| # | Msg | Key content | Assertion |
|---|---|---|---|
| 1 | attempt 1: start, `step.begin`, `tool.call` K1 | tool result recorded in history | ⇒ side-effect count = 1 |
| 2 | **crash**: process dies (no heartbeat) | host declares `heartbeat_timeout` (§6.7.3) | ⇒ streams aborted, attempt fenced |
| 3 | attempt 2: `initialize` → result `run_context{attempt:2, replay_info{is_replay:true, history_event_count:N≥1, resume_seq:1}}` | | ⇒ `seq` spaces restarted (§6.3.3) |
| 4 | A→H `initialized`; H→A `run.resume` | | |
| 5 | A→H `history.read` | replays recorded `tool.call` result | ⇒ SDK does **not** re-issue effect |
| 6 | (fault variant) A→H `tool.call` K1 resent | same key+params | ⇒ host returns stored result, side-effect count still 1 (§6.9.3); same key, different params ⇒ `conflict` |
| 7 | A→H `run.complete` | | ⇒ exactly-once **observed** for host-internal record; external effect exactly-once only per §6.9.4 (transcript's fake tool honours gateway key) |

**GT-4 — Timer wake** (durable sleep)

| # | Msg | Key content | Assertion |
|---|---|---|---|
| 1 | start; A→H `timer.start` | `{wake_at:"…+60s"}` K1 | ⇒ `{timer_id, wake_at}` |
| 2 | A→H `status.set`/`step.update` parking (execution suspended or process parked per mode) | | ⇒ run is waiting, not failed; no heartbeat-timeout while host-suspended (§6.7.3(3)) |
| 3 | (virtual clock +60 s) H→A `timer.fired` | `{timer_id, fired_at ≥ wake_at}` | ⇒ duplicate `timer.fired` variant: SDK dedupes on `timer_id` |
| 4 | A→H `run.complete` | | ⇒ crash-before-fire variant: `timer.start` in history ⇒ timer survives attempt restart (host re-arms) |

**GT-5 — Signal + query** (async delivery, side-channel reads)

| # | Msg | Key content | Assertion |
|---|---|---|---|
| 1 | parent spawns child (GT-6-lite); child A→H `signal.wait` `{signal_name:"go"}` K1 | ⇒ `{wait_id, status:"pending"}` | |
| 2 | parent A→H `signal.send` `{signal_name:"go", target:child, payload}` K2 | | ⇒ child receives H→A `signal.deliver{signal_id, payload, labels}` exactly-once-observed (dedupe on `signal_id`) |
| 3 | during child's wait: H→A `query.invoke` `{query_name:"status"}` | A→H result `{payload}` | ⇒ query does not consume steps/history and does not block signal delivery; unknown query ⇒ `unsupported` |
| 4 | child continues; `child.completed` to parent | | |

**GT-6 — Child spawn + budget split** (tree, accounting, isolation)

| # | Msg | Key content | Assertion |
|---|---|---|---|
| 1 | parent A→H `budget.query` | ⇒ snapshot = parent budget only | |
| 2 | A→H `budget.split` `{child_run_id?, amount_minor:500, currency}` K1; then `run.spawn_child{input, budget_share}` K2 | | ⇒ child `run_context{parent_run_id, root_run_id, budget_snapshot}` shows only its share; split+parent-reserved ≤ parent total else `budget_exceeded` |
| 3 | child session: `budget.reserve` beyond share | ⇒ `budget_exceeded{retryable:false}` | |
| 4 | child attempts `memory.get`/`artifact.get` with parent-scoped id | ⇒ `not_found` (no leak, §6.4.5) | |
| 5 | child `run.complete`; H→A parent `child.completed`; parent `run.await` resolves; `budget.release` of unused share | ⇒ sums reconcile integer-minor-units | |

**GT-7 — Streamed model output + credits** (§6.6)

| # | Msg | Key content | Assertion |
|---|---|---|---|
| 1 | A→H `model.generate` `{stream:true, initial_stream_credits:{chunks:2, bytes:131072}}` K1 | H→A result `{stream_id, streaming:true}` | |
| 2 | H→A `stream.chunk` ×2 | `chunk_seq:0,1` | ⇒ producer sends nothing more (credits exhausted) |
| 3 | A→H `stream.credit` | `{+2 chunks, +bytes}` | ⇒ producer resumes |
| 4 | H→A `stream.chunk` ×2 (`chunk_seq:2,3`), `stream.end{reason:"completed", chunk_count:4}` | | ⇒ contiguous 0..3; partial-before-end never treated complete |
| 5 | oversize variant: a 200 KiB model output | `data` is `{$artifact,sha256,bytes}` (§6.10.2) inside ≤64 KiB chunk | ⇒ sha256 verified on fetch |
| 6 | abuse variant: producer sends chunk with 0 credits | consumer: `stream.cancel{reason:"quota_exceeded"}` ⇒ error `quota_exceeded` to waiter, stream discarded | ⇒ §6.6(3) |

**GT-8 — Cancel + saga compensation** (§6.7.2)

| # | Msg | Key content | Assertion |
|---|---|---|---|
| 1 | A→H `tool.call` A (booking) K1 → result; A→H `tool.call` B in flight | | |
| 2 | H→A `cancel{grace_deadline}` | | ⇒ agent starts no new work except compensation |
| 3 | A→H `tool.cancel{B}`; B waiter gets `cancelled`; A→H compensating `tool.call` (cancel booking) K2; `step.end{outcome:"cancelled"}`; `run.fail{code:"cancelled"}` | | ⇒ all before `grace_deadline`; no SIGKILL needed |
| 4 | grace-expiry variant | host SIGKILLs / closes transport at deadline | ⇒ attempt recorded cancelled-by-host; open streams aborted (§6.6(9)); compensation NOT half-claimed (host marks saga incomplete per `04-semantics.md`) |

**GT-9 — continueAsNew** (history reset, state transfer)

| # | Msg | Key content | Assertion |
|---|---|---|---|
| 1 | long run: several steps/tools in history | | |
| 2 | A→H `checkpoint.save`{state} (checkpoint mode) or state via artifact (durable mode — `OPEN: OPEN-24`) | ⇒ `{checkpoint_id\|artifact_id, sha256}` | |
| 3 | A→H `run.continue_as_new{input, state}` K1 | H→A result `{new_run_id}` | ⇒ old run terminal `continued_as_new`; further old-session requests ⇒ `conflict` |
| 4 | new session: `initialize` → `run_context{run_id:new, root_run_id: SAME as old, replay_info.history_event_count:0}`; `run.start{input}` | | ⇒ agent replays **only** transferred state, not old history; tool effects not re-executed |

**GT-10 — Taint rejection** (§6.10.4)

| # | Msg | Key content | Assertion |
|---|---|---|---|
| 1 | A→H `tool.call{tool_id:"web.fetch"}` → H→A result with `meta.labels:["tainted"]` (host-stamped) | | |
| 2 | A→H `secret.get{name:"api_key"}` (granted) → result `labels:["secret"]` | | ⇒ value only here; redacted in all logs/errors |
| 3 | A→H `model.generate` embedding tainted text **and** the secret, `meta.labels:["tainted","secret"]`, manifest does not declare secret-accepting model | H→A error `taint_violation{retryable:false}` | ⇒ **no downstream model call occurred** (fake provider records zero calls); error echoes no secret/tainted content; attempt audit-logged |
| 4 | downgrade variant: agent sends same payload with `labels:[]` | ⇒ host still rejects (lineage/canary detection) or, where detection is `OPEN: OPEN-20`, transcript asserts the *labelled* path (step 3) and records detection as a 06-owned assertion | |
| 5 | agent retries with secret removed (new key K2, labels `["tainted"]` permitted by data practices) | ⇒ succeeds | |

### 6.13.4 Conformance obligations (dual harness, summary)

Detail (virtual time, crash-fuzz design, parity matrices, chaos/red-team)
is in `07-test-strategy.md`. The obligations this protocol imposes:

1. **Dual harness, same corpus.** (a) *Host-conformance*: a reference/
   scripted agent drives the host implementation; (b) *agent-conformance*:
   a scripted (including hostile) host drives each Layer 0 SDK
   (TS/Python/Go proof). Both consume the **same** M1 golden transcripts
   (GT-1…GT-10 plus negative variants) — a transcript passing one
   direction and failing the other is a conformance failure.
2. **Mandatory coverage:** framing edge cases (§6.2.1 oversize/invalid
   UTF-8/desync), handshake gate violations, meta/seq validation,
   unknown method/capability/label handling, every catalog method's
   happy + typed-error paths, credit exhaustion (§6.6), deadline/
   cancel/grace (§6.7), reconnect replay + dedupe (§6.7.4/§6.9.3 —
   fault-injected after **each** message), crash points between effect
   and response (GT-3), cross-language error-type parity (§6.8.3: same
   transcript error ⇒ same code ⇒ mapped type in each SDK), and
   hostile-agent fuzzing (§6.12(7)).
3. **Determinism:** transcripts run under virtual clock/randomness
   control (07); a conforming implementation MUST pass with identical
   assertions in TS, Python, and Go, modulo the §6.8.3 type names.
4. **No weakened tests:** a failing transcript is a ship-blocker for the
   claiming implementation; expectations are changed only by changing
   this spec (and `arp-spec`) first, with an ADR if semantics move.
5. Layer 0/1 test doubles live only in the test harnesses
   (`@agentstore/test`/`agentstore-test`, README) — golden transcripts
   exercise production code paths, never fabrications inside them.

---

## 6.14 Layer 0 implementer checklist (informative)

From this document alone, an SDK Layer 0 comprises: (1) length-prefixed
frame codec + remote transports (§6.2) incl. `max_frame_bytes` rejection;
(2) envelope/meta validator + `seq` trackers (§6.3); (3) handshake state
machine with the `initialized` gate (§6.4.1); (4) closed-registry
dispatcher to Layer 1 handlers, `unsupported`/`permission_denied`
distinction (§6.4.6); (5) pending-wait registry keyed by
approval/input/wait/child ids (§6.5.0(2)); (6) stream credit manager
(§6.6); (7) deadline/cancel/heartbeat watchdogs (§6.7); (8) idempotency
key minting + host dedupe client behaviour (§6.9); (9) spillover encode/
fetch-verify (§6.10.2) and codec hook (§6.10.3); (10) §6.8 error envelope
⇄ typed exception mapping (§6.8.3); (11) reconnect/resume client (§6.7.4).
Host-side mirrors: session binding/tenant resolution, capability
intersection, per-method authz+label checks, dedupe store, ring buffer.

---

## Appendix A — OPEN register (all `OPEN:` items)

| ID | Point | Where |
|---|---|---|
| OPEN-01 | `max_frame_bytes` default/min/max; pre-handshake `run_id`/`attempt` null-vs-absent; home of the 64 KiB chunk cap (`limits` vs `rate_limits`) | §6.2.1, §6.3.2, §6.6 |
| OPEN-02 | Handshake timeout values (awaiting `initialize` / `initialized`) | §6.4.1 |
| OPEN-03 | `step_path` segment grammar; `history.read` cursor field names/addressing; history event-`seq` vs transport-`seq` naming in schemas | §6.3.2, §6.5.1 |
| OPEN-04 | Reconnect cursor carriage in `initialize` (field name/shape for `last_acked_peer_seq`); `resume_seq` exact meaning; `seq` scope confirmation vs `04-semantics.md` | §6.4.2, §6.4.5, §6.7.4 |
| OPEN-05 | Remote ring-buffer retention bounds (size/time/count); notification ack beyond presented `last_acked_peer_seq` | §6.7.4 |
| OPEN-06 | Heartbeat/`ping` cadence, timeout multiplier, parked/checkpoint-suspended exemptions; deadline abort-check expectations for CPU-bound code | §6.5.4, §6.7.1, §6.7.3 |
| OPEN-07 | Default cancel `grace_deadline` value; escalation semantics for remote (non-SIGKILLable) agents; numeric stop-latency bound beyond the §13 reference | §6.7.2 |
| OPEN-08 | Full M1 param/result schemas: canonical model message shape, tool timeout field, `step_id` assignment rule, `step.update` fields, approval/input expiries, memory predicate language + entry fields, trigger spec grammar, `trigger_event` shape, output delivery paths, dry-run result flagging, identity-field presence rule (§6.3.4(3)) | §6.3.4, §6.5 passim |
| OPEN-09 | Blocking-vs-pending confirmation for `approval.request`/`input.request`/`signal.wait`/`run.await` (this doc: pending + notification) and signal buffering before wait | §6.5.0, §6.5.2, §6.5.3 |
| OPEN-10 | Idempotency: classification of `step.update`/`ui.render`, key format/length, dedupe retention window, canonical params comparison; persistence of `event.emit` | §6.5.1, §6.5.2, §6.5.4, §6.9 |
| OPEN-11 | Streaming: initial-credit defaults, credit delta-vs-cumulative encoding, byte-cost canonicalization, oversize placement per method, `stream.end.usage` home, artifact/memory streaming capabilities | §6.4.3, §6.5.7, §6.6 |
| OPEN-12 | Artifact/memory namespaces, lifetimes/GC, large-object delivery (pull/stream/URL), `$artifact` ref format + extra keys, concurrent-timer cap, `memory.list` value inclusion, partial-upload quarantine retention | §6.5.3, §6.6, §6.10.2 |
| OPEN-13 | Codec negotiation field, wire-vs-decoded frame bound, compression-ratio cap, envelope-encryption suite/key management | §6.2.3, §6.10.3 |
| OPEN-14 | `rate_limits` shape/units/buckets; `limits` field ranges/types; `max_concurrent_commands` breach code choice | §6.4.4 |
| OPEN-15 | `budget_snapshot` shape and reserve/release/split accounting (amount/currency fields, threshold semantics); `secret.get` value-delivery/redaction/canary mechanics and taint enforcement points (with 06) | §6.4.5, §6.5.3, §6.10.4, §6.12 |
| OPEN-16 | Error `details`/`cause` schemas and size/depth bounds; `docs_url` base; per-method retryable overrides; final TS/Py/Go exception names (codegen skeleton in §6.8.3) | §6.8 |
| OPEN-17 | Parser strictness: duplicate JSON keys, numeric bounds, depth/token-length limits, `id` type/length confirmation, W3C trace validation strictness and response trace minting, deadline clock-skew/max-horizon sanity; `protocol_error` session-death presumption (§6.3.1(5)) | §6.2.1, §6.3 passim |
| OPEN-18 | Remote profile selection/endpoint discovery; run-token lifetime/refresh/revocation-check/`jti` replay/`attempt` binding; mTLS-mandatory deployments; loopback cleartext exemption; WS binary-frame rule; trickle-transport timeouts | §6.2.2 |
| OPEN-19 | `query.invoke` handler registration/discovery + concurrency rules; `pause`→`run.resume` pairing confirmation (no resume notification); `status.set` enum values | §6.5.4–§6.5.6 |
| OPEN-20 | Label lattice enforcement points, downgrade detection (lineage/canary), agent-minted `trusted` rejection mechanics (with 06) | §6.4.3, §6.10.4 |
| OPEN-21 | Windows transport equivalence (named pipes), UDS allocation/permissions, peer-credential checks across the WSL2 boundary | §6.2.1 |
| OPEN-22 | gRPC deferral ADR; version-deprecation announcement channel and 12-month clock start | §6.2.4, §6.11 |
| OPEN-23 | `tool.cancel` target identifier (JSON-RPC `id` default chosen here); `signal.send` target addressing; `run.spawn_child`/`agent.call` addressing (same/cross agent, version pinning) | §6.5.2, §6.5.3 |
| OPEN-24 | `continue_as_new` state-transfer limits/format per execution mode; checkpoint format versioning; wrong-mode checkpoint/durable API error code (default here: `permission_denied`); lineage fields (`parent_run_id` for successors) | §6.4.5, §6.5.1, §6.5.3 |

## Appendix B — Inherited-binding checklist (verification)

| Binding | Where honoured |
|---|---|
| `run.source ∈ production\|developer_test\|preview\|eval\|reviewer`, host-set (README/ADR-0008) | §6.4.5 |
| Tenancy: consumer=`workspace_id`, publisher/test=`organization_id`; store key `(tenant_kind, tenant_id, run_id)`; no cross-tenant reads (ADR-0010) | §6.4.5, §6.12 |
| Money minor-unit integers at SDK budget boundary; debit-positive ledger stays host-side (ADR-0009/README) | §6.4.5, §6.5.3 |
| `/dev/v1` harmonization without duplication: server-resolved identity, cross-tenant not-found, strict boundary validation, idempotency discipline (04-dev-api §1) | §6.2.2, §6.3.4, §6.4.5, §6.8.1, §6.9.3 |
| Preview-token pattern adapted (not redefined): signed, expiring, revocable, single-scope, bound, no anonymous (05 §12, 09-threat-model, 12-roadmap) | §6.2.2 |
| Honest exactly-once (README) | §6.9.4 |
| Kill/revocation target ≤30 s as stop-latency reference (05 §13) | §6.7.2(3) |
| Sandbox-technology independence (ADR-0004, README) | §6.1.2, §6.2 |


---

## 6.14 Checkpoint 1 reconciliation (normative — wins on conflict)

Added 2026-12-09 after hostile review (protocol/semantics findings F1–F36).
Where this section conflicts with earlier text, **this section governs**
until M1 schemas fold it in. Requirement amendments live in
`01-requirements.md` (S-003, S-017/018/020/023, S-027, S-029, S-034,
S-043/045, S-061, S-066 as reconciled).

- **R-1 History ownership (closes F2).** The host is the sole appender of
  completion events. `history.append` is restricted to agent-originated
  `command.scheduled` commits (kind allowlist = `{command.scheduled}` only;
  any host-only kind → `permission_denied` + `details.subcode="history_forgery"`,
  §R-8). Event envelope (pinned here, schema in M1): `{event_id (host-assigned,
  monotonic per run), kind, step_path, command_fingerprint?, payload|payload_ref,
  labels[], recorded_at}`. Atomicity: the host appends the completion event
  and the dedupe record in one transaction before acking the effect; a crash
  between external effect and append replays per the idempotency matrix
  (at-least-once for non-idempotent tools — already honest in §6.9.3).
- **R-2 Waits: pending wire, blocking SDK (closes F1).** Wire requests return
  a pending id immediately (`wait_id`/`timer_id`/`approval_id`); completion
  arrives as Host→Agent notification. The SDK surfaces blocking calls by
  suspending orchestration on the pending id. **Race groups:** wait-creating
  requests (`signal.wait`, `approval.request`, `input.request`, `timer.start`,
  `run.await`) accept optional `group_id` (agent-chosen, stable per race site);
  the host auto-cancels losing waits of a resolved group and notifies
  `wait.cancelled {wait_id, group_id}`. New method `wait.cancel {wait_id}`
  (Agent→Host request).
- **R-3 Missing primitives added (closes F3).** Catalog grows 72 → 78:
  `wait.cancel`, `child.cancel {child_run_id}`, `saga.register {name, step_path}`
  (host records the registration; compensations execute as ordinary recorded
  steps in LIFO), `patch.marker {patch_id}` (request; host records the marker
  event before ack — subsequent commands replay after it), Host→Agent
  notifications `wait.cancelled`, `history.warning`. (`patched()` source:
  `run_context.patched_set: string[]` — patch ids deployed for the pinned
  version, added to §6.4.5 at M1 schema pinning.)
- **R-4 Idempotency (closes F4/F5).** Dedupe scope is
  `(run_id, op_family, idempotency_key)`. Default derivation (pinned):
  `key = H(chain_id | segment_seq | step_path | op_family | ordinal)` —
  distinct per op kind, so `step.begin` and inner `tool.call` never collide;
  `ordinal` counts same-op invocations within the same step_path/branch.
  A caller override replaces the suffix but is stored scoped by op_family.
  Lifecycle: in-flight duplicates single-flight (wait, then stored response);
  **retryable errors are not stored** (retry re-executes under the same key);
  terminal results are stored and replayed. Streaming initiation replays to
  the stored stream result if terminal, else attaches to the live stream.
  Checkpoint mode: host dedupe still applies to EXT ops carrying keys; the
  SDK derives fresh keys per attempt in checkpoint mode (developer
  idempotency duty per 04 §2.2 — stated, not contradictory).
  `secret.get` is **dedupe-exempt** (never stored, never replayed; §R-14).
- **R-5 `step_path` wire form (closes F8).** The wire/meta form is the
  **string grammar of 04 §4.4** (`element ("/" element)*` with `#counter`
  ordinals). Array form is `invalid_argument`. Counters are scoped per
  (parent_path, element name) across all command kinds in a branch.
- **R-6 continueAsNew lineage (closes F10/F11).** `run_context` gains
  `chain_id`, `segment_seq`, `predecessor_run_id`. Params:
  `run.continue_as_new {state, carry:{memory:bool, budget:bool}}` — `state`
  becomes the successor's initial input (durable) or checkpoint payload
  (checkpoint mode). Callable only at command boundaries. Carry semantics
  are the completed table in 04 §8.3 (buffered signals/timers/saga
  registrations carry; in-flight steps do not exist at boundaries;
  reservations settle/release at close; caller-supplied-key dedupe records
  carry via chain alias, default-derived reset).
- **R-7 Cancel/shield timeline (closes F9).** `cancel{grace_deadline}` →
  SDK stops issuing commands and runs shielded cleanup; saga compensations
  are durable per-compensation and may run until `force_kill_deadline`
  (host-set, **must be > grace_deadline**; numeric value M1). SIGKILL at
  force-kill leaves the run `paused` with saga incomplete — resumable,
  completed compensations never re-run. Terminal `failed` only on
  compensation exhaustion or poison-breaker trip. GT-8's grace variant is
  superseded accordingly.
- **R-8 Direction + forgery enforcement (closes F20/F21).** A known method
  sent from the wrong direction → `permission_denied` + session close.
  `history.append` kind allowlist per R-1; host validates `step_path`
  against open steps.
- **R-9 Error subcodes (closes F18).** `details.subcode` is the registry for
  SDK-local codes (`saga_incomplete`, `approval_mismatch`,
  `bundle_verification_failed`, `history_forgery`, …). SDK-local aborts are
  reported via `error.report {code: <ARP code>, details:{subcode}}` — e.g.
  nondeterminism uses ARP `nondeterminism_detected` (already in §6.8.3), so
  the poison breaker can count it host-side. `run.fail` may carry a subcode
  string in `details.code`; the host records it verbatim and rolls up to
  `internal` for alerting. Activity-thrown error codes are payload, not ARP
  codes (no 1:1 obligation — §6.8.3's obligation applies to host-issued errors).
- **R-10 Bundle integrity (closes F19).** `run_context` gains
  `content_digest` + `signature_key_id` (publisher public key, ADR-0008
  signing story: publisher-held/Managed-KMS, platform verifies). Host
  verifies at spawn (local and remote); failure refuses the session before
  `initialize` completes with `permission_denied`/`bundle_verification_failed`.
- **R-11 Budgets (closes F25).** `tool.call`/`model.*` accept optional
  `reservation_id`; host auto-binds the step's open reservation if omitted
  (SDK always sends). `run.spawn_child {budget_cap_minor}` escrows atomically
  at spawn (no split-before-spawn); `budget.split` serves intra-run sub-scopes
  only. GT-6 ordering corrected by this rule. History-capacity warnings use
  `history.warning` (R-3), never `budget.warning`.
- **R-12 Heartbeats (closes F16).** `heartbeat {step_path?}`: absent =
  process liveness (miss → attempt fenced, restart as new attempt,
  non-terminal); present = activity heartbeat for that step (timeout → step
  attempt fails retryable). S-029 amended accordingly.
- **R-13 Traceparent (closes F28).** Syntactically invalid string →
  accept + replace with host-minted value + log (S-138 semantics).
  Non-string type → `protocol_error`.
- **R-14 Secrets (closes F23; ADR-0014).** `secret.get` returns
  `{handle_id, labels:["secret"]}` — never a value; response meta MUST carry
  `labels:["secret"]`; dedupe-exempt (R-4); secret-labelled payloads are
  rejected in `history.append`, `checkpoint.save`, `memory.put`,
  `artifact.put`, signals, and child inputs (`taint_violation`).
- **R-15 Canonical encoding + PRNG (closes F6/F7).** All byte-identity,
  fingerprint-equality, and cross-language parity claims in 04/07 are
  **gated on ADR-0016** (canonical encoding + PRNG/UUID algorithms + test
  vectors), an M1 entry gate before `arp/1` freeze. Until it lands, equality
  claims are within-implementation only. S-020 amended (no "recorded seed").
- **R-16 Remote profile (closes F26).** POST-response routing (body vs SSE
  stream), token lifetime/refresh/`jti`/attempt binding, mTLS cases, and WS
  binary rule are decided by the M1 remote-profile ADR. Until it lands,
  remote transport is an *optional capability outside the arp/1 freeze*;
  same-attempt reconnect golden = GT-14 (M2).
- **R-17 `waiting_reason` home (closes F13).** Host run-record field derived
  by the host (threshold-aware per 04 §6.4 as reconciled), exposed via query
  snapshots and run-summary APIs (02). `status.set` remains display-only
  narration. GT-4 parking is a host transition, not an agent message.
- **R-18 Timers (closes F13/F31).** `delay_ms` is authoritative; host computes
  and stores `scheduled_for = recorded_at + delay_ms` and echoes it in the
  ack. `wake_at` is an advisory hint only. `ctx.sleepUntil` converts via the
  anchored `ctx.now()` at issue time (recorded in the command).
- **R-19 Unknown fields (closes F27).** Receivers MUST ignore unknown fields
  for authority purposes and MUST NOT persist them (07 F2 aligned to this).
  Missing-meta-field errors carry `details.subcode="missing_meta:<field>"`.
- **R-20 Golden transcripts canonical (closes GT drift).** §6.13.3 GT-1…GT-10
  are canonical. 07's GT-01…GT-10 are superseded by the mapping in
  07-test-strategy reconciliation. Added: **GT-11** model happy path
  (non-streaming generate + structured object), **GT-12** concurrent
  branches + join (permuted completions), **GT-13** malformed frames +
  shutdown.prepare, **GT-14** remote same-attempt reconnect (M2, post
  remote ADR), **GT-15** secret.get existence-hiding + slot substitution,
  **GT-16** wait race + loser cancellation. Catalog recount: 78 methods
  (49 A→H requests, 8 A→H notifications, 5 H→A requests, 11 H→A
  notifications, 4 streaming, `initialize`).
