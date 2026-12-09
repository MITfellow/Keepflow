import { describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyRequest } from "fastify";
import {
  base32Decode,
  base32Encode,
  currentTotpStep,
  generateSecret,
  hotp,
  normalizeTotpToken,
  otpauthUrl,
  totpCode,
  verifyTotp,
} from "./totp.js";
import {
  generateRecoveryCodes,
  hashRecoveryCode,
  normalizeRecoveryCode,
  verifyRecoveryCode,
} from "./recovery.js";
import {
  registerTwoFactorRoutes,
  type StoredTwoFactor,
  type TwoFactorStore,
  type TwoFactorStoreWrite,
} from "../routes/twoFactor.js";

/** RFC 6238 SHA1 test secret: ASCII "12345678901234567890", base32. */
const RFC_SECRET_B32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const RFC_SECRET_ASCII = Buffer.from("12345678901234567890", "ascii");

describe("base32 (RFC 4648)", () => {
  it("encodes the RFC 6238 secret bytes and roundtrips", () => {
    expect(base32Encode(RFC_SECRET_ASCII)).toBe(RFC_SECRET_B32);
    expect(base32Decode(RFC_SECRET_B32).toString("ascii")).toBe("12345678901234567890");
  });

  it("roundtrips arbitrary lengths, padded or unpadded", () => {
    for (const s of ["f", "fo", "foo", "foob", "fooba", "foobar", "hello world", ""]) {
      const bytes = Buffer.from(s, "utf8");
      const encoded = base32Encode(bytes);
      expect(base32Decode(encoded)).toEqual(bytes);
      const padded = encoded + "=".repeat((8 - (encoded.length % 8)) % 8);
      expect(base32Decode(padded)).toEqual(bytes);
      expect(base32Decode(encoded.toLowerCase())).toEqual(bytes);
    }
  });

  it("rejects invalid characters and impossible lengths", () => {
    expect(() => base32Decode("GEZD!")).toThrow(/invalid base32/);
    expect(() => base32Decode("A")).toThrow(/invalid base32 length/);
    expect(() => base32Decode("0189")).toThrow(/invalid base32/);
  });
});

describe("HOTP (RFC 4226 test values, 6-digit)", () => {
  const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
  expected.forEach((code, counter) => {
    it(`counter ${counter} -> ${code}`, () => {
      expect(hotp(RFC_SECRET_ASCII, counter)).toBe(code);
      expect(hotp(RFC_SECRET_B32, counter)).toBe(code);
    });
  });
});

describe("TOTP (RFC 6238 SHA1, 8-digit)", () => {
  // RFC 6238 Appendix B, Table 1, SHA1 column (46119246/90693936 are
  // the SHA256/SHA512 values at T=59 — easy columns to mix up).
  const vectors: Array<[number, string]> = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ];
  for (const [seconds, code] of vectors) {
    it(`T=${seconds} -> ${code}`, () => {
      expect(totpCode(RFC_SECRET_B32, seconds * 1000, 8)).toBe(code);
      expect(totpCode(RFC_SECRET_ASCII, new Date(seconds * 1000), 8)).toBe(code);
    });
  }

  it("currentTotpStep floors to 30s steps", () => {
    expect(currentTotpStep(0)).toBe(0);
    expect(currentTotpStep(29_999)).toBe(0);
    expect(currentTotpStep(30_000)).toBe(1);
    expect(currentTotpStep(59_000)).toBe(1);
  });
});

describe("generateSecret + otpauthUrl", () => {
  it("generates 20-byte base32 secrets (32 chars), unique per call", () => {
    const a = generateSecret();
    const b = generateSecret();
    expect(a).toMatch(/^[A-Z2-7]{32}$/);
    expect(b).toMatch(/^[A-Z2-7]{32}$/);
    expect(a).not.toBe(b);
    expect(base32Decode(a)).toHaveLength(20);
  });

  it("rejects out-of-range secret lengths", () => {
    expect(() => generateSecret(8)).toThrow(RangeError);
    expect(() => generateSecret(20.5)).toThrow(RangeError);
  });

  it("builds an otpauth URL with encoded label and params", () => {
    const secret = generateSecret();
    const url = otpauthUrl({ secret, label: "user@example.com", issuer: "AgentStore" });
    expect(url.startsWith("otpauth://totp/AgentStore:user%40example.com?")).toBe(true);
    const parsed = new URL(url);
    expect(parsed.protocol).toBe("otpauth:");
    expect(parsed.searchParams.get("secret")).toBe(secret);
    expect(parsed.searchParams.get("issuer")).toBe("AgentStore");
    expect(parsed.searchParams.get("algorithm")).toBe("SHA1");
    expect(parsed.searchParams.get("digits")).toBe("6");
    expect(parsed.searchParams.get("period")).toBe("30");
  });
});

describe("verifyTotp window + replay", () => {
  const atMs = 1_700_000_100_000; // fixed instant; step = floor(atMs/30000)
  const step = currentTotpStep(atMs);

  it("accepts the current step and reports matchedStep", () => {
    const token = totpCode(RFC_SECRET_B32, atMs);
    expect(verifyTotp(RFC_SECRET_B32, token, { timeMs: atMs })).toEqual({ ok: true, matchedStep: step });
  });

  it("accepts +/-1 step with window=1, rejects +/-2", () => {
    for (const delta of [-1, 1]) {
      const token = hotp(RFC_SECRET_B32, step + delta);
      expect(verifyTotp(RFC_SECRET_B32, token, { timeMs: atMs, window: 1 }).ok).toBe(true);
    }
    const far = hotp(RFC_SECRET_B32, step + 2);
    expect(verifyTotp(RFC_SECRET_B32, far, { timeMs: atMs, window: 1 })).toEqual({
      ok: false,
      matchedStep: null,
      reason: "mismatch",
    });
    // window=2 admits it.
    expect(verifyTotp(RFC_SECRET_B32, far, { timeMs: atMs, window: 2 }).ok).toBe(true);
    // Exact-counter injection is deterministic without a clock.
    expect(verifyTotp(RFC_SECRET_B32, hotp(RFC_SECRET_B32, step + 1), { counter: step, window: 1 }).ok).toBe(true);
    expect(verifyTotp(RFC_SECRET_B32, far, { counter: step, window: 1 }).ok).toBe(false);
    // Positional overload verifyTotp(secret, token, window, lastUsedStep)
    // with the clock pinned via Date.now.
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(atMs);
    try {
      expect(verifyTotp(RFC_SECRET_B32, totpCode(RFC_SECRET_B32, atMs), 1, null)).toEqual({
        ok: true,
        matchedStep: step,
      });
      expect(verifyTotp(RFC_SECRET_B32, totpCode(RFC_SECRET_B32, atMs), 1, step).ok).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("rejects replay: same step twice, and older steps after a newer one", () => {
    const token = totpCode(RFC_SECRET_B32, atMs);
    const first = verifyTotp(RFC_SECRET_B32, token, { timeMs: atMs });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("unreachable");
    // Same token again with the returned step persisted -> replayed.
    expect(verifyTotp(RFC_SECRET_B32, token, { timeMs: atMs, lastUsedStep: first.matchedStep })).toEqual({
      ok: false,
      matchedStep: null,
      reason: "replayed",
    });
    // An older-step code arriving after a newer step was used -> replayed.
    const older = hotp(RFC_SECRET_B32, step - 1);
    expect(verifyTotp(RFC_SECRET_B32, older, { timeMs: atMs, window: 1, lastUsedStep: step }).ok).toBe(false);
    // A newer step still verifies after recording the older one.
    const newer = hotp(RFC_SECRET_B32, step + 1);
    expect(verifyTotp(RFC_SECRET_B32, newer, { timeMs: atMs, window: 1, lastUsedStep: step }).ok).toBe(true);
  });

  it("rejects malformed tokens without throwing", () => {
    for (const bad of ["", "123", "1234567", "12a456", "      ", "12 34"]) {
      expect(verifyTotp(RFC_SECRET_B32, bad, { timeMs: atMs })).toEqual({
        ok: false,
        matchedStep: null,
        reason: "malformed_token",
      });
    }
  });

  it("accepts grouped/spaced tokens and rejects wrong codes", () => {
    const token = totpCode(RFC_SECRET_B32, atMs);
    expect(normalizeTotpToken(`${token.slice(0, 3)} ${token.slice(3)}`)).toBe(token);
    expect(verifyTotp(RFC_SECRET_B32, `${token.slice(0, 3)} ${token.slice(3)}`, { timeMs: atMs }).ok).toBe(true);
    const wrong = token === "000000" ? "111111" : "000000";
    expect(verifyTotp(RFC_SECRET_B32, wrong, { timeMs: atMs })).toEqual({
      ok: false,
      matchedStep: null,
      reason: "mismatch",
    });
  });
});

describe("recovery codes", () => {
  it("generates 10 unique grouped codes by default", () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
      expect(normalizeRecoveryCode(code)).toHaveLength(16);
    }
    expect(generateRecoveryCodes(3)).toHaveLength(3);
    expect(() => generateRecoveryCodes(0)).toThrow(RangeError);
  });

  it("hashes are sha256 hex of the normalized code, plaintext-free", () => {
    const [code] = generateRecoveryCodes(1) as [string];
    const hash = hashRecoveryCode(code);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(code);
    // Case/dash/spacing-insensitive.
    expect(hashRecoveryCode(code.toLowerCase().replace(/-/g, " "))).toBe(hash);
    expect(hashRecoveryCode("different-code-0000")).not.toBe(hash);
  });

  it("verifies by index and is single-use once the hash is removed", () => {
    const codes = generateRecoveryCodes(10);
    const hashes = codes.map(hashRecoveryCode);
    const presented = codes[4] as string;
    expect(verifyRecoveryCode(hashes, presented)).toEqual({ matchedIndex: 4, hash: hashes[4] });
    // Caller removes the consumed hash -> the code can never match again.
    const remaining = hashes.filter((_, i) => i !== 4);
    expect(verifyRecoveryCode(remaining, presented)).toBeNull();
    expect(verifyRecoveryCode(hashes, "AAAA-AAAA-AAAA-AAAA")).toBeNull();
    expect(verifyRecoveryCode([], presented)).toBeNull();
    expect(verifyRecoveryCode(hashes, "")).toBeNull();
    expect(verifyRecoveryCode(hashes, presented.toLowerCase())).toEqual({
      matchedIndex: 4,
      hash: hashes[4],
    });
  });
});

/* ------------------------------------------------------------------ */
/* Routes (in-memory fake store; identity encryption stands in for    */
/* the vault envelope the coordinator injects by default)             */
/* ------------------------------------------------------------------ */

class MemoryStore implements TwoFactorStore {
  private rows = new Map<string, StoredTwoFactor>();

  async get(userId: string): Promise<StoredTwoFactor | null> {
    const row = this.rows.get(userId);
    return row ? { ...row, recoveryHashes: [...row.recoveryHashes] } : null;
  }

  async save(userId: string, data: TwoFactorStoreWrite): Promise<void> {
    this.rows.set(userId, { ...data, recoveryHashes: [...data.recoveryHashes] });
  }

  async consumeRecovery(userId: string, hash: string): Promise<boolean> {
    const row = this.rows.get(userId);
    if (!row || !row.recoveryHashes.includes(hash)) return false;
    row.recoveryHashes = row.recoveryHashes.filter((h) => h !== hash);
    return true;
  }

  peek(userId: string): StoredTwoFactor | null {
    const row = this.rows.get(userId);
    return row ? { ...row, recoveryHashes: [...row.recoveryHashes] } : null;
  }
}

interface TwoFactorTestApp {
  app: ReturnType<typeof Fastify>;
  store: MemoryStore;
  setNow: (ms: number) => void;
}

async function buildTwoFactorTestApp(authenticated: boolean): Promise<TwoFactorTestApp> {
  const app = Fastify();
  const store = new MemoryStore();
  let nowMs = Date.UTC(2026, 0, 1, 12, 0, 0);
  registerTwoFactorRoutes(app, {
    store,
    encryptSecret: (plain) => `enc:${plain}`,
    decryptSecret: (stored) => stored.replace(/^enc:/, ""),
    now: () => new Date(nowMs),
    authPreHandler: async (req: FastifyRequest) => {
      if (authenticated) {
        req.authUser = { id: "user-1", email: "user@example.com", name: "User", role: "user" };
      }
    },
  });
  await app.ready();
  return {
    app,
    store,
    setNow: (ms: number) => {
      nowMs = ms;
    },
  };
}

const USER_ID = "user-1";

describe("two-factor routes", () => {
  it("401s problem+json when unauthenticated", async () => {
    const { app } = await buildTwoFactorTestApp(false);
    try {
      const res = await app.inject({ method: "POST", url: "/dev/v1/me/two-factor/setup" });
      expect(res.statusCode).toBe(401);
      expect(res.headers["content-type"]).toContain("application/problem+json");
      expect(res.json()).toMatchObject({ code: "unauthorized", status: 401 });
    } finally {
      await app.close();
    }
  });

  it("setup -> confirm -> step-up verify -> recovery -> disable (token)", async () => {
    const { app, store, setNow } = await buildTwoFactorTestApp(true);
    const t0 = Date.UTC(2026, 0, 1, 12, 0, 0);
    try {
      // Setup: secret + 10 codes once; only hashes stored; not verified.
      const setup = await app.inject({ method: "POST", url: "/dev/v1/me/two-factor/setup" });
      expect(setup.statusCode).toBe(200);
      const setupBody = setup.json() as { secret: string; otpauthUrl: string; recoveryCodes: string[] };
      expect(setupBody.secret).toMatch(/^[A-Z2-7]{32}$/);
      expect(setupBody.otpauthUrl).toContain(setupBody.secret);
      expect(setupBody.recoveryCodes).toHaveLength(10);
      const storedAfterSetup = store.peek(USER_ID);
      expect(storedAfterSetup?.verifiedAt).toBeNull();
      expect(storedAfterSetup?.secretEncrypted).toBe(`enc:${setupBody.secret}`);
      expect(storedAfterSetup?.recoveryHashes).toHaveLength(10);
      for (const code of setupBody.recoveryCodes) {
        expect(storedAfterSetup?.recoveryHashes).toContain(hashRecoveryCode(code));
        expect(storedAfterSetup?.recoveryHashes).not.toContain(code);
      }

      // Confirm with a bad token -> problem+json 400; still unverified.
      const badConfirm = await app.inject({
        method: "POST",
        url: "/dev/v1/me/two-factor/confirm",
        payload: { token: "abcdef" },
      });
      expect(badConfirm.statusCode).toBe(400);
      expect(badConfirm.headers["content-type"]).toContain("application/problem+json");
      expect(badConfirm.json()).toMatchObject({ code: "invalid_totp", status: 400 });
      expect(store.peek(USER_ID)?.verifiedAt).toBeNull();

      // Confirm with the real code -> verified; replaying it -> 400.
      const goodToken = totpCode(setupBody.secret, t0);
      const confirm = await app.inject({
        method: "POST",
        url: "/dev/v1/me/two-factor/confirm",
        payload: { token: goodToken },
      });
      expect(confirm.statusCode).toBe(200);
      expect(confirm.json()).toEqual({ verified: true });
      expect(store.peek(USER_ID)?.verifiedAt).toBe(new Date(t0).toISOString());

      const replay = await app.inject({
        method: "POST",
        url: "/dev/v1/me/two-factor/confirm",
        payload: { token: goodToken },
      });
      expect(replay.statusCode).toBe(400);
      expect(replay.json()).toMatchObject({ code: "invalid_totp" });

      // Step-up at the next step -> ok + 10-minute expiry; replay -> 400.
      const t1 = t0 + 30_000;
      setNow(t1);
      const stepToken = totpCode(setupBody.secret, t1);
      const verify = await app.inject({
        method: "POST",
        url: "/dev/v1/me/two-factor/verify",
        payload: { token: stepToken },
      });
      expect(verify.statusCode).toBe(200);
      expect(verify.json()).toEqual({
        ok: true,
        expiresAt: new Date(t1 + 10 * 60 * 1000).toISOString(),
        stepUpUntil: new Date(t1 + 10 * 60 * 1000).toISOString(),
      });
      const verifyReplay = await app.inject({
        method: "POST",
        url: "/dev/v1/me/two-factor/verify",
        payload: { token: stepToken },
      });
      expect(verifyReplay.statusCode).toBe(400);

      // Recovery code: works once, hash removed, reuse -> 400.
      const [firstCode] = setupBody.recoveryCodes as [string];
      const recovery = await app.inject({
        method: "POST",
        url: "/dev/v1/me/two-factor/recovery",
        payload: { code: firstCode },
      });
      expect(recovery.statusCode).toBe(200);
      expect(recovery.json()).toMatchObject({ ok: true });
      expect(store.peek(USER_ID)?.recoveryHashes).not.toContain(hashRecoveryCode(firstCode));
      const recoveryReuse = await app.inject({
        method: "POST",
        url: "/dev/v1/me/two-factor/recovery",
        payload: { code: firstCode },
      });
      expect(recoveryReuse.statusCode).toBe(400);
      expect(recoveryReuse.json()).toMatchObject({ code: "invalid_recovery_code" });

      // Disable with a fresh TOTP -> cleared; confirm now -> not setup.
      const t2 = t1 + 30_000;
      setNow(t2);
      const disable = await app.inject({
        method: "DELETE",
        url: "/dev/v1/me/two-factor",
        payload: { token: totpCode(setupBody.secret, t2) },
      });
      expect(disable.statusCode).toBe(200);
      expect(disable.json()).toEqual({ ok: true, disabled: true });
      expect(store.peek(USER_ID)).toMatchObject({ secretEncrypted: null, recoveryHashes: [], verifiedAt: null });

      const confirmAfterDisable = await app.inject({
        method: "POST",
        url: "/dev/v1/me/two-factor/confirm",
        payload: { token: "123456" },
      });
      expect(confirmAfterDisable.statusCode).toBe(400);
      expect(confirmAfterDisable.json()).toMatchObject({ code: "two_factor_not_setup" });
    } finally {
      await app.close();
    }
  });

  it("disable with a recovery code; disable with no credential -> 400 validation", async () => {
    const { app, store } = await buildTwoFactorTestApp(true);
    const t0 = Date.UTC(2026, 0, 1, 12, 0, 0);
    try {
      const setup = await app.inject({ method: "POST", url: "/dev/v1/me/two-factor/setup" });
      const { secret, recoveryCodes } = setup.json() as { secret: string; recoveryCodes: string[] };
      const confirm = await app.inject({
        method: "POST",
        url: "/dev/v1/me/two-factor/confirm",
        payload: { token: totpCode(secret, t0) },
      });
      expect(confirm.statusCode).toBe(200);

      const noCred = await app.inject({ method: "DELETE", url: "/dev/v1/me/two-factor", payload: {} });
      expect(noCred.statusCode).toBe(400);
      expect(noCred.json()).toMatchObject({ code: "validation_error", status: 400 });

      const code = recoveryCodes[0] as string;
      const disable = await app.inject({
        method: "DELETE",
        url: "/dev/v1/me/two-factor",
        payload: { code },
      });
      expect(disable.statusCode).toBe(200);
      expect(disable.json()).toEqual({ ok: true, disabled: true });
      expect(store.peek(USER_ID)?.verifiedAt).toBeNull();

      // Idempotent: disabling again with nothing enrolled -> ok.
      const again = await app.inject({
        method: "DELETE",
        url: "/dev/v1/me/two-factor",
        payload: { token: "123456" },
      });
      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual({ ok: true, disabled: true });
    } finally {
      await app.close();
    }
  });
});
