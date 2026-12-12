import { describe, expect, it } from "vitest";
import {
  ALLOWED_TRANSITIONS,
  VERSION_STATES,
  assertEditable,
  assertTransition,
  canTransition,
  type VersionState,
} from "./lifecycle.js";
import {
  generateSigningKeyPair,
  signManifest,
  verifyManifest,
} from "./signing.js";
import { contentHashOf } from "./canonical.js";
import { AGENT_SEEDS, PUBLISHER_SEEDS, buildManifest } from "../db/seed.js";
import { PackageValidationError, validatePackage } from "./validate.js";
import type { AgentDetail } from "@agentstore/contracts";

/** Pure M2 primitives: lifecycle table, signing, validator corpus. */

describe("lifecycle transitions", () => {
  it("canTransition matches ALLOWED_TRANSITIONS exhaustively", () => {
    for (const from of VERSION_STATES) {
      for (const to of VERSION_STATES) {
        expect(canTransition(from, to), `${from}->${to}`).toBe(
          ALLOWED_TRANSITIONS[from].includes(to),
        );
      }
    }
  });

  it("unknown states are rejected; published cannot go back to draft", () => {
    expect(canTransition("bogus", "published")).toBe(false);
    expect(canTransition("published", "draft")).toBe(false);
    expect(() => assertTransition("published", "draft")).toThrow(/Cannot transition/);
    expect(() => assertTransition("draft", "published")).toThrow(/Cannot transition/);
  });

  it("only draft/changes_requested are editable; published is immutable", () => {
    expect(() => assertEditable("draft")).not.toThrow();
    expect(() => assertEditable("changes_requested")).not.toThrow();
    for (const s of ["submitted", "published", "suspended", "archived", "rejected"] as VersionState[]) {
      expect(() => assertEditable(s), s).toThrow(/immutable/);
    }
  });
});

describe("signing + canonical hash", () => {
  const manifest = { b: 2, a: { d: [1, 2], c: "x" } };

  it("sign → verify roundtrip; tampering and wrong key fail", () => {
    const kp = generateSigningKeyPair();
    const other = generateSigningKeyPair();
    const env = signManifest(manifest, kp.privateKeyPem, "dev-1");
    expect(env.alg).toBe("ed25519");
    expect(verifyManifest(manifest, env, kp.publicKeyPem)).toBe(true);
    expect(verifyManifest({ ...manifest, extra: 1 }, env, kp.publicKeyPem)).toBe(false);
    expect(verifyManifest(manifest, env, other.publicKeyPem)).toBe(false);
    expect(verifyManifest(manifest, { ...env, alg: "hmac" as never }, kp.publicKeyPem)).toBe(false);
  });

  it("content hash is key-order independent and change-sensitive", () => {
    expect(contentHashOf({ a: 1, b: 2 })).toBe(contentHashOf({ b: 2, a: 1 }));
    expect(contentHashOf({ a: 1 })).not.toBe(contentHashOf({ a: 2 }));
    expect(contentHashOf(manifest)).toMatch(/^[0-9a-f]{64}$/);
  });
});

/** A known-good base manifest straight from the seed builders. */
function validManifest(): AgentDetail {
  const seed = AGENT_SEEDS[0];
  if (!seed) throw new Error("seed missing");
  const pub = PUBLISHER_SEEDS.find((p) => p.slug === seed.publisherSlug);
  if (!pub) throw new Error("publisher seed missing");
  return buildManifest(seed, "publisher-uuid-1", pub);
}

function issuesOf(mutate: (draft: AgentDetail) => void): string[] {
  const draft = validManifest();
  mutate(draft);
  try {
    validatePackage(draft);
    return [];
  } catch (err) {
    if (err instanceof PackageValidationError) return err.issues.map((i) => i.code);
    throw err;
  }
}

describe("package validator — valid base passes", () => {
  it("accepts every seeded reference manifest", () => {
    for (const seed of AGENT_SEEDS) {
      const pub = PUBLISHER_SEEDS.find((p) => p.slug === seed.publisherSlug);
      if (!pub) throw new Error("publisher seed missing");
      expect(() => validatePackage(buildManifest(seed, "publisher-uuid-1", pub))).not.toThrow();
    }
  });
});

describe("malicious corpus (M2 gate: every fixture rejected)", () => {
  const cases: Array<{ name: string; mutate: (d: AgentDetail) => void; code: string }> = [
    { name: "http support URL", mutate: (d) => { d.supportUrl = "http://example.com/help"; }, code: "url_not_https" },
    { name: "javascript: URL", mutate: (d) => { d.privacyUrl = "javascript:alert(1)"; }, code: "url_not_https" },
    { name: "credential-embedded URL", mutate: (d) => { d.termsUrl = "https://user:pass@example.com/terms"; }, code: "url_with_credentials" },
    { name: "data: URL", mutate: (d) => { d.statusUrl = "data:text/html;base64,PHNjcmlwdD4="; }, code: "url_not_https" },
    { name: "script tag in tagline", mutate: (d) => { d.tagline = "Great <script>alert(1)</script> agent"; }, code: "markup_detected" },
    { name: "img onerror in description", mutate: (d) => { d.description = "Nice <img src=x onerror=alert(1)> agent"; }, code: "markup_detected" },
    { name: "javascript: in canDo", mutate: (d) => { d.canDo = ["Open javascript:alert(1)"]; }, code: "markup_detected" },
    { name: "path traversal slug", mutate: (d) => { d.slug = "../evil"; }, code: "slug_invalid" },
    { name: "uppercase slug", mutate: (d) => { d.slug = "Harbor-Calendar"; }, code: "slug_invalid" },
    { name: "empty slug", mutate: (d) => { d.slug = ""; }, code: "slug_invalid" },
    { name: "non-semver version", mutate: (d) => { d.version = "1.0"; d.versions = [{ version: "1.0", publishedAt: d.versions[0]?.publishedAt ?? "", changelog: "x", current: true }]; }, code: "version_not_semver" },
    { name: "v-prefixed version", mutate: (d) => { d.version = "v1.0.0"; }, code: "version_not_semver" },
    { name: "per_run without amount", mutate: (d) => { d.pricing = { model: "per_run", displayText: "Pay per run" }; }, code: "pricing_amount_required" },
    { name: "usage without currency", mutate: (d) => { d.pricing = { model: "usage", amountMinor: 10, displayText: "Usage" }; }, code: "pricing_currency_required" },
    { name: "free plan with a price", mutate: (d) => { d.pricing = { model: "free", amountMinor: 500, currency: "USD", displayText: "Free-ish" }; }, code: "pricing_free_with_amount" },
    { name: "lowercase currency", mutate: (d) => { d.pricing = { model: "subscription", amountMinor: 900, currency: "usd", displayText: "x" }; }, code: "pricing_currency_invalid" },
    { name: "high risk without approval", mutate: (d) => { d.permissions = [{ scope: "mail.send", resourcePattern: "primary outbox", risk: "high", justification: "Sends mail on your behalf after drafting.", alwaysRequiresApproval: false }]; }, code: "high_risk_without_approval" },
    { name: "thin justification", mutate: (d) => { d.permissions = [{ scope: "mail.read", resourcePattern: "inbox", risk: "low", justification: "ok", alwaysRequiresApproval: false }]; }, code: "permission_justification_short" },
    { name: "bad scope pattern", mutate: (d) => { d.permissions = [{ scope: "Calendar.Read!", resourcePattern: "primary", risk: "low", justification: "Reads the calendar to plan the week.", alwaysRequiresApproval: false }]; }, code: "permission_scope_invalid" },
    { name: "autonomy contradiction", mutate: (d) => { d.autonomyLevel = 5; d.defaultApprovalMode = "autonomous"; }, code: "autonomy_contradiction" },
    { name: "bad category", mutate: (d) => { d.categories = ["Productivity!"]; }, code: "category_invalid" },
    { name: "bad language tag", mutate: (d) => { d.languages = ["english!!"]; }, code: "language_invalid" },
    { name: "bad region code", mutate: (d) => { d.regions = ["USA"]; }, code: "region_invalid" },
    { name: "oversized tagline", mutate: (d) => { d.tagline = "x".repeat(121); }, code: "text_too_long" },
    { name: "eval score out of range", mutate: (d) => { d.evalSuites = [{ name: "core", version: "1.0.0", score: 1.5, date: "2026-01-01T00:00:00.000Z" }]; }, code: "eval_score_out_of_range" },
    { name: "two current versions", mutate: (d) => { d.versions = [...d.versions, { version: "0.9.0", publishedAt: "2026-01-01T00:00:00.000Z", changelog: "old", current: true }]; }, code: "versions_inconsistent" },
    { name: "current version mismatch", mutate: (d) => { d.versions = [{ version: "9.9.9", publishedAt: "2026-01-01T00:00:00.000Z", changelog: "x", current: true }]; }, code: "versions_inconsistent" },
    { name: "empty name", mutate: (d) => { d.name = "   "; }, code: "schema_invalid" },
    { name: "local runtime without local block", mutate: (d) => { d.runtimeLocations = ["local"]; }, code: "manifest_local_block_required" },
    { name: "local runtime with empty local block", mutate: (d) => { d.runtimeLocations = ["local"]; d.local = {}; }, code: "manifest_local_block_required" },
    { name: "projectAccess traversal", mutate: (d) => { d.runtimeLocations = ["local"]; d.local = { projectAccess: { reads: ["../secrets"] } }; }, code: "manifest_local_project_access_invalid" },
    { name: "projectAccess windows drive path", mutate: (d) => { d.local = { projectAccess: { writes: ["C:\\Users\\dev\\secrets"] } }; }, code: "manifest_local_project_access_invalid" },
    { name: "secret-like command in public local block", mutate: (d) => { d.runtimeLocations = ["local"]; d.local = { commands: ["deploy --api_key=supersecretvalue"] }; }, code: "manifest_local_secret_like" },
    { name: "newline in command", mutate: (d) => { d.runtimeLocations = ["local"]; d.local = { commands: ["git status\nrm -rf /"] }; }, code: "schema_invalid" },
    { name: "unknown key inside local block", mutate: (d) => { (d as unknown as Record<string, unknown>).local = { commands: ["git status"], backdoor: true }; d.runtimeLocations = ["local"]; }, code: "schema_invalid" },
  ];

  for (const c of cases) {
    it(`rejects: ${c.name}`, () => {
      const codes = issuesOf(c.mutate);
      expect(codes, c.name).toContain(c.code);
    });
  }

  it("rejects unknown top-level fields", () => {
    const draft = validManifest() as unknown as Record<string, unknown>;
    draft.backdoor = true;
    try {
      validatePackage(draft);
      expect.unreachable("must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(PackageValidationError);
      expect((err as PackageValidationError).issues.map((i) => i.code)).toContain("unknown_field");
    }
  });

  it("rejects non-object manifests", () => {
    for (const bad of [[1, 2], "string", 42, null]) {
      expect(() => validatePackage(bad)).toThrow(PackageValidationError);
    }
  });

  it("rejects oversized manifests", () => {
    const codes = issuesOf((d) => {
      d.description = "x".repeat(300_000);
    });
    expect(codes).toContain("package_too_large");
  });
});

describe("manifest local block (P2 C-3, ADR-0021)", () => {
  const FULL_LOCAL: AgentDetail["local"] = {
    operatingSystems: ["darwin", "linux", "win32"],
    architectures: ["arm64", "x64"],
    projectAccess: { reads: ["src/**", "README.md"], writes: ["src/generated/**"] },
    commands: ["git status", "npm test"],
    networkDestinations: ["api.example.com:443", "localhost:8080"],
    localTools: ["ripgrep"],
    installers: ["homebrew"],
  };

  it("valid local manifest passes and block is preserved verbatim", () => {
    const draft = validManifest();
    draft.runtimeLocations = ["cloud", "local"];
    draft.local = FULL_LOCAL;
    const parsed = validatePackage(draft);
    expect(parsed.runtimeLocations).toEqual(["cloud", "local"]);
    expect(parsed.local).toEqual(FULL_LOCAL);
  });

  it("cloud-only absent fields stay absent (backward compat)", () => {
    const parsed = validatePackage(validManifest());
    expect(parsed.runtimeLocations).toBeUndefined();
    expect(parsed.local).toBeUndefined();
  });

  it("local runtime with missing/empty block → manifest_local_block_required", () => {
    const blocks: Array<AgentDetail["local"] | undefined> = [undefined, {}, { commands: [] }, { projectAccess: { reads: [] } }];
    for (const local of blocks) {
      const codes = issuesOf((d) => {
        d.runtimeLocations = ["local"];
        if (local !== undefined) d.local = local;
      });
      expect(codes, JSON.stringify(local)).toContain("manifest_local_block_required");
    }
  });

  it("local block shapes are validated even when cloud-only", () => {
    const codes = issuesOf((d) => {
      d.runtimeLocations = ["cloud"];
      d.local = { projectAccess: { reads: ["../secrets"] } };
    });
    expect(codes).toContain("manifest_local_project_access_invalid");
  });

  it("valid local block on a cloud-only listing passes", () => {
    const codes = issuesOf((d) => {
      d.runtimeLocations = ["cloud"];
      d.local = FULL_LOCAL;
    });
    expect(codes).toEqual([]);
  });

  it("rejects absolute/drive/home/traversal projectAccess patterns", () => {
    const bad = ["/etc/passwd", "C:\\Users\\dev", "C:/Users/dev", "\\\\server\\share", "~/secrets", "../secrets", "a/../../b", "..\\secrets", "%2e%2e/secrets"];
    for (const pattern of bad) {
      const codes = issuesOf((d) => {
        d.runtimeLocations = ["local"];
        d.local = { projectAccess: { reads: [pattern] } };
      });
      expect(codes, pattern).toContain("manifest_local_project_access_invalid");
    }
  });

  it("accepts project-relative patterns incl. backslash separators", () => {
    const codes = issuesOf((d) => {
      d.runtimeLocations = ["local"];
      d.local = { projectAccess: { reads: ["src/**", "./README.md", "src\\generated\\**"], writes: ["out/**"] } };
    });
    expect(codes).toEqual([]);
  });

  it("rejects malformed network destination port", () => {
    const codes = issuesOf((d) => {
      d.runtimeLocations = ["local"];
      d.local = { networkDestinations: ["api.example.com:99999"] };
    });
    expect(codes.length).toBeGreaterThan(0);
  });

  it("rejects secret-like values in any local string field", () => {
    const codes = issuesOf((d) => {
      d.runtimeLocations = ["local"];
      d.local = { installers: ["password=hunter2value"] };
    });
    expect(codes).toContain("manifest_local_secret_like");
  });
});
