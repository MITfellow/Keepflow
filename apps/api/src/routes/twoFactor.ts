import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ProblemDetails } from "@agentstore/contracts";
import { requireAuth } from "../auth.js";
import {
  decryptSecret as vaultDecrypt,
  encryptSecret as vaultEncrypt,
} from "../gateway/vault.js";
import {
  generateRecoveryCodes,
  generateSecret,
  hashRecoveryCode,
  otpauthUrl,
  verifyRecoveryCode,
  verifyTotp,
} from "../auth/totp.js";

/**
 * Two-factor auth routes (developer portal, /dev/v1).
 *
 * Enrollment is mandatory before write roles activate (coordinator
 * wires that gate); step-up verification here returns a 10-minute
 * expiry the coordinator stamps onto the session.
 *
 * Contract notes for the coordinator:
 * - All errors raised by these handlers are RFC 9457 problem+json
 *   `{ type, title, status, detail, code, fields? }` (see
 *   ProblemDetailsSchema in @agentstore/contracts). Two exceptions are
 *   outside handler control: when auth uses `requireAuth(databaseUrl)`,
 *   its 401/503 bodies keep the legacy `{ error: { code, message } }`
 *   envelope used by every other route; and unexpected throws caught
 *   here are mapped to a generic problem 500 (no internals leaked).
 * - No Fastify response schemas are declared on these routes on
 *   purpose: Fastify would serialize problem bodies through the legacy
 *   error shape and strip problem fields. Bodies are Zod-validated in
 *   the handlers instead.
 * - `Idempotency-Key` is accepted but not required and currently
 *   ignored. Setup is safe to retry (regenerates the pending secret +
 *   codes); confirm/verify are replay-protected; recovery codes are
 *   single-use; disable is idempotent once nothing is enrolled.
 * - Recovery codes are returned ONLY by POST .../setup. The UI must
 *   show them once with an "I saved these" confirmation before calling
 *   POST .../confirm; the codes are never retrievable again.
 * - Secret at rest: by default the plaintext base32 secret is wrapped
 *   with the gateway vault envelope (AES-256-GCM, VAULT_MASTER_KEY)
 *   and only the envelope is handed to the store as
 *   `secretEncrypted`. A coordinator with its own encryption must
 *   inject `encryptSecret`/`decryptSecret` in deps — never store the
 *   plaintext secret. `consumeRecovery` must remove the hash
 *   atomically in the DB implementation (single-use under races).
 *   `lastUsedStep` must be persisted (via save/recordTotpStep) or
 *   replay protection degrades to the time window alone.
 */

export interface StoredTwoFactor {
  /** Vault envelope (or coordinator ciphertext) of the base32 secret. */
  secretEncrypted: string | null;
  /** SHA-256 hex hashes of recovery codes (never plaintext codes). */
  recoveryHashes: string[];
  /** ISO timestamp once enrollment is confirmed, else null. */
  verifiedAt: string | null;
  /** Time-step of the last accepted TOTP code (replay protection). */
  lastUsedStep?: number | null;
}

export interface TwoFactorStoreWrite {
  secretEncrypted: string | null;
  recoveryHashes: string[];
  verifiedAt: string | null;
  lastUsedStep: number | null;
}

/**
 * Minimal store the coordinator implements against the future
 * `user_totp` table (user_id PK, secret_encrypted, recovery_hashes,
 * verified_at, last_used_step). Satisfiable with a single-row upsert
 * for save() and an atomic array-remove for consumeRecovery().
 */
export interface TwoFactorStore {
  get(userId: string): Promise<StoredTwoFactor | null>;
  save(userId: string, data: TwoFactorStoreWrite): Promise<void>;
  /** Atomically remove one hash; resolves true iff it was present. */
  consumeRecovery(userId: string, hash: string): Promise<boolean>;
}

export interface TwoFactorDeps {
  /** Preferred: full store (see TwoFactorStore). */
  store?: TwoFactorStore;
  /**
   * Flat-callback alternative to `store` (all required ones must be
   * present together; `recordTotpStep`/`clearTwoFactor` optional but
   * needed for full replay protection / clean disable semantics).
   */
  getUserTwoFactor?: (userId: string) => Promise<StoredTwoFactor | null>;
  saveTotpSecret?: (userId: string, secretEncrypted: string | null) => Promise<void>;
  saveRecoveryHashes?: (userId: string, hashes: string[]) => Promise<void>;
  markVerified?: (userId: string, verifiedAtIso: string) => Promise<void>;
  recordTotpStep?: (userId: string, step: number) => Promise<void>;
  consumeRecoveryCode?: (userId: string, hash: string) => Promise<boolean>;
  clearTwoFactor?: (userId: string) => Promise<void>;

  /** Defaults to the gateway vault envelope encryption. */
  encryptSecret?: (plaintext: string) => string;
  decryptSecret?: (stored: string) => string;
  /** Injectable clock (tests + coordinator). */
  now?: () => Date;
  issuer?: string;
  /** TOTP acceptance window in steps (default 1). */
  totpWindow?: number;
  /**
   * Auth wiring, mirroring existing route files: pass either
   * `databaseUrl` (uses requireAuth exactly like other register*
   * functions) or a ready-made `authPreHandler`. If neither is given,
   * routes only check that an upstream preHandler set `req.authUser`.
   */
  databaseUrl?: string;
  authPreHandler?: ReturnType<typeof requireAuth>;
}

const TokenBodySchema = z.object({
  token: z.string().min(1).max(64),
});
const RecoveryBodySchema = z.object({
  code: z.string().min(1).max(128),
});
const DisableBodySchema = z.object({
  token: z.string().min(1).max(64).optional(),
  code: z.string().min(1).max(128).optional(),
});

const STEP_UP_MS = 10 * 60 * 1000;
const RECOVERY_CODE_COUNT = 10;

type AuthPreHandler = (req: FastifyRequest, reply: FastifyReply) => Promise<void> | void;

function problem(
  reply: FastifyReply,
  status: number,
  code: string,
  title: string,
  detail: string,
  fields?: ProblemDetails["fields"],
): FastifyReply {
  const body: ProblemDetails = {
    type: "about:blank",
    title,
    status,
    detail,
    code,
    ...(fields && fields.length > 0 ? { fields } : {}),
  };
  return reply.status(status).type("application/problem+json").send(body);
}

function validationProblem(
  reply: FastifyReply,
  title: string,
  detail: string,
  fields: ProblemDetails["fields"],
): FastifyReply {
  return problem(reply, 400, "validation_error", title, detail, fields);
}

function zodFields(error: z.ZodError): ProblemDetails["fields"] {
  return error.issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join(".") : "body",
    message: issue.message,
  }));
}

function writeFrom(
  stored: StoredTwoFactor,
  overrides: Partial<TwoFactorStoreWrite> = {},
): TwoFactorStoreWrite {
  return {
    secretEncrypted:
      "secretEncrypted" in overrides
        ? (overrides.secretEncrypted ?? null)
        : (stored.secretEncrypted ?? null),
    recoveryHashes: overrides.recoveryHashes ?? stored.recoveryHashes ?? [],
    verifiedAt:
      "verifiedAt" in overrides ? (overrides.verifiedAt ?? null) : (stored.verifiedAt ?? null),
    lastUsedStep:
      "lastUsedStep" in overrides
        ? (overrides.lastUsedStep ?? null)
        : (stored.lastUsedStep ?? null),
  };
}

export function registerTwoFactorRoutes(app: FastifyInstance, deps: TwoFactorDeps): void {
  if (!deps.store && !deps.getUserTwoFactor) {
    throw new Error(
      "registerTwoFactorRoutes requires deps.store (or deps.getUserTwoFactor) — see TwoFactorStore in routes/twoFactor.ts",
    );
  }
  const encrypt = deps.encryptSecret ?? vaultEncrypt;
  const decrypt = deps.decryptSecret ?? vaultDecrypt;
  const issuer = deps.issuer ?? "AgentStore";
  const windowSize = deps.totpWindow ?? 1;
  const now = (): Date => (deps.now ? deps.now() : new Date());

  const guard: AuthPreHandler | null =
    deps.authPreHandler ??
    (deps.databaseUrl !== undefined ? requireAuth(deps.databaseUrl) : null);
  const preHandler: AuthPreHandler =
    guard ??
    (async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
      if (!req.authUser?.id) {
        problem(reply, 401, "unauthorized", "Sign-in required", "Sign in to manage two-factor authentication.");
      }
    });

  const load = async (userId: string): Promise<StoredTwoFactor | null> => {
    if (deps.store) return deps.store.get(userId);
    if (deps.getUserTwoFactor) return deps.getUserTwoFactor(userId);
    throw new Error("TwoFactorDeps has no store.get/getUserTwoFactor");
  };

  const persist = async (userId: string, data: TwoFactorStoreWrite): Promise<void> => {
    if (deps.store) {
      await deps.store.save(userId, data);
      return;
    }
    if (!deps.saveTotpSecret || !deps.saveRecoveryHashes) {
      throw new Error(
        "Flat TwoFactorDeps require saveTotpSecret + saveRecoveryHashes (or provide deps.store)",
      );
    }
    await deps.saveTotpSecret(userId, data.secretEncrypted);
    await deps.saveRecoveryHashes(userId, data.recoveryHashes);
    if (data.verifiedAt) {
      await deps.markVerified?.(userId, data.verifiedAt);
    }
    if (data.lastUsedStep !== null) {
      await deps.recordTotpStep?.(userId, data.lastUsedStep);
    }
  };

  const persistStep = async (
    userId: string,
    stored: StoredTwoFactor,
    step: number,
  ): Promise<void> => {
    if (deps.store) {
      await deps.store.save(userId, writeFrom(stored, { lastUsedStep: step }));
      return;
    }
    if (deps.recordTotpStep) {
      await deps.recordTotpStep(userId, step);
      return;
    }
    await persist(userId, writeFrom(stored, { lastUsedStep: step }));
  };

  const consumeHash = async (
    userId: string,
    hash: string,
    stored: StoredTwoFactor,
  ): Promise<boolean> => {
    if (deps.store) return deps.store.consumeRecovery(userId, hash);
    if (deps.consumeRecoveryCode) return deps.consumeRecoveryCode(userId, hash);
    // Dev fallback (non-atomic): remove via a full save. Production
    // coordinators must provide an atomic consume (see TwoFactorStore).
    await persist(userId, writeFrom(stored, {
      recoveryHashes: stored.recoveryHashes.filter((h) => h !== hash),
    }));
    return true;
  };

  const clearAll = async (userId: string): Promise<void> => {
    const empty: TwoFactorStoreWrite = {
      secretEncrypted: null,
      recoveryHashes: [],
      verifiedAt: null,
      lastUsedStep: null,
    };
    if (deps.store) {
      await deps.store.save(userId, empty);
      return;
    }
    if (deps.clearTwoFactor) {
      await deps.clearTwoFactor(userId);
      return;
    }
    // Flat mode: saving a null secret + no hashes must also clear
    // verifiedAt in the coordinator implementation (or provide
    // clearTwoFactor) — markVerified has no "unverify" direction.
    await persist(userId, empty);
  };

  const userIdOr401 = (req: FastifyRequest, reply: FastifyReply): string | null => {
    const userId = req.authUser?.id;
    if (!userId) {
      problem(reply, 401, "unauthorized", "Sign-in required", "Sign in to manage two-factor authentication.");
      return null;
    }
    return userId;
  };

  const internalError = (reply: FastifyReply): FastifyReply =>
    problem(
      reply,
      500,
      "server_error",
      "Something went wrong",
      "Two-factor authentication could not be completed. Please try again.",
    );

  const decryptStored = (stored: StoredTwoFactor): string => {
    if (!stored.secretEncrypted) {
      throw new Error("two-factor secret missing");
    }
    return decrypt(stored.secretEncrypted);
  };

  const invalidTotp = (reply: FastifyReply): FastifyReply =>
    problem(
      reply,
      400,
      "invalid_totp",
      "Invalid authenticator code",
      "That code did not work. Check the code in your authenticator app and try again.",
    );

  const invalidRecovery = (reply: FastifyReply): FastifyReply =>
    problem(
      reply,
      400,
      "invalid_recovery_code",
      "Invalid recovery code",
      "That recovery code did not work. Each code can be used once.",
    );

  const stepUpExpiry = (): string => new Date(now().getTime() + STEP_UP_MS).toISOString();

  // POST /dev/v1/me/two-factor/setup — begin (or restart) enrollment.
  // Returns the secret + otpauth URL + the only copy of the recovery
  // codes. Enrollment is NOT verified until POST .../confirm succeeds.
  app.post("/dev/v1/me/two-factor/setup", { preHandler }, async (req, reply) => {
    const userId = userIdOr401(req, reply);
    if (!userId) return;
    try {
      const secret = generateSecret();
      const recoveryCodes = generateRecoveryCodes(RECOVERY_CODE_COUNT);
      await persist(userId, {
        secretEncrypted: encrypt(secret),
        recoveryHashes: recoveryCodes.map(hashRecoveryCode),
        verifiedAt: null,
        lastUsedStep: null,
      });
      const label = req.authUser?.email ?? userId;
      return reply.send({
        secret,
        otpauthUrl: otpauthUrl({ secret, label, issuer }),
        recoveryCodes,
      });
    } catch {
      return internalError(reply);
    }
  });

  // POST /dev/v1/me/two-factor/confirm { token } — finish enrollment.
  app.post("/dev/v1/me/two-factor/confirm", { preHandler }, async (req, reply) => {
    const userId = userIdOr401(req, reply);
    if (!userId) return;
    const parsed = TokenBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return validationProblem(reply, "Invalid code", "Enter the 6-digit code from your authenticator app.", zodFields(parsed.error));
    }
    try {
      const stored = await load(userId);
      if (!stored?.secretEncrypted) {
        return problem(
          reply,
          400,
          "two_factor_not_setup",
          "Two-factor not set up",
          "Start two-factor setup first, then confirm with a code from your authenticator app.",
        );
      }
      const result = verifyTotp(decryptStored(stored), parsed.data.token, {
        window: windowSize,
        timeMs: now().getTime(),
        lastUsedStep: stored.lastUsedStep ?? null,
      });
      if (!result.ok) return invalidTotp(reply);
      await persist(
        userId,
        writeFrom(stored, {
          verifiedAt: now().toISOString(),
          lastUsedStep: result.matchedStep,
        }),
      );
      return reply.send({ verified: true });
    } catch {
      return internalError(reply);
    }
  });

  // POST /dev/v1/me/two-factor/verify { token } — step-up check.
  // Coordinator stamps the session with the returned expiry.
  app.post("/dev/v1/me/two-factor/verify", { preHandler }, async (req, reply) => {
    const userId = userIdOr401(req, reply);
    if (!userId) return;
    const parsed = TokenBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return validationProblem(reply, "Invalid code", "Enter the 6-digit code from your authenticator app.", zodFields(parsed.error));
    }
    try {
      const stored = await load(userId);
      if (!stored?.secretEncrypted || !stored.verifiedAt) {
        return problem(
          reply,
          400,
          "two_factor_not_verified",
          "Two-factor not enabled",
          "Enable two-factor authentication before using step-up verification.",
        );
      }
      const result = verifyTotp(decryptStored(stored), parsed.data.token, {
        window: windowSize,
        timeMs: now().getTime(),
        lastUsedStep: stored.lastUsedStep ?? null,
      });
      if (!result.ok) return invalidTotp(reply);
      await persistStep(userId, stored, result.matchedStep);
      const expiresAt = stepUpExpiry();
      return reply.send({ ok: true, expiresAt, stepUpUntil: expiresAt });
    } catch {
      return internalError(reply);
    }
  });

  // POST /dev/v1/me/two-factor/recovery { code } — single-use step-up.
  app.post("/dev/v1/me/two-factor/recovery", { preHandler }, async (req, reply) => {
    const userId = userIdOr401(req, reply);
    if (!userId) return;
    const parsed = RecoveryBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return validationProblem(reply, "Invalid recovery code", "Enter one of your saved recovery codes.", zodFields(parsed.error));
    }
    try {
      const stored = await load(userId);
      if (!stored?.secretEncrypted || !stored.verifiedAt) {
        return problem(
          reply,
          400,
          "two_factor_not_verified",
          "Two-factor not enabled",
          "Enable two-factor authentication before using a recovery code.",
        );
      }
      const match = verifyRecoveryCode(stored.recoveryHashes, parsed.data.code);
      if (!match) return invalidRecovery(reply);
      const consumed = await consumeHash(userId, match.hash, stored);
      if (!consumed) {
        // Lost a race: another request consumed this code first.
        return problem(
          reply,
          409,
          "recovery_code_consumed",
          "Recovery code already used",
          "That recovery code was already used. Use a different saved code.",
        );
      }
      const expiresAt = stepUpExpiry();
      return reply.send({ ok: true, expiresAt, stepUpUntil: expiresAt });
    } catch {
      return internalError(reply);
    }
  });

  // DELETE /dev/v1/me/two-factor { token } | { code } — disable.
  // Requires a fresh valid TOTP (replay-checked) or an unused
  // recovery code. Idempotent when nothing is enrolled.
  app.delete("/dev/v1/me/two-factor", { preHandler }, async (req, reply) => {
    const userId = userIdOr401(req, reply);
    if (!userId) return;
    const parsed = DisableBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return validationProblem(reply, "Confirmation required", "Provide a current authenticator code or a recovery code to disable two-factor authentication.", zodFields(parsed.error));
    }
    if (!parsed.data.token && !parsed.data.code) {
      return validationProblem(reply, "Confirmation required", "Provide a current authenticator code or a recovery code to disable two-factor authentication.", [
        { path: "token", message: "Provide token or code." },
      ]);
    }
    try {
      const stored = await load(userId);
      if (!stored?.secretEncrypted && !stored?.verifiedAt) {
        return reply.send({ ok: true, disabled: true });
      }
      if (!stored?.secretEncrypted) {
        return problem(
          reply,
          400,
          "two_factor_not_setup",
          "Two-factor not set up",
          "Two-factor authentication is not set up for this account.",
        );
      }
      let authorized = false;
      if (parsed.data.token) {
        const result = verifyTotp(decryptStored(stored), parsed.data.token, {
          window: windowSize,
          timeMs: now().getTime(),
          lastUsedStep: stored.lastUsedStep ?? null,
        });
        authorized = result.ok;
        if (!authorized) return invalidTotp(reply);
      } else if (parsed.data.code) {
        const match = verifyRecoveryCode(stored.recoveryHashes, parsed.data.code);
        if (!match) return invalidRecovery(reply);
        authorized = await consumeHash(userId, match.hash, stored);
        if (!authorized) return invalidRecovery(reply);
      }
      await clearAll(userId);
      return reply.send({ ok: true, disabled: true });
    } catch {
      return internalError(reply);
    }
  });
}
