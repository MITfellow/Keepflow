/**
 * Policy engine (M5 kernel, pure): decides allow / deny /
 * needs_approval for a requested agent action.
 *
 * Precedence (highest first):
 *   1. kill switch on                    → deny (kill_switch_active)
 *   2. no matching active grant          → deny (no_matching_grant)   [deny by default]
 *   3. frozen grant diverged             → needs_approval (frozen_grant_changed)
 *   4. injection flags present           → needs_approval (injection_flagged)
 *   5. alwaysRequiresApproval or high    → needs_approval (always_requires_approval)
 *   6. spend cap exceeded                → needs_approval (spend_cap_exceeded)
 *   7. approval mode: ask_every_time     → needs_approval (approval_mode)
 *      approval mode: ask_risky + risk≠low → needs_approval (approval_mode)
 *   8. otherwise                         → allow (granted)
 *
 * The engine is pure and deterministic: same input → same decision.
 * Property tests pin these invariants; mutation testing targets ≥80%.
 */

export type Risk = "low" | "medium" | "high";
export type ApprovalMode = "ask_every_time" | "ask_risky" | "autonomous";
export type Outcome = "allow" | "deny" | "needs_approval";

export interface GrantSnapshot {
  scope: string;
  resourcePattern: string;
  risk: string;
}

export interface Grant {
  id: string;
  scope: string;
  resourcePattern: string;
  risk: string;
  state: "active" | "revoked" | string;
  frozen?: boolean;
  frozenSnapshot?: GrantSnapshot | null;
}

export interface PolicyRequest {
  scope: string;
  resourcePattern: string;
  risk: Risk;
  alwaysRequiresApproval?: boolean;
  costMinor?: number;
  spendCapMinor?: number | null;
  /** Untrusted text attached to the request (agent output, fetched
   *  content). Pre-scanned by the injection scanner; flags here force
   *  approval even for otherwise-allowed actions. */
  injectionFlagCount?: number;
}

export interface PolicyContext {
  killSwitchEnabled: boolean;
  approvalMode: ApprovalMode;
  grants: Grant[];
  request: PolicyRequest;
}

export interface Decision {
  outcome: Outcome;
  code: string;
  reasons: string[];
  matchedGrantId?: string;
}

/** Scope match: exact, or trailing `.*` / `*` prefix wildcard with a label boundary. */
export function scopeMatches(grantedScope: string, requestedScope: string): boolean {
  if (grantedScope === requestedScope) return true;
  // A bare "*" grant covers every scope. The generic trailing-* branch below
  // has an empty prefix, so it would otherwise deny by default.
  if (grantedScope === "*") return true;
  if (grantedScope.endsWith(".*")) {
    return requestedScope.startsWith(grantedScope.slice(0, -1));
  }
  if (grantedScope.endsWith("*")) {
    const prefix = grantedScope.slice(0, -1);
    if (!requestedScope.startsWith(prefix)) return false;
    // Label boundary: "cal*" must not match "calendar.read".
    return prefix.endsWith(".") || requestedScope.length === prefix.length || requestedScope[prefix.length] === ".";
  }
  return false;
}

const RISK_RANK: Record<string, number> = { low: 0, medium: 1, high: 2 };

/** A grant covers a request only if its risk ceiling reaches the request risk. */
export function grantCoversRisk(grantRisk: string, requestRisk: string): boolean {
  const g = RISK_RANK[grantRisk] ?? 1;
  const r = RISK_RANK[requestRisk] ?? 1;
  return g >= r;
}

/** Resource match: exact, `*` (all), or trailing-`*` prefix. */
export function resourceMatches(grantedPattern: string, requested: string): boolean {
  if (grantedPattern === "*") return true;
  if (grantedPattern === requested) return true;
  if (grantedPattern.endsWith("*")) {
    return requested.startsWith(grantedPattern.slice(0, -1));
  }
  return false;
}

export function findMatchingGrant(grants: Grant[], req: PolicyRequest): Grant | undefined {
  return grants.find(
    (g) =>
      g.state === "active" &&
      scopeMatches(g.scope, req.scope) &&
      resourceMatches(g.resourcePattern, req.resourcePattern) &&
      grantCoversRisk(g.risk, req.risk),
  );
}

export function decide(ctx: PolicyContext): Decision {
  const { request } = ctx;

  if (ctx.killSwitchEnabled) {
    return {
      outcome: "deny",
      code: "kill_switch_active",
      reasons: ["Workspace kill switch is on — all agent actions are stopped."],
    };
  }

  const grant = findMatchingGrant(ctx.grants, request);
  if (!grant) {
    return {
      outcome: "deny",
      code: "no_matching_grant",
      reasons: [
        `No active grant covers ${request.scope} on ${request.resourcePattern}. Deny by default.`,
      ],
    };
  }

  if (grant.frozen && grant.frozenSnapshot) {
    const snap = grant.frozenSnapshot;
    if (
      snap.scope !== grant.scope ||
      snap.resourcePattern !== grant.resourcePattern ||
      snap.risk !== grant.risk ||
      snap.scope !== request.scope ||
      snap.risk !== request.risk
    ) {
      return {
        outcome: "needs_approval",
        code: "frozen_grant_changed",
        reasons: [
          "This grant was frozen at approval time and its terms have changed. Fresh approval is required.",
        ],
        matchedGrantId: grant.id,
      };
    }
  }

  if ((request.injectionFlagCount ?? 0) > 0) {
    return {
      outcome: "needs_approval",
      code: "injection_flagged",
      reasons: [
        "The action carries untrusted content flagged as a possible prompt injection. Review before it runs.",
      ],
      matchedGrantId: grant.id,
    };
  }

  if (request.alwaysRequiresApproval || request.risk === "high") {
    return {
      outcome: "needs_approval",
      code: "always_requires_approval",
      reasons: ["This action always requires your approval, even with a grant."],
      matchedGrantId: grant.id,
    };
  }

  if (
    request.spendCapMinor != null &&
    request.costMinor != null &&
    request.costMinor > request.spendCapMinor
  ) {
    return {
      outcome: "needs_approval",
      code: "spend_cap_exceeded",
      reasons: [
        `Estimated cost ${request.costMinor} exceeds the spend cap ${request.spendCapMinor} (minor units).`,
      ],
      matchedGrantId: grant.id,
    };
  }

  if (ctx.approvalMode === "ask_every_time") {
    return {
      outcome: "needs_approval",
      code: "approval_mode",
      reasons: ["Workspace is set to ask before every action."],
      matchedGrantId: grant.id,
    };
  }

  if (ctx.approvalMode === "ask_risky" && request.risk !== "low") {
    return {
      outcome: "needs_approval",
      code: "approval_mode",
      reasons: ["Workspace asks before risky actions, and this action is not low risk."],
      matchedGrantId: grant.id,
    };
  }

  return {
    outcome: "allow",
    code: "granted",
    reasons: ["Covered by an active grant and workspace policy."],
    matchedGrantId: grant.id,
  };
}

// ---------------------------------------------------------------------------
// ADR-0020 device policy state (appended): DB read of the SAME
// `workspaces.killSwitchEnabled` column that `setKillSwitch`
// (kernel/service.ts) writes and `evaluateForWorkspace` reads. This is
// the single-source getter for device revocation propagation — no
// parallel state. Returns null when the workspace does not exist.
// Imports live in this appended block so the pure engine above is
// untouched (ES imports are hoisted; placement is cosmetic).
// ---------------------------------------------------------------------------
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { workspaces } from "../db/schema.js";

export interface WorkspacePolicyState {
  workspaceId: string;
  killSwitchEnabled: boolean;
}

export async function getWorkspacePolicyState(
  db: Db,
  workspaceId: string,
): Promise<WorkspacePolicyState | null> {
  const rows = await db
    .select({ id: workspaces.id, killSwitchEnabled: workspaces.killSwitchEnabled })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  const row = rows[0];
  if (!row) return null;
  return { workspaceId: row.id, killSwitchEnabled: row.killSwitchEnabled };
}
