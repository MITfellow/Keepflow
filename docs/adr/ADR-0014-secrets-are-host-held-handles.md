# ADR-0014: Secrets are host-held handles, never sandbox values

- **Status:** accepted
- **Date:** 2026-12-09
- **Owner:** coordinator (hostile-review blocker: 05 §2.16 vs 06 §9 vs 03 `secret.get`)
- **Related:** `docs/sdk/03-protocol.md` §6.5.3, `docs/sdk/05-api-design.md` §2.16, `docs/sdk/06-security-model.md` §9

## Context

Three incompatible models were drafted: (a) 05 promised an opaque
`SecretHandle` substituted by the gateway, with a `.present` existence
flag; (b) 06 returned the plaintext value into sandbox memory;
(c) 03 returned `{value}` over the wire. Only (a) matches the prompt's
own rule (§14.3: secrets may only bind to declared host-injected
credential slots inside the Tool Gateway; §2.1 zero ambient authority),
but 05's `.present` flag is an existence oracle that 03 correctly forbids
(not-granted and non-existent must be indistinguishable).

## Decision — handle/slot model

1. `ctx.secrets.get(name)` returns an opaque **`SecretHandle`** on success.
   The wire result is `{ handle_id, labels: ["secret"] }`. The secret
   value **never enters the sandbox**, in no mode, at no layer.
2. No existence oracle: not-granted and non-existent names both fail with
   `permission_denied` (existence-hiding). `SecretHandle` has no
   `.present`, no `.value`, and is not string-coercible to anything but
   `[secret:<name>]` (a fixed redacted rendering).
3. Handles may be placed **only** where a tool declares a credential slot
   (manifest/tool-schema `credentialSlot: true` params). On the wire the
   handle serializes as `{"$secret_ref": "<handle_id>"}` inside
   `tool.call` args; the gateway resolves it at the boundary. A
   `$secret_ref` in any non-credential position, or a raw string argument
   matching a canary secret value, fails `taint_violation`.
4. Handles never flow to: model context (host rejects secret-labelled
   payloads to models per 03 §6.10.4 / 06 §5.5), `log`, `ui.render`,
   `error.report`, `run.complete`, memory, artifacts, or history.
   SDK-side attempts throw `SecretExposureError` before emission;
   host-side canary redaction is the backstop, not the primary control.
5. Handles are run-scoped and attempt-scoped: they die with the attempt.
   On replay, `ctx.secrets.get` re-mints a fresh handle for the same
   logical step (recorded by step_path; the *value* is re-resolved by
   the host, never replayed from history).
6. Handles cannot be persisted by the agent (serialization of a handle
   outside a credential slot throws in SDK; host rejects `$secret_ref`
   in `history.append`/`memory.put`/`artifact.put` payloads).

## Consequences

- 06 §9 is rewritten: no "returns the value into sandbox memory" text;
  canary set = values the gateway/vault knows, enforced at sinks.
- 05 §2.16 loses `.present`; EX-28's tool-arg usage is valid *only*
  because the declared param is a credential slot (example annotated).
- Tools that need raw secret values inside agent computation cannot be
  expressed — by design; such needs become credential-slot tool params
  or host-side integrations. This is the price of §2.1 and is stated
  plainly in 05.
- Trigger to revisit: a legitimate agent-computation use case that
  cannot be expressed as a credential slot (requires new ADR + threat
  analysis; never a quiet relaxation).
