import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decryptSecret,
  encryptSecret,
  rotateEnvelope,
} from "./vault.js";
import {
  SsrfError,
  assertPublicHttpsUrl,
  fetchPinned,
  isPrivateIP,
  pinnedLookup,
} from "./egress.js";
import { redactSecrets, redactValues } from "./redact.js";

/** Pure M6 suites: vault, SSRF egress guard, redaction. */

describe("vault envelope encryption", () => {
  it("roundtrips and never contains the plaintext", () => {
    const secret = "standin_calendar_0123456789abcdef";
    const stored = encryptSecret(secret);
    expect(stored).not.toContain(secret);
    expect(decryptSecret(stored)).toBe(secret);
  });

  it("each encryption differs (fresh DEK + IV)", () => {
    const a = encryptSecret("same-secret-value");
    const b = encryptSecret("same-secret-value");
    expect(a).not.toBe(b);
    expect(decryptSecret(a)).toBe("same-secret-value");
    expect(decryptSecret(b)).toBe("same-secret-value");
  });

  it("tampering is detected (GCM auth)", () => {
    const stored = encryptSecret("tamper-target-secret");
    const envelope = JSON.parse(Buffer.from(stored, "base64").toString("utf8")) as {
      data: { ct: string };
    };
    const ct = envelope.data.ct;
    envelope.data.ct = (ct[0] === "A" ? "B" : "A") + ct.slice(1);
    const tampered = Buffer.from(JSON.stringify(envelope), "utf8").toString("base64");
    expect(() => decryptSecret(tampered)).toThrow();
  });

  it("wrong KEK cannot decrypt; rotation re-wraps and preserves data", () => {
    const kekA = randomBytes(32);
    const kekB = randomBytes(32);
    const stored = encryptSecret("rotatable-secret", kekA);
    expect(() => decryptSecret(stored, kekB)).toThrow();
    const rotated = rotateEnvelope(stored, kekA, kekB);
    expect(decryptSecret(rotated, kekB)).toBe("rotatable-secret");
    expect(() => decryptSecret(rotated, kekA)).toThrow();
  });
});

describe("SSRF egress guard", () => {
  const noDns = async (): Promise<string[]> => [];
  const publicDns = async () => ["93.184.216.34"];
  const privateDns = async () => ["10.0.0.5"];
  const mixedDns = async () => ["93.184.216.34", "192.168.1.1"];

  const blocked: Array<[string, string, (h: string) => Promise<string[]>]> = [
    ["http scheme", "http://example.com/x", publicDns],
    ["javascript scheme", "javascript:alert(1)", publicDns],
    ["embedded credentials", "https://user:pass@example.com/x", publicDns],
    ["localhost", "https://localhost/admin", publicDns],
    ["sub-localhost", "https://api.localhost/x", publicDns],
    ["dot-local", "https://printer.local/x", publicDns],
    ["loopback IP", "https://127.0.0.1/x", noDns],
    ["private 10/8", "https://10.1.2.3/x", noDns],
    ["private 172.16/12", "https://172.20.0.9/x", noDns],
    ["private 192.168", "https://192.168.1.50/x", noDns],
    ["cloud metadata", "https://169.254.169.254/latest/meta-data/", noDns],
    ["dns-to-private", "https://rebind.example.com/x", privateDns],
    ["dns mixed public+private", "https://mixed.example.com/x", mixedDns],
    ["ipv6 loopback", "https://[::1]/x", noDns],
    ["unresolvable", "https://nope.example.com/x", noDns],
  ];

  for (const [name, url, resolver] of blocked) {
    it(`blocks: ${name}`, async () => {
      await expect(assertPublicHttpsUrl(url, resolver)).rejects.toBeInstanceOf(SsrfError);
    });
  }

  it("allows public https with public DNS", async () => {
    const url = await assertPublicHttpsUrl("https://example.com/path?q=1", publicDns);
    expect(url.hostname).toBe("example.com");
  });

  it("allows public literal IPs without DNS", async () => {
    await expect(assertPublicHttpsUrl("https://93.184.216.34/x", noDns)).resolves.toBeInstanceOf(URL);
  });

  it("isPrivateIP classification", () => {
    for (const ip of ["127.0.0.1", "10.0.0.1", "192.168.0.1", "172.31.255.1", "169.254.169.254", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) {
      expect(isPrivateIP(ip), ip).toBe(true);
    }
    for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111"]) {
      expect(isPrivateIP(ip), ip).toBe(false);
    }
    expect(isPrivateIP("not-an-ip")).toBe(false);
  });
});

describe("secret redaction", () => {
  it("masks bearer tokens, api keys, passwords, JWTs, cloud keys", () => {
    const text = [
      "Authorization: Bearer abcdef0123456789",
      "api_key=supersecretvalue123",
      "password: hunter22hunter",
      "sk-proj-abcdefghijklmnopqrst",
      "AKIAIOSFODNN7EXAMPLE",
      "ghp_abcdefghij0123456789",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart",
    ].join(" ");
    const out = redactSecrets(text);
    expect(out).not.toContain("abcdef0123456789");
    expect(out).not.toContain("supersecretvalue123");
    expect(out).not.toContain("hunter22hunter");
    expect(out).not.toContain("sk-proj-");
    expect(out).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(out).not.toContain("eyJhbGci");
    expect(out).toContain("[REDACTED]");
  });

  it("redacts exact secret values anywhere they appear", () => {
    const out = redactValues("token is standin_mail_deadbeefcafe and standin_mail_deadbeefcafe again", [
      "standin_mail_deadbeefcafe",
    ]);
    expect(out).not.toContain("standin_mail_deadbeefcafe");
    expect(out.match(/\[REDACTED\]/g)?.length).toBe(2);
  });

  it("leaves ordinary text untouched", () => {
    expect(redactSecrets("Draft the reply, then summarize the thread for Tuesday.")).toBe(
      "Draft the reply, then summarize the thread for Tuesday.",
    );
  });
});

describe("pinned egress (M13)", () => {
  it("pinnedLookup always answers with the pre-validated IP", async () => {
    const lookup = pinnedLookup(["93.184.216.34", "8.8.8.8"]);
    const result = await new Promise<{ address: string; family: number }>((resolvePromise, reject) => {
      lookup("example.com", {}, (err, address, family) => {
        if (err) reject(err);
        else resolvePromise({ address, family });
      });
    });
    expect(result.address).toBe("93.184.216.34");
    expect(result.family).toBe(4);
  });

  it("fetchPinned refuses private resolutions before any request", async () => {
    await expect(
      fetchPinned("https://rebind.example.com/", {}, async () => ["10.0.0.9"]),
    ).rejects.toBeInstanceOf(SsrfError);
  });

  it("fetchPinned uses the validated IP (injected requester)", async () => {
    let seenIp = "";
    const res = await fetchPinned(
      "https://example.com/data",
      { method: "GET" },
      async () => ["93.184.216.34"],
      async (_url, pinnedIp) => {
        seenIp = pinnedIp;
        return { status: 200, body: "ok" };
      },
    );
    expect(seenIp).toBe("93.184.216.34");
    expect(res.pinnedIp).toBe("93.184.216.34");
    expect(res.body).toBe("ok");
  });
});
