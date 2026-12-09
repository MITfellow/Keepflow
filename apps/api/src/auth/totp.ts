import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * TOTP two-factor codes: RFC 4226 (HOTP) + RFC 6238 (TOTP), HMAC-SHA1,
 * implemented on node:crypto only — no new dependencies.
 *
 * Secrets are base32 strings (RFC 4648, unpadded). A `string` secret is
 * always interpreted as base32; pass a Buffer/Uint8Array for raw bytes.
 *
 * Replay protection: `verifyTotp` accepts the caller's persisted
 * `lastUsedStep` (the time-step of the last accepted code) and returns
 * the matched step on success. The caller must persist that step
 * (atomically with whatever the verification unlocks) and pass it back
 * on the next verification — a code whose step is <= lastUsedStep is
 * rejected as `replayed`, even inside the time window.
 *
 * Recovery codes live in ./recovery.ts and are re-exported here so
 * callers have a single import point.
 */

export {
  generateRecoveryCode,
  generateRecoveryCodes,
  hashRecoveryCode,
  verifyRecoveryCode,
  normalizeRecoveryCode,
  formatRecoveryCode,
} from "./recovery.js";
export type { RecoveryMatch } from "./recovery.js";

/* ------------------------------------------------------------------ */
/* Base32 (RFC 4648, unpadded output; padded input accepted)           */
/* ------------------------------------------------------------------ */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP = new Map<string, number>(
  [...BASE32_ALPHABET].map((ch, i) => [ch, i]),
);

export function base32Encode(input: Buffer | Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of input) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function base32Decode(input: string): Buffer {
  const cleaned = input.replace(/[\s-]/g, "").toUpperCase().replace(/=+$/, "");
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of cleaned) {
    const idx = BASE32_LOOKUP.get(ch);
    if (idx === undefined) {
      throw new Error(`invalid base32 character: ${JSON.stringify(ch)}`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 0xff);
    }
  }
  if (bits >= 5) {
    throw new Error("invalid base32 length");
  }
  return Buffer.from(bytes);
}

/* ------------------------------------------------------------------ */
/* Secrets                                                             */
/* ------------------------------------------------------------------ */

export type TotpSecret = string | Buffer | Uint8Array;

function secretToBuffer(secret: TotpSecret): Buffer {
  if (Buffer.isBuffer(secret)) return secret;
  if (secret instanceof Uint8Array) return Buffer.from(secret);
  return base32Decode(secret);
}

/**
 * Fresh TOTP secret: 20 random bytes (160 bits), base32-encoded
 * (32 chars, no padding). The plaintext secret is meant to be shown
 * once via the otpauth URL / manual entry and stored only encrypted.
 */
export function generateSecret(byteLength = 20): string {
  if (!Number.isInteger(byteLength) || byteLength < 16 || byteLength > 64) {
    throw new RangeError("TOTP secret length must be an integer between 16 and 64 bytes");
  }
  return base32Encode(randomBytes(byteLength));
}

/* ------------------------------------------------------------------ */
/* HOTP / TOTP generation                                              */
/* ------------------------------------------------------------------ */

function assertDigits(digits: number): void {
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) {
    throw new RangeError("digits must be an integer between 6 and 8");
  }
}

function hotpWithKey(key: Buffer, counter: number | bigint, digits: number): string {
  assertDigits(digits);
  let counterBig: bigint;
  if (typeof counter === "bigint") {
    counterBig = counter;
  } else {
    if (!Number.isSafeInteger(counter) || counter < 0) {
      throw new RangeError("counter must be a non-negative safe integer");
    }
    counterBig = BigInt(counter);
  }
  if (counterBig < 0n) {
    throw new RangeError("counter must be non-negative");
  }
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counterBig);
  const digest = createHmac("sha1", key).update(msg).digest();
  const offset = (digest[19] as number) & 0x0f;
  const binary =
    (((digest[offset] as number) & 0x7f) << 24) |
    ((digest[offset + 1] as number) << 16) |
    ((digest[offset + 2] as number) << 8) |
    (digest[offset + 3] as number);
  const code = binary % 10 ** digits;
  return code.toString().padStart(digits, "0");
}

/** RFC 4226 HOTP code for an exact counter (deterministic; used in tests). */
export function hotp(secret: TotpSecret, counter: number | bigint, digits = 6): string {
  return hotpWithKey(secretToBuffer(secret), counter, digits);
}

/** Current 30-second time-step for a timestamp (ms since epoch). */
export function currentTotpStep(timeMs: number, periodSeconds = 30): number {
  if (!Number.isFinite(timeMs) || timeMs < 0) {
    throw new RangeError("timeMs must be a finite non-negative number");
  }
  if (!Number.isInteger(periodSeconds) || periodSeconds <= 0) {
    throw new RangeError("periodSeconds must be a positive integer");
  }
  return Math.floor(timeMs / 1000 / periodSeconds);
}

/** RFC 6238 TOTP code (SHA1, 30s step) at an injected time. */
export function totpCode(
  secret: TotpSecret,
  at: number | Date = Date.now(),
  digits = 6,
  periodSeconds = 30,
): string {
  const timeMs = at instanceof Date ? at.getTime() : at;
  return hotpWithKey(secretToBuffer(secret), currentTotpStep(timeMs, periodSeconds), digits);
}

/** Alias for totpCode (reads naturally at call sites). */
export const generateTotpCode = totpCode;

/* ------------------------------------------------------------------ */
/* otpauth URL                                                         */
/* ------------------------------------------------------------------ */

export interface OtpauthUrlOptions {
  secret: string;
  /** Account label (typically the user's email). */
  label: string;
  /** Issuer shown by authenticator apps (default handled by caller). */
  issuer?: string;
  digits?: number;
  period?: number;
}

export function otpauthUrl(options: OtpauthUrlOptions): string {
  const { secret, label, issuer } = options;
  const digits = options.digits ?? 6;
  const period = options.period ?? 30;
  assertDigits(digits);
  if (!secret.trim()) throw new RangeError("otpauthUrl requires a secret");
  if (!label.trim()) throw new RangeError("otpauthUrl requires a label");
  if (!Number.isInteger(period) || period <= 0) {
    throw new RangeError("period must be a positive integer");
  }
  const labelPart = issuer
    ? `${encodeURIComponent(issuer)}:${encodeURIComponent(label)}`
    : encodeURIComponent(label);
  const params = new URLSearchParams({
    secret: secret.replace(/[\s-]/g, "").toUpperCase(),
    algorithm: "SHA1",
    digits: String(digits),
    period: String(period),
  });
  if (issuer) params.set("issuer", issuer);
  return `otpauth://totp/${labelPart}?${params.toString()}`;
}

/* ------------------------------------------------------------------ */
/* Verification (timing-safe, windowed, replay-protected)              */
/* ------------------------------------------------------------------ */

/** Strip spaces/hyphens users commonly paste from authenticator apps. */
export function normalizeTotpToken(token: string): string {
  return token.replace(/[\s-]/g, "");
}

export interface VerifyTotpOptions {
  /** Accepted steps either side of the current step (default 1). */
  window?: number;
  digits?: number;
  periodSeconds?: number;
  /** Injected clock (ms) — for deterministic tests. */
  timeMs?: number;
  /** Injected clock as Date — for deterministic tests. */
  time?: Date;
  /** Exact counter to verify against (tests; overrides the clock). */
  counter?: number | bigint;
  /**
   * Step of the last accepted code for this secret, persisted by the
   * caller. A matching code at step <= this is rejected as replayed.
   */
  lastUsedStep?: number | bigint | null;
}

export type VerifyTotpFailureReason = "malformed_token" | "mismatch" | "replayed";

export type VerifyTotpResult =
  | { ok: true; matchedStep: number }
  | { ok: false; matchedStep: null; reason: VerifyTotpFailureReason };

export function verifyTotp(
  secret: TotpSecret,
  token: string,
  window?: number,
  lastUsedStep?: number | bigint | null,
): VerifyTotpResult;
export function verifyTotp(
  secret: TotpSecret,
  token: string,
  options?: VerifyTotpOptions,
): VerifyTotpResult;
export function verifyTotp(
  secret: TotpSecret,
  token: string,
  optionsOrWindow?: number | VerifyTotpOptions,
  lastUsedStepArg?: number | bigint | null,
): VerifyTotpResult {
  const opts: VerifyTotpOptions =
    typeof optionsOrWindow === "number"
      ? { window: optionsOrWindow, lastUsedStep: lastUsedStepArg }
      : (optionsOrWindow ?? {});
  const digits = opts.digits ?? 6;
  assertDigits(digits);
  const periodSeconds = opts.periodSeconds ?? 30;
  const windowSize = opts.window ?? 1;
  if (!Number.isInteger(windowSize) || windowSize < 0 || windowSize > 10) {
    throw new RangeError("window must be an integer between 0 and 10");
  }

  const normalized = normalizeTotpToken(token);
  if (!/^\d+$/.test(normalized) || normalized.length !== digits) {
    return { ok: false, matchedStep: null, reason: "malformed_token" };
  }
  const presented = Buffer.from(normalized, "utf8");

  let currentStep: number;
  if (opts.counter !== undefined) {
    currentStep = typeof opts.counter === "bigint" ? Number(opts.counter) : opts.counter;
    if (!Number.isSafeInteger(currentStep) || currentStep < 0) {
      throw new RangeError("counter must be a non-negative safe integer");
    }
  } else {
    const timeMs = opts.timeMs ?? opts.time?.getTime() ?? Date.now();
    currentStep = currentTotpStep(timeMs, periodSeconds);
  }

  const key = secretToBuffer(secret);
  let matchedStep: number | null = null;
  for (let step = currentStep - windowSize; step <= currentStep + windowSize; step += 1) {
    if (step < 0) continue;
    const candidate = Buffer.from(hotpWithKey(key, step, digits), "utf8");
    if (candidate.length === presented.length && timingSafeEqual(candidate, presented)) {
      if (matchedStep === null) matchedStep = step;
    }
  }
  if (matchedStep === null) {
    return { ok: false, matchedStep: null, reason: "mismatch" };
  }
  if (opts.lastUsedStep !== undefined && opts.lastUsedStep !== null) {
    const last = typeof opts.lastUsedStep === "bigint" ? Number(opts.lastUsedStep) : opts.lastUsedStep;
    if (matchedStep <= last) {
      return { ok: false, matchedStep: null, reason: "replayed" };
    }
  }
  return { ok: true, matchedStep };
}
