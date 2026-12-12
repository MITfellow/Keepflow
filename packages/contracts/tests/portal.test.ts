/**
 * D0 portal-contract tests (canonical vocabularies, ADR-0008/ADR-0009).
 *
 * This package has no test script or vitest dependency today and the repo
 * has no root vitest config, so this file uses the Node built-in test
 * runner (`node --test tests/portal.test.ts`, Node >= 22.18 type
 * stripping) to stay runnable without adding a dependency. It lives in
 * `tests/` (outside the package `src/**` tsconfig include) so the
 * package typecheck stays limited to shipped sources.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ACCOUNT_KEY_BUILDERS,
  AgentDetailSchema,
  AgentSummarySchema,
  ManifestLocalSchema,
  COGS_PASS_THROUGH_ACCOUNT_KEY,
  LEDGER_ACCOUNT_KEYS,
  INTERNAL_ROLES,
  LISTING_KINDS,
  ORG_ROLES,
  ORG_STATUSES,
  OrganizationSchema,
  PLATFORM_FEE_REVENUE_ACCOUNT_KEY,
  ProblemDetailsSchema,
  RELEASE_STATES,
  RELEASE_TERMINAL_STATES,
  RUN_SOURCES,
  TOKEN_EXPIRY_DEFAULT_MS,
  TOKEN_EXPIRY_MAX_MS,
  TOKEN_SCOPES,
  VERIFICATION_STATES,
  consumerFundsKey,
  devTestAllowanceKey,
  manifestRunsLocally,
  publisherPayableKey,
  publisherReserveKey,
  statementPayableKey,
  trialSubsidyKey,
} from "../src/index.ts";

describe("canonical enums (ADR-0008)", () => {
  it("RELEASE_STATES is exactly the 18-state machine in order", () => {
    assert.deepEqual([...RELEASE_STATES], [
      "draft",
      "submitted",
      "validating",
      "scanning",
      "evaluating",
      "in_review",
      "approved",
      "changes_requested",
      "rejected",
      "scheduled",
      "rolling_out",
      "live",
      "withdrawn",
      "superseded",
      "rolled_back",
      "suspended",
      "revoked",
      "removed",
    ]);
    assert.equal(RELEASE_STATES.length, 18);
  });

  it("RELEASE_TERMINAL_STATES is the 05 §3.3 terminal subset", () => {
    assert.deepEqual([...RELEASE_TERMINAL_STATES], [
      "removed",
      "revoked",
      "rejected",
      "rolled_back",
    ]);
    for (const state of RELEASE_TERMINAL_STATES) {
      assert.ok(
        (RELEASE_STATES as readonly string[]).includes(state),
        `${state} must be a release state`,
      );
    }
  });

  it("RUN_SOURCES is exactly the closed 5-value set", () => {
    assert.deepEqual([...RUN_SOURCES], [
      "production",
      "developer_test",
      "preview",
      "eval",
      "reviewer",
    ]);
  });

  it("TOKEN_SCOPES is exactly the closed 9-value set", () => {
    assert.deepEqual([...TOKEN_SCOPES], [
      "agents:read",
      "agents:write",
      "releases:submit",
      "analytics:read",
      "finance:read",
      "support:write",
      "webhooks:manage",
      "audit:read",
      "runs:execute",
    ]);
  });

  it("token expiry defaults are 90d / 365d in milliseconds", () => {
    assert.equal(TOKEN_EXPIRY_DEFAULT_MS, 90 * 24 * 60 * 60 * 1000);
    assert.equal(TOKEN_EXPIRY_MAX_MS, 365 * 24 * 60 * 60 * 1000);
  });

  it("ORG_ROLES / INTERNAL_ROLES match ADR-0008 §5", () => {
    assert.deepEqual([...ORG_ROLES], [
      "owner",
      "admin",
      "developer",
      "analyst",
      "support",
      "billing",
      "readonly",
    ]);
    assert.deepEqual([...INTERNAL_ROLES], [
      "reviewer",
      "senior_reviewer",
      "trust_safety_admin",
      "editor",
    ]);
  });

  it("VERIFICATION_STATES / ORG_STATUSES / LISTING_KINDS are exact", () => {
    assert.deepEqual([...VERIFICATION_STATES], [
      "unverified",
      "pending",
      "verified",
      "rejected",
      "revoked",
      "suspended",
    ]);
    assert.deepEqual([...ORG_STATUSES], ["active", "closed"]);
    assert.deepEqual([...LISTING_KINDS], ["agent", "tool", "team"]);
  });
});

describe("ledger account-key registry (ADR-0009)", () => {
  it("static keys are deployed unchanged", () => {
    assert.equal(PLATFORM_FEE_REVENUE_ACCOUNT_KEY, "platform_fee_revenue");
    assert.equal(COGS_PASS_THROUGH_ACCOUNT_KEY, "cogs_pass_through");
    assert.deepEqual([...LEDGER_ACCOUNT_KEYS], [
      "platform_fee_revenue",
      "cogs_pass_through",
    ]);
  });

  it("templated builders produce the canonical strings", () => {
    assert.equal(publisherPayableKey("org-1"), "publisher_payable:org-1");
    assert.equal(publisherReserveKey("org-1"), "publisher_reserve:org-1");
    assert.equal(trialSubsidyKey("org-1"), "trial_subsidy:org-1");
    assert.equal(devTestAllowanceKey("org-1"), "devtest_allowance:org-1");
    assert.equal(
      statementPayableKey("org-1", "2026-12"),
      "statement_payable:org-1:2026-12",
    );
    assert.equal(consumerFundsKey("ws-1"), "consumer_funds:ws-1");
  });

  it("ACCOUNT_KEY_BUILDERS agrees with the standalone builders", () => {
    assert.equal(ACCOUNT_KEY_BUILDERS.platformFeeRevenue(), "platform_fee_revenue");
    assert.equal(ACCOUNT_KEY_BUILDERS.cogsPassThrough(), "cogs_pass_through");
    assert.equal(
      ACCOUNT_KEY_BUILDERS.publisherPayable("org-1"),
      publisherPayableKey("org-1"),
    );
    assert.equal(
      ACCOUNT_KEY_BUILDERS.statementPayable("org-1", "2026-12"),
      "statement_payable:org-1:2026-12",
    );
  });
});

describe("ProblemDetails (RFC 9457 subset)", () => {
  it("parses a minimal problem", () => {
    const parsed = ProblemDetailsSchema.parse({
      title: "Request validation failed",
      status: 422,
      detail: "Manifest version is required.",
      code: "validation_failed",
    });
    assert.equal(parsed.code, "validation_failed");
    assert.equal(parsed.status, 422);
  });

  it("parses a full problem with fields", () => {
    const parsed = ProblemDetailsSchema.parse({
      type: "https://docs.agentstore.dev/problems/validation_failed",
      title: "Request validation failed",
      status: 422,
      detail: "Fix the fields below.",
      code: "validation_failed",
      docsUrl: "https://docs.agentstore.dev/errors/validation_failed",
      fields: [{ path: "manifest.version", message: "semver is required" }],
    });
    assert.equal(parsed.fields?.[0]?.path, "manifest.version");
  });

  it("rejects problems missing required members or with bad status", () => {
    assert.equal(
      ProblemDetailsSchema.safeParse({
        status: 422,
        detail: "no title",
        code: "validation_failed",
      }).success,
      false,
    );
    assert.equal(
      ProblemDetailsSchema.safeParse({
        title: "x",
        status: 99,
        detail: "bad status",
        code: "validation_failed",
      }).success,
      false,
    );
    assert.equal(
      ProblemDetailsSchema.safeParse({
        title: "x",
        status: 422,
        detail: "field missing message",
        code: "validation_failed",
        fields: [{ path: "manifest.version" }],
      }).success,
      false,
    );
  });
});

describe("OrganizationSchema (minimal, 03-data-model §2)", () => {
  it("parses a valid organization", () => {
    const parsed = OrganizationSchema.parse({
      id: "org-1",
      slug: "acme-dev",
      name: "Acme",
      country: "US",
      type: "publisher",
      status: "active",
      verificationState: "unverified",
    });
    assert.equal(parsed.slug, "acme-dev");
  });

  it("rejects invalid slug, status, and verificationState", () => {
    const base = {
      id: "org-1",
      slug: "acme-dev",
      name: "Acme",
      country: "US",
      type: "publisher",
      status: "active",
      verificationState: "unverified",
    };
    assert.equal(
      OrganizationSchema.safeParse({ ...base, slug: "Bad Slug!" }).success,
      false,
    );
    assert.equal(
      OrganizationSchema.safeParse({ ...base, status: "suspended" }).success,
      false,
    );
    assert.equal(
      OrganizationSchema.safeParse({
        ...base,
        verificationState: "approved",
      }).success,
      false,
    );
  });
});

/* ------------------------------------------------------------------ */
/* Manifest runtime locations + local block (P2 C-3, ADR-0021)         */
/* ------------------------------------------------------------------ */

function baseManifest(): Record<string, unknown> {
  return {
    id: "agent-1",
    slug: "harbor-calendar",
    name: "Harbor Calendar",
    tagline: "Plan weeks calmly",
    avatarSeed: "harbor-calendar",
    publisher: { id: "pub-1", slug: "acme", name: "Acme", verified: false },
    categories: ["productivity"],
    pricing: { model: "free", displayText: "Free" },
    rating: null,
    ratingCount: 0,
    successRate: null,
    successSample: 0,
    capabilityTier: "balanced",
    autonomyLevel: 2,
    avgTaskSeconds: null,
    costPerTaskMinor: null,
    languages: ["en"],
    contentRating: "everyone",
    regions: ["US"],
    updatedAt: "2026-01-01T00:00:00.000Z",
    version: "1.0.0",
    description: "Plans calendars from sample data.",
    canDo: ["Plan a week"],
    limitations: ["Sample data only."],
    toolsUsed: [],
    permissions: [],
    dataHandling: { retention: "30d", thirdPartySharing: false, usedForTraining: false },
    defaultApprovalMode: "ask_risky",
    runsCompleted: 0,
    chartPosition: null,
    versions: [
      { version: "1.0.0", publishedAt: "2026-01-01T00:00:00.000Z", changelog: "Initial.", current: true },
    ],
    evalSuites: [],
    runtimeKind: "declarative",
    supportUrl: "https://example.com/support",
    privacyUrl: "https://example.com/privacy",
    termsUrl: "https://example.com/terms",
    statusUrl: "https://example.com/status",
    sourceUrl: null,
    trialRunsLeft: null,
  };
}

const FULL_LOCAL = {
  operatingSystems: ["darwin", "linux", "win32"],
  architectures: ["arm64", "x64"],
  projectAccess: { reads: ["src/**", "README.md"], writes: ["src/generated/**"] },
  commands: ["git status", "npm test"],
  networkDestinations: ["api.example.com:443", "localhost:8080"],
  localTools: ["ripgrep"],
  installers: ["homebrew"],
};

describe("manifest runtime locations + local block (C-3)", () => {
  it("absent fields mean cloud-only and parse unchanged (backward compat)", () => {
    const parsed = AgentDetailSchema.parse(baseManifest());
    assert.equal(parsed.runtimeLocations, undefined);
    assert.equal(parsed.local, undefined);
    assert.equal(manifestRunsLocally(parsed), false);
  });

  it("accepts a valid full local block and retains it verbatim", () => {
    const parsed = AgentDetailSchema.parse({
      ...baseManifest(),
      runtimeLocations: ["cloud", "local"],
      local: FULL_LOCAL,
    });
    assert.deepEqual(parsed.runtimeLocations, ["cloud", "local"]);
    assert.deepEqual(parsed.local, FULL_LOCAL);
    assert.equal(manifestRunsLocally(parsed), true);
  });

  it("summary schema carries the same optional fields (detail inherits)", () => {
    const parsed = AgentSummarySchema.parse({
      ...baseManifest(),
      runtimeLocations: ["local"],
      local: FULL_LOCAL,
    });
    assert.deepEqual(parsed.local, FULL_LOCAL);
    assert.equal(manifestRunsLocally(parsed), true);
    assert.equal(manifestRunsLocally({ runtimeLocations: ["cloud"] }), false);
    assert.equal(manifestRunsLocally({}), false);
    assert.equal(manifestRunsLocally(null), false);
    assert.equal(manifestRunsLocally(undefined), false);
  });

  it("rejects invalid enum values", () => {
    assert.equal(
      AgentDetailSchema.safeParse({ ...baseManifest(), runtimeLocations: ["moon"] }).success,
      false,
    );
    assert.equal(
      ManifestLocalSchema.safeParse({ operatingSystems: ["plan9"] }).success,
      false,
    );
    assert.equal(
      ManifestLocalSchema.safeParse({ architectures: ["x86"] }).success,
      false,
    );
  });

  it("rejects duplicate locations and duplicate OS/arch entries; rejects empty locations", () => {
    assert.equal(
      AgentDetailSchema.safeParse({ ...baseManifest(), runtimeLocations: ["local", "local"] }).success,
      false,
    );
    assert.equal(
      AgentDetailSchema.safeParse({ ...baseManifest(), runtimeLocations: [] }).success,
      false,
    );
    assert.equal(
      ManifestLocalSchema.safeParse({ operatingSystems: ["linux", "linux"] }).success,
      false,
    );
    assert.equal(
      ManifestLocalSchema.safeParse({ architectures: ["arm64", "arm64"] }).success,
      false,
    );
  });

  it("rejects oversized arrays and oversized strings", () => {
    assert.equal(
      ManifestLocalSchema.safeParse({ commands: Array.from({ length: 51 }, () => "git status") }).success,
      false,
    );
    assert.equal(
      ManifestLocalSchema.safeParse({ projectAccess: { reads: ["x".repeat(301)] } }).success,
      false,
    );
    assert.equal(
      ManifestLocalSchema.safeParse({ projectAccess: { writes: Array.from({ length: 21 }, () => "a") } }).success,
      false,
    );
    assert.equal(
      ManifestLocalSchema.safeParse({ networkDestinations: ["a".repeat(254)] }).success,
      false,
    );
    assert.equal(
      ManifestLocalSchema.safeParse({ localTools: Array.from({ length: 21 }, () => "tool") }).success,
      false,
    );
    assert.equal(
      ManifestLocalSchema.safeParse({ installers: Array.from({ length: 11 }, () => "brew") }).success,
      false,
    );
    assert.equal(
      ManifestLocalSchema.safeParse({ commands: ["x".repeat(121)] }).success,
      false,
    );
  });

  it("rejects unknown keys inside local and projectAccess (strict)", () => {
    assert.equal(
      ManifestLocalSchema.safeParse({ commands: ["git status"], bogus: true }).success,
      false,
    );
    assert.equal(
      ManifestLocalSchema.safeParse({ projectAccess: { reads: ["src/**"], bogus: [] } }).success,
      false,
    );
  });

  it("rejects control characters in local strings", () => {
    assert.equal(
      ManifestLocalSchema.safeParse({ commands: ["git\u0007status"] }).success,
      false,
    );
    assert.equal(
      ManifestLocalSchema.safeParse({ projectAccess: { reads: ["src/\nsecrets"] } }).success,
      false,
    );
    assert.equal(
      ManifestLocalSchema.safeParse({ networkDestinations: ["exa\tmple.com"] }).success,
      false,
    );
    assert.equal(
      ManifestLocalSchema.safeParse({ localTools: ["tool\u0000name"] }).success,
      false,
    );
  });

  it("rejects malformed network destinations (scheme, bad port, bad labels)", () => {
    for (const bad of ["https://example.com", "example.com:99999", "example.com:0", "-bad.com", "exa mple.com", "*.example.com"]) {
      assert.equal(
        ManifestLocalSchema.safeParse({ networkDestinations: [bad] }).success,
        false,
        bad,
      );
    }
    assert.equal(
      ManifestLocalSchema.safeParse({ networkDestinations: ["api.example.com", "127.0.0.1:8080"] }).success,
      true,
    );
  });
});
