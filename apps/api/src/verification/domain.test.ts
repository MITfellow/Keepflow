import { describe, expect, it, vi } from "vitest";
import { SsrfError, assertPublicHttpsUrl } from "../gateway/egress.js";
import {
  DomainValidationError,
  TOKEN_ROTATION_AFTER_MS,
  VERIFICATION_FETCH_MAX_BYTES,
  VERIFICATION_FETCH_TIMEOUT_MS,
  applyCheckResult,
  checkDomain,
  createChallenge,
  createDomainVerificationRecord,
  dnsTxtExpectedValue,
  dnsTxtRecordName,
  httpsFileExpectedBody,
  httpsFileUrl,
  isCoveredByVerifiedDomain,
  isSubdomainOf,
  isValidDomain,
  needsRotation,
  normalizeDomain,
  type DomainVerificationRecord,
} from "./domain.js";

/** Pure D1 suites: domain verification challenges with injected fakes only. */

const TOKEN = "tok_abc123XYZ-_";
const NOW = new Date("2026-01-01T00:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function makeRecord(
  overrides: Partial<DomainVerificationRecord> = {},
): DomainVerificationRecord {
  return {
    id: "dv_1",
    organizationId: "org_1",
    domain: "example.com",
    method: "dns_txt",
    token: TOKEN,
    status: "pending",
    createdAt: NOW,
    lastCheckedAt: null,
    verifiedAt: null,
    failureReason: null,
    ...overrides,
  };
}

describe("normalizeDomain", () => {
  it("lowercases, trims and strips trailing dots", () => {
    expect(normalizeDomain("EXAMPLE.COM.")).toBe("example.com");
    expect(normalizeDomain("  Example.Com  ")).toBe("example.com");
    expect(normalizeDomain("Sub.Example.CO.UK")).toBe("sub.example.co.uk");
  });

  it("punycodes international names via URL parsing", () => {
    expect(normalizeDomain("münchen.de")).toBe("xn--mnchen-3ya.de");
    expect(normalizeDomain("xn--mnchen-3ya.de")).toBe("xn--mnchen-3ya.de");
  });

  it("allows subdomains (each domain verifies itself)", () => {
    expect(normalizeDomain("app.api.example.com")).toBe("app.api.example.com");
  });

  const invalid: Array<[string, string]> = [
    ["empty", ""],
    ["whitespace only", "   "],
    ["single label", "example"],
    ["localhost", "localhost"],
    ["sub-localhost", "api.localhost"],
    ["dot-local", "printer.local"],
    ["ipv4 loopback", "127.0.0.1"],
    ["ipv4 private", "10.0.0.1"],
    ["ipv6 loopback", "[::1]"],
    ["all-numeric labels", "999.999.999.999"],
    ["with port", "example.com:443"],
    ["with scheme", "https://example.com"],
    ["with path", "example.com/verify"],
    ["with userinfo", "user@example.com"],
    ["underscore label", "exa_mple.com"],
    ["wildcard", "*.example.com"],
    ["leading hyphen label", "-bad.com"],
    ["trailing hyphen label", "bad-.com"],
    ["empty label", "example..com"],
    ["leading dot", ".example.com"],
    ["space inside", "exam ple.com"],
    ["one-letter tld", "example.c"],
    ["numeric tld", "example.123"],
    ["digit-start tld", "example.1a"],
    ["label too long", `${"a".repeat(64)}.com`],
    [
      "domain too long",
      `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.com`,
    ],
  ];

  for (const [name, value] of invalid) {
    it(`rejects: ${name}`, () => {
      expect(() => normalizeDomain(value)).toThrow(DomainValidationError);
      expect(isValidDomain(value)).toBe(false);
    });
  }

  it("isValidDomain agrees on valid input", () => {
    expect(isValidDomain("example.com")).toBe(true);
    expect(isValidDomain("EXAMPLE.COM.")).toBe(true);
  });
});

describe("challenge helpers", () => {
  it("builds the exact DNS TXT name, value and HTTPS file location", () => {
    expect(dnsTxtRecordName("Example.COM.")).toBe("_agentstore-verify.example.com");
    expect(dnsTxtExpectedValue(TOKEN)).toBe(`agentstore-verify=${TOKEN}`);
    expect(httpsFileUrl("example.com")).toBe(
      "https://example.com/.well-known/agentstore-verify.txt",
    );
    expect(httpsFileExpectedBody(TOKEN)).toBe(`${TOKEN}\n`);
  });

  it("createChallenge returns 43-char base64url from 32 bytes and varies", () => {
    const a = createChallenge("example.com");
    const b = createChallenge("example.com");
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });

  it("createChallenge uses the injected byte source", () => {
    expect(createChallenge("example.com", { randomBytes: () => new Uint8Array(32) })).toBe(
      "A".repeat(43),
    );
  });

  it("createChallenge rejects invalid domains", () => {
    expect(() => createChallenge("localhost")).toThrow(DomainValidationError);
  });

  it("createDomainVerificationRecord starts pending with a fresh token", () => {
    const record = createDomainVerificationRecord(
      { id: "dv_9", organizationId: "org_9", domain: "EXAMPLE.com.", method: "https_file" },
      { now: NOW, randomBytes: () => new Uint8Array(32) },
    );
    expect(record).toEqual({
      id: "dv_9",
      organizationId: "org_9",
      domain: "example.com",
      method: "https_file",
      token: "A".repeat(43),
      status: "pending",
      createdAt: NOW,
      lastCheckedAt: null,
      verifiedAt: null,
      failureReason: null,
    });
  });
});

describe("checkDomain via DNS TXT", () => {
  it("verifies when any TXT value matches exactly", async () => {
    const resolveTxt = vi.fn(async () => ["unrelated=1", `agentstore-verify=${TOKEN}`]);
    const result = await checkDomain(makeRecord(), { resolveTxt, now: NOW });
    expect(result).toEqual({ status: "verified", checkedAt: NOW });
    expect(resolveTxt).toHaveBeenCalledWith("example.com", "_agentstore-verify.example.com");
  });

  it("verifies a quoted TXT value", async () => {
    const resolveTxt = vi.fn(async () => [`"agentstore-verify=${TOKEN}"`]);
    const result = await checkDomain(makeRecord(), { resolveTxt, now: NOW });
    expect(result.status).toBe("verified");
  });

  it("explains a missing TXT record verbatim", async () => {
    const result = await checkDomain(makeRecord(), {
      resolveTxt: async () => [],
      now: NOW,
    });
    expect(result).toEqual({
      status: "pending",
      failureReason:
        "No verification record found at _agentstore-verify.example.com. Add the TXT record shown, then check again.",
      checkedAt: NOW,
    });
  });

  it("treats ENOTFOUND from the resolver as a missing record", async () => {
    const err = Object.assign(new Error("getaddrinfo ENOTFOUND _agentstore-verify.example.com"), {
      code: "ENOTFOUND",
    });
    const result = await checkDomain(makeRecord(), {
      resolveTxt: async () => {
        throw err;
      },
      now: NOW,
    });
    expect(result.status).toBe("pending");
    expect(result.failureReason).toBe(
      "No verification record found at _agentstore-verify.example.com. Add the TXT record shown, then check again.",
    );
  });

  it("explains a wrong TXT value without echoing the found value", async () => {
    const result = await checkDomain(makeRecord(), {
      resolveTxt: async () => ["agentstore-verify=someone-elses-token"],
      now: NOW,
    });
    expect(result.status).toBe("pending");
    expect(result.failureReason).toBe(
      "A verification record was found at _agentstore-verify.example.com, but it does not match this challenge. Replace its value with the TXT record shown, then check again.",
    );
    expect(result.failureReason).not.toContain("someone-elses-token");
  });

  it("explains TXT records that contain no verification value", async () => {
    const result = await checkDomain(makeRecord(), {
      resolveTxt: async () => ["google-site-verification=abc"],
      now: NOW,
    });
    expect(result.failureReason).toBe(
      "TXT records were found at _agentstore-verify.example.com, but none contains the verification value shown. Add the TXT record shown, then check again.",
    );
  });

  it("explains a DNS timeout by category only", async () => {
    const err = Object.assign(new Error("query timed out internal detail"), { code: "ETIMEDOUT" });
    const result = await checkDomain(makeRecord(), {
      resolveTxt: async () => {
        throw err;
      },
      now: NOW,
    });
    expect(result.failureReason).toBe(
      "Looking up the DNS TXT record at _agentstore-verify.example.com timed out. Check again in a moment.",
    );
    expect(result.failureReason).not.toContain("internal detail");
  });

  it("requires the resolveTxt dependency", async () => {
    await expect(checkDomain(makeRecord(), { now: NOW })).rejects.toThrow(TypeError);
  });
});

describe("checkDomain via HTTPS file", () => {
  it("verifies when the file body is the token plus newline", async () => {
    const fetchText = vi.fn(async () => `${TOKEN}\n`);
    const guard = vi.fn(async (url: string) => new URL(url));
    const result = await checkDomain(makeRecord({ method: "https_file" }), {
      fetchText,
      assertPublicHttpsUrl: guard,
      now: NOW,
    });
    expect(result).toEqual({ status: "verified", checkedAt: NOW });
    expect(guard).toHaveBeenCalledWith(
      "https://example.com/.well-known/agentstore-verify.txt",
    );
    expect(fetchText).toHaveBeenCalledWith(
      "https://example.com/.well-known/agentstore-verify.txt",
      { timeoutMs: VERIFICATION_FETCH_TIMEOUT_MS, maxBytes: VERIFICATION_FETCH_MAX_BYTES },
    );
    expect(VERIFICATION_FETCH_TIMEOUT_MS).toBe(5_000);
    expect(VERIFICATION_FETCH_MAX_BYTES).toBe(4_096);
  });

  it("passes caller timeout/size overrides through to fetchText", async () => {
    const fetchText = vi.fn(async () => `${TOKEN}\n`);
    await checkDomain(makeRecord({ method: "https_file" }), {
      fetchText,
      assertPublicHttpsUrl: async (url: string) => new URL(url),
      timeoutMs: 1_234,
      maxBytes: 99,
      now: NOW,
    });
    expect(fetchText).toHaveBeenCalledWith(expect.any(String), { timeoutMs: 1_234, maxBytes: 99 });
  });

  it("explains wrong file contents without echoing the body", async () => {
    const result = await checkDomain(makeRecord({ method: "https_file" }), {
      fetchText: async () => "attacker-controlled-body\n",
      assertPublicHttpsUrl: async (url: string) => new URL(url),
      now: NOW,
    });
    expect(result.status).toBe("pending");
    expect(result.failureReason).toBe(
      "The verification file at https://example.com/.well-known/agentstore-verify.txt was found, but its contents do not match this challenge. Replace the file contents with the token shown, then check again.",
    );
    expect(result.failureReason).not.toContain("attacker-controlled-body");
  });

  it("explains an empty verification file", async () => {
    const result = await checkDomain(makeRecord({ method: "https_file" }), {
      fetchText: async () => "",
      assertPublicHttpsUrl: async (url: string) => new URL(url),
      now: NOW,
    });
    expect(result.failureReason).toBe(
      "The verification file at https://example.com/.well-known/agentstore-verify.txt is empty. Put the token shown in the file, then check again.",
    );
  });

  it("explains an unreachable HTTPS endpoint without leaking the fetch error", async () => {
    const result = await checkDomain(makeRecord({ method: "https_file" }), {
      fetchText: async () => {
        throw new Error("ECONNREFUSED connect 93.184.216.34:443 internal detail");
      },
      assertPublicHttpsUrl: async (url: string) => new URL(url),
      now: NOW,
    });
    expect(result.failureReason).toBe(
      "Could not load https://example.com/.well-known/agentstore-verify.txt from the public internet. Check that the file is published there over HTTPS, then check again.",
    );
    expect(result.failureReason).not.toContain("ECONNREFUSED");
    expect(result.failureReason).not.toContain("internal detail");
  });

  it("explains an HTTPS timeout by category only", async () => {
    const err = new Error("The operation timed out after internal deadline detail");
    err.name = "TimeoutError";
    const result = await checkDomain(makeRecord({ method: "https_file" }), {
      fetchText: async () => {
        throw err;
      },
      assertPublicHttpsUrl: async (url: string) => new URL(url),
      now: NOW,
    });
    expect(result.failureReason).toBe(
      "Timed out waiting for https://example.com/.well-known/agentstore-verify.txt. Check that the file is served over HTTPS, then check again.",
    );
    expect(result.failureReason).not.toContain("internal deadline");
  });

  it("never calls fetchText when the fake SSRF guard blocks the host", async () => {
    const fetchText = vi.fn(async () => `${TOKEN}\n`);
    const guard = vi.fn(async (): Promise<URL> => {
      throw new SsrfError("Host resolves to a non-public address.");
    });
    const result = await checkDomain(makeRecord({ method: "https_file", domain: "rebind.example.com" }), {
      fetchText,
      assertPublicHttpsUrl: guard,
      now: NOW,
    });
    expect(result.status).toBe("pending");
    expect(result.failureReason).toBe(
      "The verification file address for rebind.example.com was blocked because it does not resolve to a public address. Check that rebind.example.com points to a public server, or use the DNS TXT method instead.",
    );
    expect(fetchText).not.toHaveBeenCalled();
  });

  it("blocks a private-resolving host through the real gateway guard with a fake resolver", async () => {
    const fetchText = vi.fn(async () => `${TOKEN}\n`);
    const result = await checkDomain(makeRecord({ method: "https_file", domain: "rebind.example.com" }), {
      fetchText,
      assertPublicHttpsUrl: (url) => assertPublicHttpsUrl(url, async () => ["10.0.0.5"]),
      now: NOW,
    });
    expect(result.status).toBe("pending");
    expect(result.failureReason).toContain("does not resolve to a public address");
    expect(fetchText).not.toHaveBeenCalled();
  });

  it("requires the fetchText dependency", async () => {
    await expect(
      checkDomain(makeRecord({ method: "https_file" }), {
        assertPublicHttpsUrl: async (url: string) => new URL(url),
        now: NOW,
      }),
    ).rejects.toThrow(TypeError);
  });
});

describe("checkDomain record validation", () => {
  it("returns pending without network calls for an invalid stored domain", async () => {
    const resolveTxt = vi.fn(async () => [`agentstore-verify=${TOKEN}`]);
    const result = await checkDomain(makeRecord({ domain: "not a domain" }), {
      resolveTxt,
      now: NOW,
    });
    expect(result.status).toBe("pending");
    expect(result.failureReason).toBe(
      "The domain on this verification record is not valid. Create a new verification challenge, then check again.",
    );
    expect(resolveTxt).not.toHaveBeenCalled();
  });

  it("returns pending without network calls for an empty token", async () => {
    const resolveTxt = vi.fn(async () => []);
    const result = await checkDomain(makeRecord({ token: "  " }), { resolveTxt, now: NOW });
    expect(result.failureReason).toBe(
      "This verification challenge has no token. Create a new verification challenge, then check again.",
    );
    expect(resolveTxt).not.toHaveBeenCalled();
  });
});

describe("parent-domain coverage", () => {
  it("covers exact matches and subdomains of a verified parent", () => {
    expect(isCoveredByVerifiedDomain("example.com", ["example.com"])).toBe(true);
    expect(isCoveredByVerifiedDomain("app.example.com", ["example.com"])).toBe(true);
    expect(isCoveredByVerifiedDomain("deep.app.example.com", ["example.com"])).toBe(true);
  });

  it("does not cover parents, lookalikes, or unrelated suffixes", () => {
    expect(isCoveredByVerifiedDomain("example.com", ["app.example.com"])).toBe(false);
    expect(isCoveredByVerifiedDomain("badexample.com", ["example.com"])).toBe(false);
    expect(isCoveredByVerifiedDomain("example.com.evil.com", ["example.com"])).toBe(false);
    expect(isCoveredByVerifiedDomain("example.com", [])).toBe(false);
  });

  it("normalizes both sides and skips invalid verified entries", () => {
    expect(isCoveredByVerifiedDomain("APP.Example.COM.", ["EXAMPLE.com."])).toBe(true);
    expect(isCoveredByVerifiedDomain("app.example.com", ["not a domain", "example.com"])).toBe(true);
    expect(isCoveredByVerifiedDomain("not a domain", ["example.com"])).toBe(false);
  });

  it("isSubdomainOf is strict", () => {
    expect(isSubdomainOf("app.example.com", "example.com")).toBe(true);
    expect(isSubdomainOf("example.com", "example.com")).toBe(false);
    expect(isSubdomainOf("example.com", "app.example.com")).toBe(false);
  });
});

describe("needsRotation", () => {
  const at = (msAfterNow: number) => new Date(NOW.getTime() + msAfterNow);

  it("is false at 29 days and true at exactly 30 days", () => {
    const record = makeRecord();
    expect(needsRotation(record, at(29 * DAY_MS))).toBe(false);
    expect(needsRotation(record, at(30 * DAY_MS - 1))).toBe(false);
    expect(needsRotation(record, at(30 * DAY_MS))).toBe(true);
    expect(TOKEN_ROTATION_AFTER_MS).toBe(30 * DAY_MS);
  });

  it("never rotates verified or failed records", () => {
    expect(needsRotation(makeRecord({ status: "verified" }), at(90 * DAY_MS))).toBe(false);
    expect(needsRotation(makeRecord({ status: "failed" }), at(90 * DAY_MS))).toBe(false);
  });

  it("is false before issue and when no issue time is known", () => {
    expect(needsRotation(makeRecord(), at(-DAY_MS))).toBe(false);
    const record = makeRecord({ createdAt: new Date("not-a-date") });
    expect(needsRotation(record, at(90 * DAY_MS))).toBe(false);
  });
});

describe("applyCheckResult", () => {
  it("marks verified with the check time and clears the failure", () => {
    const next = applyCheckResult(makeRecord({ failureReason: "old reason" }), {
      status: "verified",
      checkedAt: NOW,
    });
    expect(next.status).toBe("verified");
    expect(next.failureReason).toBeNull();
    expect(next.lastCheckedAt).toEqual(NOW);
    expect(next.verifiedAt).toEqual(NOW);
  });

  it("keeps pending, stores the reason and preserves verifiedAt", () => {
    const verifiedAt = new Date("2025-12-01T00:00:00.000Z");
    const next = applyCheckResult(makeRecord({ verifiedAt }), {
      status: "pending",
      failureReason: "No verification record found.",
      checkedAt: NOW,
    });
    expect(next.status).toBe("pending");
    expect(next.failureReason).toBe("No verification record found.");
    expect(next.lastCheckedAt).toEqual(NOW);
    expect(next.verifiedAt).toEqual(verifiedAt);
  });
});
