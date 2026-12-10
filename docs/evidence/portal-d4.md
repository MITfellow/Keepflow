# Portal D4 — Studio and playground (2026-12-10)

Root `pnpm verify` **exit 0**; live coordinator smoke reproduced tool registration (incl. SSRF rejection), lint widening, dry-run playground, and live-test gating over HTTP.

## Delivered

- **Migration 0021**: `runs.source` (default `production`) + `runs.organization_id`, `organizations.live_test_enabled`, `org_tools` (unique org+slug) with lax-default RLS. Applied to dev DB; down verified in rolled-back transaction.
- **Org tools** (`POST/GET/DELETE /dev/v1/organizations/:orgId/tools`): scope declarations + risk; private endpoints pass the existing SSRF egress guard at registration (`https://127.0.0.1/...` → 422 `ssrf_blocked`); disable is soft (row retained, `enabled=false`).
- **Scope linter** (pure `catalog/scopeLint.ts`): `high_risk_without_approval` (error, mirrors validator), `permission_without_tool`, `tool_scope_without_permission`, and semantic widening vs the previous version — `permission_added`, `permission_risk_escalated`, `autonomy_increased`, `approval_mode_loosened`, `tool_added` (the G3 detection segment; enforcement at D6).
- **Playground** (`catalog/playground.ts`): runs carry `source='developer_test'` + `organization_id`.
  - *Dry-run* (default): recorded execution against the draft version — plan/model/tool steps recorded with zero real calls, trace events in `run_events`, snapshot in `run.output` (`providerKind:"playground-recorder"`, `toolExecuted:false`), cost 0.
  - *Live-test*: gated in order — org opt-in (`live_test_not_enabled` 403) → per-run confirmation (`confirmation_required` 422) → published version required (`not_published` 422) → workspace kill-switch — then the real executor (`createRun`/`executeRun`) runs it.
- **Packaging**: `POST .../agents/:slug/package` builds the release candidate from the draft; with a signature envelope it submits through the D3 orchestrator, otherwise returns the manifest + signing instructions (private keys never enter the portal).
- **Frontend**: Studio page (`/build/studio`) — agent picker, tool registry, grouped lint findings with a separate widening section, playground panel (dry-run default, live-test warning/opt-in/confirmation gating, trace + snapshot detail), packaging card.
- **Spec**: tools block replaced with implemented routes + lint/playground/package/opt-in paths (57 paths, YAML valid).
- **Repo fix**: root `.gitignore` `build/` was silently ignoring the portal source route group `apps/developer/src/app/build/**` since D0 — negation added; the previously untracked placeholder pages are now tracked.

## Verified

- `devStudio.flow.test.ts` 5/5 (live DB): SSRF 422, duplicate-slug 409, soft-disable, clean lint, override findings, widening codes, dry-run recorded (`toolExecuted===false`), live-test gate order, package unsigned, cross-org 404. Regression: devReleases 6 + devListings 4 green.
- Coordinator live smoke: tool ok/SSRF-422 → draft with permissions → stored lint findings `[]` → widened override names `permission_added, autonomy_increased` → dry-run completed with 8 trace events + snapshot → live-test 403 → package `submitted:false`.
- Root `pnpm verify` exit 0.

## Known limits (honest)

- Dry-run recorder is a bounded in-process simulation against the draft (recorded steps, no model/tool execution) — it proves traces/snapshots/gating, not agent quality; live-test against a published agent was gate-tested only (actual execute path is the existing runtime's, exercised by M7 suites).
- Lint widening baseline: override compares against stored draft; no-override compares against the second-latest version (inferred from available version history).
- Studio authors declarative metadata (tools/permissions) around the D2 editor manifest; it is not a visual graph editor (Studio IR interpreter remains the graph-execution path from M6).
- Live-test opt-in has no GET endpoint — UI state is session-local until toggled (stated in the panel).
