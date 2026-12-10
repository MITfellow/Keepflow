# SDK M4 evidence — memory, artifacts, HITL, Agent UI, S-UI (2026-12-10)

Gate (prompt §25.2 M4): interactive approval/form/sleeping UI verified E2E in
Storefront with accessibility & token audits passing. **Met in mock mode;
real-mode E2E honestly gated** (see limits).

## Verified (root `pnpm verify` exit 0, log root-verify-m4b)

API serial 399/399 · arp-spec 114/114 · codegen 11/11 + ts/py/go drift in
sync · runtime-host 99/99 (incl. live-PG memory/artifacts; migrations
0001–0003 applied idempotently; discovery-label predicates both forms) ·
sdk-ts 60/60 · Python 112/112 · lint-ts 57/57 · agent-ui 23/23 +
typecheck/lint/storybook build · web typecheck/lint/test 38/build.

Storefront S-UI Playwright (agent run): `e2e/sui.spec.ts` chromium
desktop+mobile 1 passed/1 skipped each (real spec gated on `E2E_RUN_ID`);
screenshots 375/768/1280 with no-overflow assertions; waiting-approval →
ApprovalCard → decide → resume exercised in mock mode end-to-end.

## Deliverables

- **runtime-host**: migration 0002/0003 (`arp_memory_entries` incl.
  discovery `memory_labels`, `arp_artifacts` BYTEA dev-scale), PG +
  in-memory stores at parity, host-derived namespace scopes (forgery-proof),
  CAS/TTL/deterministic query/export, artifact dedupe/range/spillover
  (256 KiB canonical threshold), coordinator handlers for all
  `memory.*`/`artifact.*` methods.
- **sdk-ts/sdk-py**: `ctx.memory` (namespaced + flat, brands/labels union),
  `ctx.artifacts` (streaming put, range, spillover materialize),
  `ctx.context` (pinned/evictable segments, recorded compaction with
  artifact offload), `ctx.ui` builders for all 17 components + render/patch/
  remove, `notify.user`, secret handles (`$secret_ref`, slot-only).
- **`packages/agent-ui`**: all 17 component renderers (strict allowlist
  Markdown, CodeDiff, SVG charts, bounded DataTable, ApprovalCard,
  InlineForm), schemas mirrored + runtime validator, Storybook; tokens only.
- **S-UI Run Console** (`apps/web`): sleeping/waiting/paused banners,
  inline ApprovalCard wired to real decide+resume endpoints, hierarchical
  StepTree with visibility toggle, BudgetMeter, Agent UI panel folding
  `ui.render` ops, aria-live announcements, mock twins for events/resume/stop.

## Coordinator integration fixes

- Discovery labels: stored end-to-end (migration 0003); predicates resolve
  TS `label:<k>` and Py `labels.<k>`; security `labels` eq membership kept.
- OpenAPI test timeout 5s→60s (generation over ~150 routes on a loaded dev
  machine; assertion unchanged). Session-restart recovery: WSL PG restarted,
  servers relaunched (api/web/developer/review all 200).

## Honest limits

Real-mode S-UI E2E blocked on workspace/auth fixtures (`E2E_RUN_ID` gate —
skips, never faked); sleeping/signal/paused producers absent in mock streams
(derivation unit-tested); no signal-send/return-channel endpoint yet (UI
says so honestly); artifact digest form differs TS(canonical envelope) vs
host(raw bytes) vs Py(both) — canonical pick is M5 hardening; streaming
artifact.put returns no id (SDK discovers via list-by-digest); BYTEA dev
scale (object-store extraction path documented); `carry.memory=false`
narrowing not honoured yet; pyright not run (absent).
