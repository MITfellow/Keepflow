import {
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { reviewerAccess, reviewerCredentials } from "../db/schema.js";

/**
 * Reviewer entry gate (D6): SSO-enrolled reviewer access plus a
 * hardware-key (WebAuthn/FIDO2, ES256, "none" attestation) enrollment
 * claim, verified server-side with node:crypto only — no new
 * dependencies. Every review mutation/presentation of an assertion
 * goes through verifyAssertion here; requireReviewer is the
 * session-level gate (enrollment + SSO-subject rules).
 *
 * Honest dev posture: with OIDC not configured and NODE_ENV not
 * production, an enrolled reviewer may use a session-only identity
 * (documented local-dev path). In production without OIDC the gate
 * fails closed (503 not_configured); with OIDC configured the
 * reviewer_access row must carry the IdP subject.
 */

export class ReviewGateError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields?: Array<{ path: string; issue?: string; message: string }>;
  constructor(
    status: number,
    code: string,
    detail: string,
    fields?: Array<{ path: string; issue?: string; message: string }>,
  ) {
    super(detail);
    this.name = "ReviewGateError";
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

export type ReviewerTier = "standard" | "senior";
export type ReviewerAccessRow = typeof reviewerAccess.$inferSelect;
export type ReviewerCredentialRow = typeof reviewerCredentials.$inferSelect;

const TIER_RANK: Record<string, number> = { standard: 1, senior: 2 };

export function assertTier(access: Pick<ReviewerAccessRow, "tier">, minTier: ReviewerTier): void {
  const have = TIER_RANK[access.tier] ?? 0;
  const need = TIER_RANK[minTier] ?? 1;
  if (have < need) {
    throw new ReviewGateError(
      403,
      minTier === "senior" ? "senior_tier_required" : "reviewer_not_enrolled",
      minTier === "senior"
        ? "This decision requires a senior reviewer."
        : "Reviewer access is required.",
    );
  }
}

export async function getReviewerAccess(
  db: Db,
  userId: string,
): Promise<ReviewerAccessRow | null> {
  const rows = await db.select().from(reviewerAccess).where(eq(reviewerAccess.userId, userId));
  return rows[0] ?? null;
}

export interface RequireReviewerInput {
  userId: string;
  oidcConfigured?: boolean;
  config?: { oidcConfigured?: boolean };
}

/**
 * Session-level reviewer gate. Returns the enabled enrollment row.
 * 403 reviewer_not_enrolled (no/disabled row), 403 reviewer_sso_required
 * (OIDC configured but no sso_subject bound), 503 not_configured
 * (production without OIDC — fail closed).
 */
export async function requireReviewer(
  db: Db,
  input: RequireReviewerInput,
): Promise<ReviewerAccessRow> {
  const oidcConfigured = input.oidcConfigured ?? input.config?.oidcConfigured ?? false;
  const access = await getReviewerAccess(db, input.userId);
  if (!access || !access.enabled) {
    throw new ReviewGateError(
      403,
      "reviewer_not_enrolled",
      "Reviewer access is not enrolled for this account.",
    );
  }
  if (oidcConfigured && !access.ssoSubject) {
    throw new ReviewGateError(
      403,
      "reviewer_sso_required",
      "Reviewer access requires single sign-on identity.",
    );
  }
  if (!oidcConfigured && process.env.NODE_ENV === "production") {
    throw new ReviewGateError(
      503,
      "not_configured",
      "Reviewer single sign-on is not configured.",
    );
  }
  return access;
}

/** Provision/upsert reviewer enrollment (admin-only at the route layer). */
export async function provisionReviewer(
  db: Db,
  input: { userId: string; tier: ReviewerTier; ssoSubject?: string | null },
): Promise<ReviewerAccessRow> {
  const [row] = await db
    .insert(reviewerAccess)
    .values({
      userId: input.userId,
      tier: input.tier,
      ssoSubject: input.ssoSubject ?? null,
      enabled: true,
    })
    .onConflictDoUpdate({
      target: reviewerAccess.userId,
      set: { tier: input.tier, ssoSubject: input.ssoSubject ?? null, enabled: true },
    })
    .returning();
  if (!row) throw new ReviewGateError(500, "server_error", "Could not provision reviewer access.");
  return row;
}

/* --------------------------- CBOR (minimal) --------------------------- */

/**
 * Minimal CBOR decoder: major types 0–5, definite lengths only,
 * text/bytes/array/map/unsigned/negative. Maps decode to JS Map
 * (COSE keys are integers); byte strings decode to Buffer. Indefinite
 * lengths, tags and floats are rejected — attestation objects from
 * "none"-format authenticators never need them.
 */
export function decodeCbor(buffer: Buffer | Uint8Array): unknown {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const [value, next] = decodeAt(buf, 0);
  if (next !== buf.length) {
    // Trailing bytes are tolerated by some callers (COSE key after
    // credential data is the last item, so this should not fire).
    // Keep strictness for direct callers: still return the value.
    void next;
  }
  return value;
}

function readArg(buf: Buffer, pos: number, info: number): [number, number] {
  if (info < 24) return [info, pos + 1];
  if (info === 24) {
    if (pos + 1 >= buf.length) throw new Error("cbor truncated");
    return [buf[pos + 1] as number, pos + 2];
  }
  if (info === 25) {
    if (pos + 2 >= buf.length) throw new Error("cbor truncated");
    return [buf.readUInt16BE(pos + 1), pos + 3];
  }
  if (info === 26) {
    if (pos + 4 >= buf.length) throw new Error("cbor truncated");
    return [buf.readUInt32BE(pos + 1), pos + 5];
  }
  if (info === 27) {
    if (pos + 8 >= buf.length) throw new Error("cbor truncated");
    const v = buf.readBigUInt64BE(pos + 1);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("cbor value too large");
    return [Number(v), pos + 9];
  }
  throw new Error("cbor indefinite or reserved length not supported");
}

function decodeAt(buf: Buffer, pos: number): [unknown, number] {
  if (pos >= buf.length) throw new Error("cbor truncated");
  const initial = buf[pos] as number;
  const major = initial >> 5;
  const info = initial & 0x1f;

  if (major === 7) {
    if (info === 20) return [false, pos + 1];
    if (info === 21) return [true, pos + 1];
    if (info === 22) return [null, pos + 1];
    if (info === 23) return [undefined, pos + 1];
    throw new Error("cbor simple/float values not supported");
  }

  const [arg, afterArg] = readArg(buf, pos, info);

  switch (major) {
    case 0:
      return [arg, afterArg];
    case 1:
      return [-1 - arg, afterArg];
    case 2: {
      const end = afterArg + arg;
      if (end > buf.length) throw new Error("cbor truncated");
      return [Buffer.from(buf.subarray(afterArg, end)), end];
    }
    case 3: {
      const end = afterArg + arg;
      if (end > buf.length) throw new Error("cbor truncated");
      return [new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(afterArg, end)), end];
    }
    case 4: {
      const out: unknown[] = [];
      let p = afterArg;
      for (let i = 0; i < arg; i += 1) {
        const [v, np] = decodeAt(buf, p);
        out.push(v);
        p = np;
      }
      return [out, p];
    }
    case 5: {
      const out = new Map<unknown, unknown>();
      let p = afterArg;
      for (let i = 0; i < arg; i += 1) {
        const [k, np1] = decodeAt(buf, p);
        const [v, np2] = decodeAt(buf, np1);
        out.set(k, v);
        p = np2;
      }
      return [out, p];
    }
    default:
      throw new Error("cbor tag values not supported");
  }
}

/* ------------------------ COSE key -> SPKI PEM ------------------------ */

/** SubjectPublicKeyInfo prefix for an EC P-256 point (RFC 8410/5480). */
const SPKI_P256_PREFIX_HEX = "3059301306072a8648ce3d020106082a8648ce3d030107034200";

export function coseEcPointToPem(x: Buffer, y: Buffer): string {
  if (x.length !== 32 || y.length !== 32) {
    throw new ReviewGateError(403, "hardware_key_invalid", "Hardware signature is invalid.");
  }
  const der = Buffer.concat([
    Buffer.from(SPKI_P256_PREFIX_HEX, "hex"),
    Buffer.from([0x04]),
    x,
    y,
  ]);
  try {
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    const pem = key.export({ type: "spki", format: "pem" });
    return typeof pem === "string" ? pem : pem.toString("utf8");
  } catch {
    throw new ReviewGateError(403, "hardware_key_invalid", "Hardware signature is invalid.");
  }
}

function mapGet(map: Map<unknown, unknown>, key: unknown): unknown {
  return map.get(key);
}

/**
 * Parse a WebAuthn attestationObject (fmt "none") into the stored
 * credential identity + SPKI PEM. authData layout: rpIdHash(32) |
 * flags(1) | signCount(4 BE) | aaguid(16) | credIdLen(2 BE) |
 * credId | COSE public key {1:2, 3:-7, -1:1, -2:x, -3:y}.
 */
export function parseAttestationObject(
  attestationObjectB64u: string,
  rpId = "localhost",
): { credentialId: string; publicKeyPem: string } {
  const invalid = (): never => {
    throw new ReviewGateError(403, "hardware_key_invalid", "Hardware signature is invalid.");
  };
  let obj: unknown;
  let buf: Buffer;
  try {
    buf = Buffer.from(attestationObjectB64u, "base64url");
    obj = decodeCbor(buf);
  } catch {
    invalid();
  }
  if (!(obj instanceof Map)) invalid();
  const map = obj as Map<unknown, unknown>;
  if (mapGet(map, "fmt") !== "none") invalid();
  const attStmt = mapGet(map, "attStmt");
  if (!(attStmt instanceof Map)) invalid();
  const authData = mapGet(map, "authData");
  if (!Buffer.isBuffer(authData) || authData.length < 53) invalid();
  const data = authData as Buffer;

  const expectedRpIdHash = createHash("sha256").update(rpId, "utf8").digest();
  const rpIdHash = data.subarray(0, 32);
  if (rpIdHash.length !== 32 || !timingSafeEqual(rpIdHash, expectedRpIdHash)) invalid();

  const flags = data[32] as number;
  if ((flags & 0x01) === 0) invalid(); // UP required

  const credIdLen = data.readUInt16BE(53);
  const credIdStart = 55;
  const credIdEnd = credIdStart + credIdLen;
  if (credIdEnd > data.length || credIdLen === 0) invalid();
  const credentialId = data.subarray(credIdStart, credIdEnd).toString("base64url");

  let cose: unknown;
  try {
    cose = decodeCbor(data.subarray(credIdEnd));
  } catch {
    invalid();
  }
  if (!(cose instanceof Map)) invalid();
  const coseMap = cose as Map<unknown, unknown>;
  if (mapGet(coseMap, 1) !== 2) invalid(); // kty EC2
  if (mapGet(coseMap, 3) !== -7) invalid(); // alg ES256
  if (mapGet(coseMap, -1) !== 1) invalid(); // crv P-256
  const x = mapGet(coseMap, -2);
  const y = mapGet(coseMap, -3);
  if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y)) invalid();
  const publicKeyPem = coseEcPointToPem(x as Buffer, y as Buffer);
  return { credentialId, publicKeyPem };
}

/* ------------------------------ register ------------------------------ */

export interface RegisterCredentialInput {
  userId: string;
  attestationObjectB64u?: string;
  credentialIdB64u?: string;
  publicKeyPem?: string;
  label?: string | null;
  rpId?: string;
}

export async function registerCredential(
  db: Db,
  input: RegisterCredentialInput,
): Promise<{ credentialId: string; publicKeyPem: string }> {
  const access = await getReviewerAccess(db, input.userId);
  if (!access || !access.enabled) {
    throw new ReviewGateError(
      403,
      "reviewer_not_enrolled",
      "Reviewer access is not enrolled for this account.",
    );
  }

  let credentialId: string;
  let publicKeyPem: string;
  if (input.attestationObjectB64u) {
    const parsed = parseAttestationObject(
      input.attestationObjectB64u,
      input.rpId ?? "localhost",
    );
    credentialId = parsed.credentialId;
    publicKeyPem = parsed.publicKeyPem;
  } else if (input.credentialIdB64u && input.publicKeyPem) {
    credentialId = input.credentialIdB64u;
    publicKeyPem = input.publicKeyPem;
    try {
      const key = createPublicKey(publicKeyPem);
      if (key.asymmetricKeyType !== "ec") {
        throw new Error("not ec");
      }
    } catch {
      throw new ReviewGateError(403, "hardware_key_invalid", "Hardware signature is invalid.");
    }
  } else {
    throw new ReviewGateError(403, "hardware_key_invalid", "Hardware signature is invalid.");
  }

  try {
    await db.insert(reviewerCredentials).values({
      userId: input.userId,
      credentialId,
      publicKeyPem,
      signCount: 0,
      label: input.label ?? null,
    });
  } catch (err) {
    const msg = err instanceof Error ? `${err.message} ${(err as { code?: string }).code ?? ""}` : String(err);
    if (msg.includes("23505") || msg.includes("unique")) {
      throw new ReviewGateError(409, "credential_exists", "This hardware key is already registered.");
    }
    throw err;
  }
  return { credentialId, publicKeyPem };
}

/* ----------------------------- challenges ----------------------------- */

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const challenges = new Map<string, { challengeB64u: string; expiresAt: number }>();

export function makeChallenge(userId: string): string {
  const challengeB64u = randomBytes(32).toString("base64url");
  challenges.set(userId, {
    challengeB64u,
    expiresAt: Date.now() + CHALLENGE_TTL_MS,
  });
  return challengeB64u;
}

function b64uBytes(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

export function consumeChallenge(userId: string, expected: string): boolean {
  const stored = challenges.get(userId);
  challenges.delete(userId);
  if (!stored) return false;
  if (stored.expiresAt < Date.now()) return false;
  const a = b64uBytes(stored.challengeB64u);
  const b = b64uBytes(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Test/process hygiene: drop any pending challenge for a user. */
export function clearChallenges(userId?: string): void {
  if (userId) challenges.delete(userId);
  else challenges.clear();
}

/* ------------------------------ assertion ------------------------------ */

export interface VerifyAssertionInput {
  userId: string;
  credentialId: string;
  authenticatorDataB64u: string;
  clientDataJSONB64u: string;
  signatureB64u: string;
  challenge?: string;
  rpId?: string;
}

export async function verifyAssertion(
  db: Db,
  input: VerifyAssertionInput,
): Promise<{ credentialId: string; signCount: number }> {
  const invalid = (): never => {
    throw new ReviewGateError(403, "hardware_key_invalid", "Hardware signature is invalid.");
  };
  const rpId = input.rpId ?? "localhost";

  const rows = await db
    .select()
    .from(reviewerCredentials)
    .where(
      and(
        eq(reviewerCredentials.credentialId, input.credentialId),
        eq(reviewerCredentials.userId, input.userId),
      ),
    );
  const credRow = rows[0];
  if (!credRow) {
    throw new ReviewGateError(403, "hardware_key_invalid", "Hardware signature is invalid.");
  }
  const cred: ReviewerCredentialRow = credRow;

  let authData: Buffer = Buffer.alloc(0);
  let clientDataBytes: Buffer = Buffer.alloc(0);
  let signature: Buffer = Buffer.alloc(0);
  try {
    authData = b64uBytes(input.authenticatorDataB64u);
    clientDataBytes = b64uBytes(input.clientDataJSONB64u);
    signature = b64uBytes(input.signatureB64u);
  } catch {
    invalid();
  }
  if (!authData || authData.length < 37) invalid();

  // rpId binding
  const expectedRpIdHash = createHash("sha256").update(rpId, "utf8").digest();
  if (!timingSafeEqual(authData.subarray(0, 32), expectedRpIdHash)) invalid();

  const flags = authData[32] as number;
  if ((flags & 0x01) === 0) invalid(); // UP required; UV optional

  let clientData: unknown;
  try {
    clientData = JSON.parse(clientDataBytes.toString("utf8")) as unknown;
  } catch {
    invalid();
  }
  if (!clientData || typeof clientData !== "object") invalid();
  const cd = clientData as Record<string, unknown>;
  if (cd["type"] !== "webauthn.get") invalid();
  const clientChallenge = cd["challenge"];
  if (typeof clientChallenge !== "string") invalid();

  // Challenge: the stored one is single-use; the assertion's challenge
  // (when supplied) and the clientData challenge must both match it.
  const expectedChallenge = input.challenge ?? (clientChallenge as string);
  if (!consumeChallenge(input.userId, expectedChallenge)) invalid();
  const suppliedBytes = b64uBytes(input.challenge ?? expectedChallenge);
  const clientBytes = b64uBytes(clientChallenge as string);
  if (suppliedBytes.length !== clientBytes.length || !timingSafeEqual(suppliedBytes, clientBytes)) {
    invalid();
  }

  // Signature counter (clone detection): strictly increasing, except
  // the stored==0 && count==0 first-use allowance.
  const count = authData.readUInt32BE(33);
  const stored = Number(cred.signCount ?? 0);
  if (!(count > stored || (stored === 0 && count === 0))) invalid();

  let ok = false;
  try {
    const publicKey = createPublicKey(cred.publicKeyPem);
    const clientHash = createHash("sha256").update(clientDataBytes).digest();
    ok = cryptoVerify("sha256", Buffer.concat([authData, clientHash]), publicKey, signature);
  } catch {
    ok = false;
  }
  if (!ok) invalid();

  await db
    .update(reviewerCredentials)
    .set({ signCount: count, lastUsedAt: new Date() })
    .where(eq(reviewerCredentials.id, cred.id));

  return { credentialId: cred.credentialId, signCount: count };
}
