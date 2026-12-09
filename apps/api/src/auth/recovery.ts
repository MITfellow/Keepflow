import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Single-use recovery codes for two-factor auth.
 *
 * Codes are 16 characters from a 32-char unambiguous alphabet
 * (no I, L, O, 0, 1), formatted as `XXXX-XXXX-XXXX-XXXX` (~80 bits of
 * entropy each). Only SHA-256 hashes (hex) of the normalized code are
 * ever stored; the plaintext codes are shown to the user exactly once
 * at setup. Verification is timing-safe and single-use by contract:
 * the caller must atomically remove the matched hash (see
 * `TwoFactorStore.consumeRecovery` in routes/twoFactor.ts) — a code
 * whose hash was removed can never match again.
 */

const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 chars

export const RECOVERY_CODE_LENGTH = 16;
export const RECOVERY_GROUP_SIZE = 4;

/** Uppercase and strip every non-alphanumeric character (dashes, spaces). */
export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Format a normalized (or raw) code as `XXXX-XXXX-XXXX-XXXX`. */
export function formatRecoveryCode(code: string): string {
  const normalized = normalizeRecoveryCode(code);
  const groups: string[] = [];
  for (let i = 0; i < normalized.length; i += RECOVERY_GROUP_SIZE) {
    groups.push(normalized.slice(i, i + RECOVERY_GROUP_SIZE));
  }
  return groups.join("-");
}

function randomNormalizedCode(): string {
  const chars: string[] = [];
  let pool = randomBytes(RECOVERY_CODE_LENGTH);
  let offset = 0;
  while (chars.length < RECOVERY_CODE_LENGTH) {
    if (offset >= pool.length) {
      pool = randomBytes(RECOVERY_CODE_LENGTH);
      offset = 0;
    }
    const byte = pool[offset] as number;
    offset += 1;
    // 32-char alphabet divides 256 evenly, so % 32 is unbiased.
    chars.push(RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length] as string);
  }
  return chars.join("");
}

/** One grouped recovery code, e.g. `K7Q2-M4XD-9ABC-ZTP5`. */
export function generateRecoveryCode(): string {
  return formatRecoveryCode(randomNormalizedCode());
}

/** `count` unique grouped recovery codes (default 10). */
export function generateRecoveryCodes(count = 10): string[] {
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    throw new RangeError("recovery code count must be an integer between 1 and 100");
  }
  const codes = new Set<string>();
  while (codes.size < count) {
    codes.add(generateRecoveryCode());
  }
  return [...codes];
}

/**
 * SHA-256 hex of the normalized code. Hashing the normalized form means
 * casing/dashes/spacing at entry do not matter, while the stored value
 * reveals nothing about the plaintext.
 */
export function hashRecoveryCode(code: string): string {
  return createHash("sha256").update(normalizeRecoveryCode(code), "utf8").digest("hex");
}

export interface RecoveryMatch {
  matchedIndex: number;
  /** The stored hash that matched — pass this to the atomic consume/remove. */
  hash: string;
}

/**
 * Timing-safe lookup of `presented` among stored SHA-256 hex hashes.
 * Returns the match (index + stored hash) or `null`. Single-use
 * semantics are the caller's job: atomically remove `hash` (e.g.
 * `consumeRecovery(userId, hash)`) so the code cannot be replayed.
 */
export function verifyRecoveryCode(
  hashes: readonly string[],
  presented: string,
): RecoveryMatch | null {
  if (!normalizeRecoveryCode(presented) || hashes.length === 0) {
    return null;
  }
  const presentedHash = Buffer.from(hashRecoveryCode(presented), "hex");
  let match: RecoveryMatch | null = null;
  hashes.forEach((stored, index) => {
    const storedBuf = Buffer.from(stored.trim().toLowerCase(), "hex");
    if (storedBuf.length !== presentedHash.length) return;
    if (match === null && timingSafeEqual(storedBuf, presentedHash)) {
      match = { matchedIndex: index, hash: stored };
    }
  });
  return match;
}
