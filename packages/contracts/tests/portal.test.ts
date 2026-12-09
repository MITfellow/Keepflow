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
