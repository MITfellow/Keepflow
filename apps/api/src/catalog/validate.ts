import { AgentDetailSchema, type AgentDetail } from "@agentstore/contracts";
import { canonicalJson } from "./canonical.js";

/**
 * Package validator + scanner (M2, spec §2).
 * Layer 1: strict contract shape (unknown fields rejected).
 * Layer 2: semantic safety rules with stable error codes — publisher
 * text is plain text only, URLs are https without credentials, pricing
 * is coherent, high-risk permissions always require approval.
 */

export interface ValidationIssue {
  code: string;
  path: string;
  message: string;
}

export class PackageValidationError extends Error {
  readonly code = "package_invalid" as const;
  constructor(readonly issues: ValidationIssue[]) {
    super(`Package rejected: ${issues.map((i) => `${i.path}: ${i.code}`).join(", ")}`);
    this.name = "PackageValidationError";
  }
}

const ALLOWED_KEYS = new Set(Object.keys(AgentDetailSchema.shape));
const MAX_CANONICAL_BYTES = 256 * 1024;
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;
const SCOPE_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const CATEGORY_RE = /^[a-z0-9][a-z0-9-]*$/;
const LANGUAGE_RE = /^[a-z]{2,3}(-[A-Z]{2})?$/;
const REGION_RE = /^([A-Z]{2}|worldwide)$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const MARKUP_RE = /<\s*\/?(script|iframe|img|svg|a|div|span|html|body|style)\b/i;
const JS_URL_RE = /javascript\s*:|data\s*:\s*text\/html/i;
const HANDLER_RE = /\bon[a-z]+\s*=/i;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
// The local block is PUBLIC publisher-declared info (P2 C-3): reject
// obvious credential material so secrets are never published in it.
const SECRET_LIKE_RE =
  /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b\s*[:=]|Bearer\s+[A-Za-z0-9._-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bsk-[A-Za-z0-9_-]{16,}\b|\bghp_[A-Za-z0-9]{20,}\b|:\/\/[^/\s:@]+:[^/\s@]+@/i;
const NETWORK_DESTINATION_RE = /^([A-Za-z0-9.-]+)(?::([0-9]+))?$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkUrl(value: string, path: string, issues: ValidationIssue[]): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    issues.push({ code: "url_invalid", path, message: "URL cannot be parsed." });
    return;
  }
  if (url.protocol !== "https:") {
    issues.push({ code: "url_not_https", path, message: "URLs must be https." });
    return;
  }
  if (url.username || url.password) {
    issues.push({ code: "url_with_credentials", path, message: "URLs must not embed credentials." });
  }
}

function checkText(value: string, path: string, issues: ValidationIssue[], max: number): void {
  if (value.length > max) {
    issues.push({ code: "text_too_long", path, message: `Text exceeds ${max} characters.` });
  }
  if (MARKUP_RE.test(value) || JS_URL_RE.test(value) || HANDLER_RE.test(value)) {
    issues.push({ code: "markup_detected", path, message: "Publisher text is plain text — markup and script URLs are rejected." });
  }
}

type LocalBlock = NonNullable<AgentDetail["local"]>;

/** A local block with no entries anywhere counts as no block (C-3). */
function isEmptyLocalBlock(local: LocalBlock): boolean {
  return (
    !local.operatingSystems?.length &&
    !local.architectures?.length &&
    !local.projectAccess?.reads?.length &&
    !local.projectAccess?.writes?.length &&
    !local.commands?.length &&
    !local.networkDestinations?.length &&
    !local.localTools?.length &&
    !local.installers?.length
  );
}

/**
 * Project-access patterns are project-relative globs, never absolute:
 * reject a leading "/" or "\\" (incl. UNC), Windows drive prefixes
 * ("C:\\" / "C:/" / drive-relative "C:foo"), a leading "~" home
 * segment, and any ".." segment (incl. %2e-encoded) — traversal must
 * be impossible to declare, not just ungranted at runtime.
 */
function isRelativeProjectPattern(value: string): boolean {
  if (value.startsWith("/") || value.startsWith("\\") || value.startsWith("~")) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  const segments = value.split(/[\\/]+/);
  return segments.every((segment) => {
    const decoded = segment.replace(/%2e/gi, ".");
    return decoded !== "..";
  });
}

function checkLocalString(
  value: string,
  path: string,
  issues: ValidationIssue[],
  invalidCode: string,
  invalidMessage: string,
): void {
  if (value.trim().length === 0 || CONTROL_RE.test(value)) {
    issues.push({ code: invalidCode, path, message: invalidMessage });
  }
  if (SECRET_LIKE_RE.test(value)) {
    issues.push({
      code: "manifest_local_secret_like",
      path,
      message: "The local block is public — it must not contain credentials or secret-looking values.",
    });
  }
}

function checkNetworkDestination(value: string, path: string, issues: ValidationIssue[]): void {
  const invalid = (): void => {
    issues.push({
      code: "manifest_local_network_destination_invalid",
      path,
      message: "Network destinations must be host[:port] with a port between 1 and 65535.",
    });
  };
  if (value.trim().length === 0 || CONTROL_RE.test(value) || /\s/.test(value) || value.includes("*")) {
    invalid();
    return;
  }
  if (SECRET_LIKE_RE.test(value)) {
    issues.push({
      code: "manifest_local_secret_like",
      path,
      message: "The local block is public — it must not contain credentials or secret-looking values.",
    });
  }
  const match = NETWORK_DESTINATION_RE.exec(value);
  if (!match) {
    invalid();
    return;
  }
  const host = match[1] as string;
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      invalid();
      return;
    }
  }
  const hostOk = host.split(".").every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label),
  );
  if (!hostOk) invalid();
}

/**
 * Layer-2 checks for the public local block (P2 C-3). Runs whenever a
 * block is present — even for cloud-only listings — so a declared
 * block is always shape-checked. Command *prefix* semantics (parsing
 * and allowlisting) are enforced by the Local Kernel (L2, ADR-0021);
 * here commands are bounded by length/control/secret shape only.
 */
function checkLocalBlock(m: AgentDetail, issues: ValidationIssue[]): void {
  if (m.runtimeLocations?.includes("local") && (!m.local || isEmptyLocalBlock(m.local))) {
    issues.push({
      code: "manifest_local_block_required",
      path: "local",
      message: "Agents that run locally must declare a non-empty local block.",
    });
  }
  const local = m.local;
  if (!local) return;

  const projectAccess = local.projectAccess;
  if (projectAccess) {
    projectAccess.reads?.forEach((v, i) => {
      checkLocalString(v, `local.projectAccess.reads.${i}`, issues, "manifest_local_project_access_invalid", "Project access patterns must be project-relative.");
      if (!isRelativeProjectPattern(v)) {
        issues.push({
          code: "manifest_local_project_access_invalid",
          path: `local.projectAccess.reads.${i}`,
          message: "Project access patterns must be project-relative — no absolute paths, drive prefixes, home segments, or \"..\" traversal.",
        });
      }
    });
    projectAccess.writes?.forEach((v, i) => {
      checkLocalString(v, `local.projectAccess.writes.${i}`, issues, "manifest_local_project_access_invalid", "Project access patterns must be project-relative.");
      if (!isRelativeProjectPattern(v)) {
        issues.push({
          code: "manifest_local_project_access_invalid",
          path: `local.projectAccess.writes.${i}`,
          message: "Project access patterns must be project-relative — no absolute paths, drive prefixes, home segments, or \"..\" traversal.",
        });
      }
    });
  }

  // Length + control (incl. newline) + secret shape only; prefix
  // semantics are kernel L2 (see checkLocalBlock doc comment).
  local.commands?.forEach((v, i) => {
    checkLocalString(v, `local.commands.${i}`, issues, "manifest_local_command_invalid", "Commands must be single-line text without control characters.");
  });
  local.networkDestinations?.forEach((v, i) => {
    checkNetworkDestination(v, `local.networkDestinations.${i}`, issues);
  });
  local.localTools?.forEach((v, i) => {
    checkLocalString(v, `local.localTools.${i}`, issues, "manifest_local_text_invalid", "Local tool names must be single-line text without control characters.");
  });
  local.installers?.forEach((v, i) => {
    checkLocalString(v, `local.installers.${i}`, issues, "manifest_local_text_invalid", "Installer names must be single-line text without control characters.");
  });
}

export function validatePackage(input: unknown): AgentDetail {
  const issues: ValidationIssue[] = [];

  if (!isPlainObject(input)) {
    throw new PackageValidationError([
      { code: "schema_invalid", path: "$", message: "Package manifest must be a JSON object." },
    ]);
  }

  // Size bound (zip-bomb analogue for JSON packages): a cheap
  // JSON.stringify pre-check rejects oversized input BEFORE building
  // the canonical form, so oversized packages cost no canonical pass.
  let packageTooLarge = false;
  try {
    const quick = JSON.stringify(input);
    if (quick !== undefined && Buffer.byteLength(quick, "utf8") > MAX_CANONICAL_BYTES) {
      issues.push({ code: "package_too_large", path: "$", message: "Manifest exceeds 256 KiB." });
      packageTooLarge = true;
    }
  } catch {
    issues.push({ code: "schema_invalid", path: "$", message: "Manifest is not serializable JSON." });
    throw new PackageValidationError(issues);
  }
  if (!packageTooLarge) {
    try {
      if (Buffer.byteLength(canonicalJson(input), "utf8") > MAX_CANONICAL_BYTES) {
        issues.push({ code: "package_too_large", path: "$", message: "Manifest exceeds 256 KiB." });
      }
    } catch {
      issues.push({ code: "schema_invalid", path: "$", message: "Manifest is not serializable JSON." });
      throw new PackageValidationError(issues);
    }
  }

  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(key)) {
      issues.push({ code: "unknown_field", path: key, message: `Unknown manifest field "${key}".` });
    }
  }

  const parsed = AgentDetailSchema.safeParse(input);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      issues.push({
        code: "schema_invalid",
        path: issue.path.join(".") || "$",
        message: issue.message,
      });
    }
    throw new PackageValidationError(issues);
  }
  const m = parsed.data;

  // --- Identity ---
  if (!SLUG_RE.test(m.slug) || m.slug.length > 64) {
    issues.push({ code: "slug_invalid", path: "slug", message: "Slug must be lowercase words separated by hyphens (max 64)." });
  }
  if (!SEMVER_RE.test(m.version)) {
    issues.push({ code: "version_not_semver", path: "version", message: "Version must be semantic (major.minor.patch)." });
  }
  checkText(m.name, "name", issues, 120);
  if (m.name.trim().length === 0) {
    issues.push({ code: "schema_invalid", path: "name", message: "Name is required." });
  }
  checkText(m.tagline, "tagline", issues, 120);
  checkText(m.description, "description", issues, 20_000);
  m.canDo.forEach((s, i) => checkText(s, `canDo.${i}`, issues, 500));
  m.limitations.forEach((s, i) => checkText(s, `limitations.${i}`, issues, 500));

  // --- URLs ---
  checkUrl(m.supportUrl, "supportUrl", issues);
  checkUrl(m.privacyUrl, "privacyUrl", issues);
  checkUrl(m.termsUrl, "termsUrl", issues);
  checkUrl(m.statusUrl, "statusUrl", issues);
  if (m.sourceUrl !== null) checkUrl(m.sourceUrl, "sourceUrl", issues);

  // --- Taxonomy ---
  if (m.categories.length === 0 || m.categories.length > 10) {
    issues.push({ code: "category_invalid", path: "categories", message: "Between 1 and 10 categories are required." });
  }
  m.categories.forEach((c, i) => {
    if (!CATEGORY_RE.test(c) || c.length > 32) {
      issues.push({ code: "category_invalid", path: `categories.${i}`, message: "Categories are lowercase words with hyphens (max 32)." });
    }
  });
  m.languages.forEach((l, i) => {
    if (!LANGUAGE_RE.test(l)) {
      issues.push({ code: "language_invalid", path: `languages.${i}`, message: "Languages use BCP-47 codes like en or en-IN." });
    }
  });
  m.regions.forEach((r, i) => {
    if (!REGION_RE.test(r)) {
      issues.push({ code: "region_invalid", path: `regions.${i}`, message: "Regions are ISO alpha-2 codes or worldwide." });
    }
  });

  // --- Pricing coherence ---
  const p = m.pricing;
  if (p.model === "free" && p.amountMinor != null && p.amountMinor > 0) {
    issues.push({ code: "pricing_free_with_amount", path: "pricing.amountMinor", message: "Free agents cannot carry a price." });
  }
  if (p.model !== "free") {
    if (p.amountMinor == null) {
      issues.push({ code: "pricing_amount_required", path: "pricing.amountMinor", message: `${p.model} pricing requires amountMinor.` });
    }
    if (!p.currency) {
      issues.push({ code: "pricing_currency_required", path: "pricing.currency", message: `${p.model} pricing requires a currency.` });
    }
  }
  if (p.currency != null && !CURRENCY_RE.test(p.currency)) {
    issues.push({ code: "pricing_currency_invalid", path: "pricing.currency", message: "Currency is an ISO-4217 code like USD or INR." });
  }

  // --- Permissions ---
  m.permissions.forEach((perm, i) => {
    if (!SCOPE_RE.test(perm.scope)) {
      issues.push({ code: "permission_scope_invalid", path: `permissions.${i}.scope`, message: "Scope must look like calendar.read (lowercase dotted name)." });
    }
    if (perm.justification.trim().length < 10) {
      issues.push({ code: "permission_justification_short", path: `permissions.${i}.justification`, message: "Justification must explain the permission in plain language (10+ characters)." });
    }
    if (perm.resourcePattern.trim().length === 0 || perm.resourcePattern.length > 200) {
      issues.push({ code: "schema_invalid", path: `permissions.${i}.resourcePattern`, message: "Resource pattern is required (max 200)." });
    }
    if (perm.risk === "high" && !perm.alwaysRequiresApproval) {
      issues.push({ code: "high_risk_without_approval", path: `permissions.${i}`, message: "High-risk permissions must always require approval." });
    }
  });

  // --- Autonomy contradiction (spec §2) ---
  if (
    m.autonomyLevel >= 4 &&
    m.defaultApprovalMode === "autonomous" &&
    m.permissions.some((perm) => perm.alwaysRequiresApproval)
  ) {
    issues.push({
      code: "autonomy_contradiction",
      path: "autonomyLevel",
      message: "Autonomous mode contradicts permissions that always require approval.",
    });
  }

  // --- Local runtime block (P2 C-3; checked whenever present) ---
  checkLocalBlock(m, issues);

  // --- Evals & versions ---
  m.evalSuites.forEach((s, i) => {
    if (s.score < 0 || s.score > 1) {
      issues.push({ code: "eval_score_out_of_range", path: `evalSuites.${i}.score`, message: "Eval scores are between 0 and 1." });
    }
  });
  const currents = m.versions.filter((v) => v.current);
  if (
    m.versions.length === 0 ||
    currents.length !== 1 ||
    currents[0]?.version !== m.version ||
    m.versions.some((v) => !SEMVER_RE.test(v.version))
  ) {
    issues.push({
      code: "versions_inconsistent",
      path: "versions",
      message: "Exactly one current version is required and it must match the manifest version.",
    });
  }

  if (issues.length > 0) throw new PackageValidationError(issues);
  return m;
}
