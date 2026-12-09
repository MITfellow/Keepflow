# ADR-0015: Approval binds to canonical args; taint provenance is host-authoritative

- **Status:** accepted
- **Date:** 2026-12-09
- **Owner:** coordinator (hostile-review blockers: approval preview spoofing, interceptor mutation, missing taint surface)
- **Related:** `docs/sdk/05-api-design.md` §2.9/§4.5, `docs/sdk/06-security-model.md` §5, `docs/sdk/03-protocol.md` §6.10.4; precedent: `apps/api/src/runtime/service.ts` resume binding (`approval_mismatch`)

## Context

Approvals were agent-authored free-text previews with no binding to the
actual tool arguments (prompt-injection could spoof the preview; an
interceptor could rewrite args post-approval — 06 T-17 admitted the gap).
Separately, 06's taint gates depended on per-argument labels that no
05 Layer-1 signature carried, and 06 invented helper APIs
(`taint.join`, `ctx.spawn`, `ctx.effect`) that do not exist in 05/04.

## Decision

### Approval binding (closes T-17 in spec)

1. The approver-facing preview is **host-rendered from canonical args**
   (tool name, args, grant snapshot, risk). Agent-supplied preview text
   is shown only as a clearly-labelled subordinate "agent note".
2. The approval record stores
   `hash(run_id, step_path, tool, canonical_args, grant_snapshot)`.
   Dispatch re-computes and compares; mismatch (including interceptor
   mutation, arg editing outside an approved `edit` action) fails closed
   with `approval_mismatch` and executes nothing — the same binding the
   current runtime resume path already enforces
   (`apps/api/src/runtime/service.ts`).
3. `edit` decisions are valid only against an `editSchema` declared at
   request time; edited args are re-validated and re-hashed; the approver
   sees the diff against the host-rendered preview.
4. Interceptors **cannot mutate** tool args or model prompts. They may
   observe, annotate telemetry, add labels, or block with a typed error.
   Any mutation claim in 05 §4.5 is removed; mutation needs go through
   approval `edit` or a new recorded step.

### Taint provenance (host-authoritative, SDK-assisted)

1. Every host-returned value (tool/model/memory/artifact results) is
   **labelled in history** by the host (join of input labels per 03
   §6.10.4; model outputs inherit the join of their prompt/context
   labels). History is the authoritative lineage.
2. The SDK additionally brands returned values in-agent (TS: branded
   wrapper/WeakMap; Py: wrapper type) so label joins propagate when the
   agent passes values between `ctx.*` calls; the SDK sends computed
   `labels[]` in `meta` as *advisory* input.
3. The host never trusts agent-claimed cleanliness: kernel checks use
   host lineage (history labels + content matching against recorded
   tainted outputs). Agent-downgraded labels are ignored upward
   (host takes max(agent-claimed, lineage-derived) per argument).
4. **Labelled flows rule (resolves the `pii ∨ tainted = secret` trap):**
   the join lattice stands, but *model context* is gated by the
   manifest's declared data practices per tier/provider (03 §6.10.4),
   not by a blanket secret ban. `secret` values/handles never enter
   model context (ADR-0014); `pii`/`tainted` composites may enter a
   model call only when the manifest declares that tier/provider
   practice, and the model call's inputs are recorded with those labels
   so outputs inherit them. The email+webpage summarization case is
   therefore legal under a declared practice and tainted thereafter.
5. Compaction and evaluator outputs inherit the join of their inputs;
   no sanitization downgrade exists until a sanitizer ADR defines
   certifiable downgrade operators (06 OPEN §12.1 stays open; patterns
   claiming downgrade are marked unsafe-until-then).
6. Approval-denied observations returned to the agent are redacted
   summaries (host-generated), never raw denied args.

## Consequences

- 05 gains a labels/branding paragraph in §2 and loses interceptor
  mutation; 09's compaction/denial-observation patterns get label
  annotations; 06 deletes invented helpers and gains T-rows for preview
  spoofing + interceptor rewrite (now mitigated-by-design).
- Existing platform behavior (approval-bound resume in
  `apps/api/src/runtime/service.ts`) becomes the normative precedent,
  not a divergent implementation.
- Trigger to revisit: sanitizer certification design (own ADR).
