import type { AgentDetail } from "@agentstore/contracts";

/**
 * Manifest scope lint (D4, pure): checks a manifest against the
 * organization's declared tools (org_tools) and, when a previous
 * manifest is supplied, flags permission/autonomy widening between
 * versions. No I/O, no database — callers pass plain data.
 *
 * Coverage (permission_without_tool): a permission scope is covered
 * when any org tool scope equals it, when the permission scope is
 * nested under a tool scope (`weather.read` covers `weather.read.now`),
 * or when an org tool whose slug is used by the manifest has the
 * permission scope nested under its slug.
 *
 * Finding order is deterministic: high-risk approval errors first,
 * then tool-coverage warnings, then widening findings grouped by
 * rule (permission_added, permission_risk_escalated,
 * autonomy_increased, approval_mode_loosened, tool_added), each in
 * manifest order within its group.
 */

export type LintSeverity = "error" | "warning" | "info";

export interface LintFinding {
  severity: LintSeverity;
  code: string;
  path: string;
  message: string;
}

/** Minimal structural view of a manifest the lint rules read. */
export interface LintManifestLike {
  permissions?: Array<{
    scope: string;
    risk?: string;
    alwaysRequiresApproval?: boolean;
  }>;
  toolsUsed?: string[];
  autonomyLevel?: number;
  defaultApprovalMode?: string;
}

export interface LintOrgTool {
  slug: string;
  scopes: string[];
  risk: string;
  endpointUrl?: string | null;
}

export interface LintManifestOptions {
  orgTools: LintOrgTool[];
  previousManifest?: LintManifestLike | null;
}

export const RISK_RANK: Record<string, number> = { low: 0, medium: 1, high: 2 };

const APPROVAL_MODE_RANK: Record<string, number> = {
  ask_every_time: 0,
  ask_risky: 1,
  autonomous: 2,
};

/** Finding codes that describe widening versus the previous manifest. */
export const WIDENING_CODES: ReadonlySet<string> = new Set([
  "permission_added",
  "permission_risk_escalated",
  "autonomy_increased",
  "approval_mode_loosened",
  "tool_added",
]);

function riskRank(risk: string | undefined): number {
  return risk !== undefined && risk in RISK_RANK ? (RISK_RANK[risk] as number) : 1;
}

function approvalRank(mode: string | undefined): number {
  return mode !== undefined && mode in APPROVAL_MODE_RANK ? (APPROVAL_MODE_RANK[mode] as number) : 1;
}

function isCovered(
  permScope: string,
  orgTools: LintOrgTool[],
  toolsUsed: string[],
): boolean {
  for (const tool of orgTools) {
    for (const toolScope of tool.scopes) {
      if (toolScope === permScope || permScope.startsWith(`${toolScope}.`)) return true;
    }
    if (toolsUsed.includes(tool.slug) && permScope.startsWith(`${tool.slug}.`)) return true;
  }
  return false;
}

/**
 * Lint one manifest. Accepts a full AgentDetail (the common case) or
 * any partial manifest-like object; missing arrays read as empty and
 * missing scalars read as neutral (medium risk / ask_risky), so a
 * draft override that omits fields lints safely instead of throwing.
 */
export function lintManifest(
  manifest: AgentDetail | LintManifestLike,
  opts: LintManifestOptions,
): LintFinding[] {
  const findings: LintFinding[] = [];
  const permissions = manifest.permissions ?? [];
  const toolsUsed = manifest.toolsUsed ?? [];
  const orgTools = opts.orgTools ?? [];

  // --- high_risk_without_approval (mirrors catalog/validate.ts) ---
  permissions.forEach((perm, i) => {
    if (perm.risk === "high" && !perm.alwaysRequiresApproval) {
      findings.push({
        severity: "error",
        code: "high_risk_without_approval",
        path: `permissions.${i}`,
        message: "High-risk permissions must always require approval.",
      });
    }
  });

  // --- permission_without_tool ---
  permissions.forEach((perm, i) => {
    if (!isCovered(perm.scope, orgTools, toolsUsed)) {
      findings.push({
        severity: "warning",
        code: "permission_without_tool",
        path: `permissions.${i}.scope`,
        message: `Permission scope "${perm.scope}" is not covered by any tool declared for this organization.`,
      });
    }
  });

  // --- tool_scope_without_permission ---
  const permissionScopes = new Set(permissions.map((p) => p.scope));
  orgTools.forEach((tool) => {
    const usedIndex = toolsUsed.indexOf(tool.slug);
    if (usedIndex < 0) return;
    tool.scopes.forEach((scope) => {
      if (!permissionScopes.has(scope)) {
        findings.push({
          severity: "warning",
          code: "tool_scope_without_permission",
          path: `toolsUsed.${usedIndex}`,
          message: `Tool "${tool.slug}" declares scope "${scope}" but the manifest does not request that permission.`,
        });
      }
    });
  });

  // --- widening vs previous manifest ---
  const previous = opts.previousManifest ?? null;
  if (previous) {
    const prevPermissions = previous.permissions ?? [];
    const prevScopes = new Set(prevPermissions.map((p) => p.scope));
    const prevByScope = new Map<string, { risk?: string }>();
    for (const p of prevPermissions) {
      if (!prevByScope.has(p.scope)) prevByScope.set(p.scope, p);
    }

    permissions.forEach((perm, i) => {
      if (!prevScopes.has(perm.scope)) {
        findings.push({
          severity: "warning",
          code: "permission_added",
          path: `permissions.${i}.scope`,
          message: `Permission scope "${perm.scope}" was not requested in the previous version.`,
        });
      }
    });

    permissions.forEach((perm, i) => {
      const prev = prevByScope.get(perm.scope);
      if (!prev) return;
      if (riskRank(perm.risk) > riskRank(prev.risk)) {
        findings.push({
          severity: "warning",
          code: "permission_risk_escalated",
          path: `permissions.${i}.risk`,
          message: `Permission "${perm.scope}" risk increased from ${prev.risk ?? "medium"} to ${perm.risk ?? "medium"}.`,
        });
      }
    });

    const prevAutonomy = previous.autonomyLevel ?? 0;
    const autonomy = manifest.autonomyLevel ?? 0;
    if (autonomy > prevAutonomy) {
      findings.push({
        severity: "warning",
        code: "autonomy_increased",
        path: "autonomyLevel",
        message: `Autonomy level increased from ${prevAutonomy} to ${autonomy}.`,
      });
    }

    const prevMode = previous.defaultApprovalMode ?? "ask_risky";
    const mode = manifest.defaultApprovalMode ?? "ask_risky";
    if (approvalRank(mode) > approvalRank(prevMode)) {
      findings.push({
        severity: "warning",
        code: "approval_mode_loosened",
        path: "defaultApprovalMode",
        message: `Approval mode loosened from ${prevMode} to ${mode}.`,
      });
    }

    const prevTools = new Set(previous.toolsUsed ?? []);
    toolsUsed.forEach((tool, i) => {
      if (!prevTools.has(tool)) {
        findings.push({
          severity: "warning",
          code: "tool_added",
          path: `toolsUsed.${i}`,
          message: `Tool "${tool}" was not used in the previous version.`,
        });
      }
    });
  }

  return findings;
}
