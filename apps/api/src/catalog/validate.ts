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
