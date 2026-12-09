import { randomBytes as nodeRandomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, eq, inArray } from "drizzle-orm";
import { hashPassword, hashToken } from "../auth.js";
import { getDb } from "../db/client.js";
import {
  organizationDomains,
  organizationMembers,
  organizations,
  sessions,
  users,
} from "../db/schema.js";
import {
  OIDC_STATE_MAX_AGE_MS,
  OidcError,
  assertEmailVerifiedForJit,
  buildAuthorizationUrl,
  decodeOidcStateCookie,
  discover,
  emailDomainOf,
  exchangeCode,
  fetchJwks,
  findFirstVerifiedOrgForDomain,
  generateOpaqueValue,
  generatePkce,
  isConfigured,
  resolveNowMs,
  signOidcStateCookie,
  verifyIdToken,
  type DiscoveredEndpoints,
  type FetchFn,
  type OidcConfig,
  type OidcNow,
  type RandomBytesFn,
} from "../auth/oidc.js";

/**
 * Dev SSO routes (D1b): OIDC authorization-code + PKCE under
 * `/dev/v1/auth/oidc/*`, with JIT provisioning.
 *
 * Coordinator wiring (NOT done in this file):
 * - Register at app level: `registerDevOidcRoutes(instance, deps)` from
 *   inside the existing route plugin in src/index.ts, with env config
 *   `oidcConfigFromEnv(process.env)` (SSO_ISSUER_URL / SSO_CLIENT_ID /
 *   SSO_CLIENT_SECRET / SSO_REDIRECT_URI, optional
 *   SSO_REQUIRE_VERIFIED_EMAIL) and `databaseUrl` (or an explicit
 *   `userStore`).
 * - The @fastify/cookie plugin MUST already be registered at app level
 *   (`app.register(cookie)` in index.ts) so `reply.setCookie` /
 *   `req.cookies` exist. This register function deliberately does NOT
 *   register plugins (encapsulation): route files must not re-register
 *   app-level plugins. Reading cookies falls back to the raw `Cookie`
 *   header when the plugin is absent, but setting cookies requires the
 *   plugin (a fallback Set-Cookie serializer covers bare-Fastify tests).
 *
 * JIT provisioning (callback):
 * - Email comes from the verified id_token. Unless the deployment set
 *   `requireVerifiedEmail=false`, an unverified email claim is refused
 *   before any user/session/membership is created.
 * - Existing user (by email) is reused; otherwise a user is created
 *   with name claim (or email prefix) and a hash of random bytes as the
 *   (unusable) password — SSO-only account, no known credential.
 * - Org mapping: an org with a VERIFIED `organization_domains` row
 *   whose domain equals the email domain or is a parent of it (label-
 *   boundary suffix). When several orgs match, ONLY the first by
 *   organization createdAt receives a membership (role "readonly" —
 *   never owner/admin); later matches are ignored (no fan-out).
 * - When no verified domain matches, the user lands with NO membership
 *   and a valid session; POST /dev/v1/organizations (the /join flow)
 *   creates an org later.
 * - Session cookie mirrors src/auth.ts `createSession`: name
 *   `as_session`, HttpOnly, SameSite=Lax, Path=/, 30-day Max-Age,
 *   Secure when `secureCookies` (default: NODE_ENV=production).
 * - All errors are problem+json with generic details; no IdP payload,
 *   token, or internal error text is leaked.
 */

export const OIDC_STATE_COOKIE = "as_oidc_state";
const OIDC_COOKIE_PATH = "/dev/v1/auth/oidc";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // mirrors auth.ts SESSION_TTL_MS

export interface OidcUser {
  id: string;
  email: string;
  name: string;
}

export interface OidcVerifiedOrg {
  id: string;
  domain?: string;
  createdAt?: Date | string;
}

/** JIT writes are readonly-only by construction (type-level guard). */
export type OidcJitRole = "readonly";

export interface OidcUserStore {
  findUserByEmail(email: string): Promise<OidcUser | null>;
  createUser(input: { email: string; name: string; passwordHash: string }): Promise<OidcUser>;
  /**
   * First org (organization createdAt ascending) holding a VERIFIED
   * domain that equals `domain` or is a parent of it, else null.
   * Implementations must apply the label-boundary suffix rule (see
   * `domainMatchesVerifiedDomain` in auth/oidc.ts).
   */
  findVerifiedOrgByDomain(domain: string): Promise<OidcVerifiedOrg | null>;
  addMembership(orgId: string, userId: string, role: OidcJitRole): Promise<void>;
  /** Create a 30-day session row; resolves the plaintext cookie token. */
  createSession(userId: string): Promise<string>;
}

export interface DevOidcDeps {
  config?: OidcConfig;
  databaseUrl?: string;
  /** Injected store wins over the DB-Drizzle store built from databaseUrl. */
  userStore?: OidcUserStore;
  fetchFn?: FetchFn;
  now?: OidcNow;
  randomBytes?: RandomBytesFn;
  /** Default: NODE_ENV === "production" (mirrors auth.ts). */
  secureCookies?: boolean;
  /** Post-login redirect; must be a same-site path (default "/"). */
  successRedirect?: string;
  /** Overrides config.requireVerifiedEmail (default true). */
  requireVerifiedEmail?: boolean;
  fetchTimeoutMs?: number;
}

/* ------------------------- DB-backed user store ---------------------- */

export function createDbOidcUserStore(
  databaseUrl?: string,
  opts?: { now?: OidcNow; randomBytes?: RandomBytesFn },
): OidcUserStore {
  const randomBytesFn: RandomBytesFn = opts?.randomBytes ?? ((n) => nodeRandomBytes(n));
  const requireDb = () => {
    const db = getDb(databaseUrl);
    if (!db) throw new Error("oidc user store: database not configured");
    return db;
  };
  const findByEmail = async (email: string): Promise<OidcUser | null> => {
    const db = requireDb();
    const rows = await db
      .select({ id: users.id, email: users.email, name: users.name })
      .from(users)
      .where(eq(users.email, email.toLowerCase()))
      .limit(1);
    const row = rows[0];
    return row ? { id: row.id, email: row.email, name: row.name } : null;
  };

  return {
    findUserByEmail: findByEmail,

    async createUser(input) {
      const db = requireDb();
      const inserted = await db
        .insert(users)
        .values({
          email: input.email.toLowerCase(),
          name: input.name,
          passwordHash: input.passwordHash,
        })
        .onConflictDoNothing()
        .returning({ id: users.id, email: users.email, name: users.name });
      const row = inserted[0];
      if (row) return { id: row.id, email: row.email, name: row.name };
      // Lost a concurrent-create race on the unique email: reuse winner.
      const existing = await findByEmail(input.email);
      if (!existing) throw new Error("oidc user store: user creation failed");
      return existing;
    },

    async findVerifiedOrgByDomain(domain) {
      const db = requireDb();
      const normalized = domain.trim().toLowerCase().replace(/\.$/, "");
      const labels = normalized.split(".").filter(Boolean);
      if (labels.length < 2) return null;
      // Candidate verified domains: the domain itself and every parent
      // suffix with >= 2 labels (org domains are bare multi-label names).
      const suffixes: string[] = [];
      for (let i = 0; i <= labels.length - 2; i += 1) {
        suffixes.push(labels.slice(i).join("."));
      }
      const rows = await db
        .select({
          organizationId: organizations.id,
          domain: organizationDomains.domain,
          orgCreatedAt: organizations.createdAt,
        })
        .from(organizationDomains)
        .innerJoin(organizations, eq(organizationDomains.organizationId, organizations.id))
        .where(
          and(
            eq(organizationDomains.status, "verified"),
            eq(organizations.status, "active"),
            inArray(organizationDomains.domain, suffixes),
          ),
        )
        .orderBy(
          asc(organizations.createdAt),
          asc(organizationDomains.createdAt),
          asc(organizationDomains.id),
        );
      const match = findFirstVerifiedOrgForDomain(
        normalized,
        rows.map((r) => ({ id: r.organizationId, domain: r.domain, createdAt: r.orgCreatedAt })),
      );
      return match ? { id: match.id, domain: match.domain, createdAt: match.createdAt } : null;
    },

    async addMembership(orgId, userId, role) {
      if (role !== "readonly") {
        throw new Error("oidc JIT membership role must be readonly");
      }
      const db = requireDb();
      await db
        .insert(organizationMembers)
        .values({ organizationId: orgId, userId, role: "readonly" })
        .onConflictDoNothing();
    },

    async createSession(userId) {
      const db = requireDb();
      const token = Buffer.from(randomBytesFn(32)).toString("hex");
      const expiresAt = new Date(resolveNowMs(opts?.now) + SESSION_TTL_MS);
      await db.insert(sessions).values({ userId, tokenHash: hashToken(token), expiresAt });
      return token;
    },
  };
}

/* ------------------------------ helpers ------------------------------ */

function sendProblem(
  reply: FastifyReply,
  status: number,
  code: string,
  title: string,
  detail: string,
): FastifyReply {
  return reply.status(status).type("application/problem+json").send({
    type: `https://docs.agentstore.dev/problems/${code}`,
    title,
    status,
    code,
    detail,
    docsUrl: `https://docs.agentstore.dev/errors/${code}`,
  });
}

function readCookie(req: FastifyRequest, name: string): string | undefined {
  const cookies = (req as unknown as { cookies?: Record<string, string> }).cookies;
  const fromPlugin = cookies?.[name];
  if (typeof fromPlugin === "string" && fromPlugin) return fromPlugin;
  const header = req.headers.cookie ?? "";
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${name}=`)) {
      const raw = trimmed.slice(name.length + 1);
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return undefined;
}

interface CookieAttrs {
  path: string;
  httpOnly?: boolean;
  sameSite?: "lax";
  secure?: boolean;
  maxAge?: number;
  expires?: Date;
}

function serializeCookie(name: string, value: string, attrs: CookieAttrs): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${attrs.path}`];
  if (attrs.httpOnly) parts.push("HttpOnly");
  if (attrs.sameSite) parts.push(`SameSite=${attrs.sameSite === "lax" ? "Lax" : attrs.sameSite}`);
  if (attrs.maxAge !== undefined) parts.push(`Max-Age=${attrs.maxAge}`);
  if (attrs.expires) parts.push(`Expires=${attrs.expires.toUTCString()}`);
  if (attrs.secure) parts.push("Secure");
  return parts.join("; ");
}

function setCookieCompat(
  reply: FastifyReply,
  name: string,
  value: string,
  attrs: CookieAttrs,
  fallbackJar: string[],
): void {
  const setter = (
    reply as unknown as {
      setCookie?: (n: string, v: string, o: CookieAttrs) => unknown;
    }
  ).setCookie;
  if (typeof setter === "function") {
    setter.call(reply, name, value, attrs);
    return;
  }
  fallbackJar.push(serializeCookie(name, value, attrs));
}

function applyFallbackCookies(reply: FastifyReply, jar: string[]): void {
  if (jar.length === 0) return;
  reply.header("set-cookie", jar.length === 1 ? (jar[0] as string) : jar);
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function safeSuccessRedirect(value: string | undefined): string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/";
  if (/[\r\n\\]/.test(value)) return "/";
  return value.slice(0, 2048);
}

function logCallbackError(err: unknown): void {
  // Message only — never tokens, codes, cookies, or IdP payloads.
  console.error(
    JSON.stringify({ msg: "dev oidc handler error", error: String(err).slice(0, 200) }),
  );
}

/* ------------------------------- routes ------------------------------ */

export function registerDevOidcRoutes(app: FastifyInstance, deps: DevOidcDeps): void {
  const config = deps.config;
  const fetchFn: FetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const randomBytesFn: RandomBytesFn = deps.randomBytes ?? ((n) => nodeRandomBytes(n));
  const secureCookies = deps.secureCookies ?? process.env.NODE_ENV === "production";
  const requireVerifiedEmail = deps.requireVerifiedEmail ?? config?.requireVerifiedEmail ?? true;
  const store: OidcUserStore | null =
    deps.userStore ??
    (deps.databaseUrl
      ? createDbOidcUserStore(deps.databaseUrl, { now: deps.now, randomBytes: deps.randomBytes })
      : null);

  const configured = (): boolean => isConfigured(config);

  async function loadDiscovery(reply: FastifyReply): Promise<DiscoveredEndpoints | null> {
    try {
      return await discover(config as OidcConfig, fetchFn, {
        timeoutMs: deps.fetchTimeoutMs,
      });
    } catch (err) {
      if (err instanceof OidcError && err.code === "not_configured") {
        sendProblem(reply, 503, "not_configured", "SSO not configured", "Single sign-on is not configured.");
      } else {
        sendProblem(
          reply,
          502,
          "oidc_unavailable",
          "Single sign-on unavailable",
          "The identity provider could not be reached. Please try again later.",
        );
      }
      return null;
    }
  }

  app.get("/dev/v1/auth/oidc/login", async (_req, reply) => {
    if (!configured() || !config) {
      return sendProblem(reply, 503, "not_configured", "SSO not configured", "Single sign-on is not configured.");
    }
    if (!store) {
      return sendProblem(reply, 503, "not_configured", "SSO not configured", "Database is not configured.");
    }
    const endpoints = await loadDiscovery(reply);
    if (!endpoints) return;
    try {
      const state = generateOpaqueValue(randomBytesFn, 32);
      const nonce = generateOpaqueValue(randomBytesFn, 32);
      const pkce = generatePkce(randomBytesFn);
      const cookieValue = signOidcStateCookie(
        { state, nonce, verifier: pkce.codeVerifier, iat: resolveNowMs(deps.now) },
        config.clientSecret,
      );
      const url = buildAuthorizationUrl(config, {
        state,
        nonce,
        codeChallenge: pkce.codeChallenge,
        authorizationEndpoint: endpoints.authorizationEndpoint,
      });
      const jar: string[] = [];
      setCookieCompat(
        reply,
        OIDC_STATE_COOKIE,
        cookieValue,
        {
          httpOnly: true,
          sameSite: "lax",
          secure: secureCookies,
          path: OIDC_COOKIE_PATH,
          maxAge: OIDC_STATE_MAX_AGE_MS / 1000,
        },
        jar,
      );
      applyFallbackCookies(reply, jar);
      return reply.redirect(url);
    } catch (err) {
      logCallbackError(err);
      return sendProblem(reply, 500, "server_error", "Internal error", "Something went wrong. Please try again.");
    }
  });

  app.get("/dev/v1/auth/oidc/callback", async (req, reply) => {
    if (!configured() || !config) {
      return sendProblem(reply, 503, "not_configured", "SSO not configured", "Single sign-on is not configured.");
    }
    if (!store) {
      return sendProblem(reply, 503, "not_configured", "SSO not configured", "Database is not configured.");
    }

    const query = (req.query ?? {}) as Record<string, unknown>;
    if (typeof query.error === "string" && query.error) {
      return sendProblem(
        reply,
        400,
        "oidc_error",
        "Sign-in failed",
        "The identity provider did not complete sign-in. Please try again.",
      );
    }
    const code = typeof query.code === "string" ? query.code : "";
    const stateParam = typeof query.state === "string" ? query.state : "";
    if (!code || !stateParam) {
      return sendProblem(
        reply,
        400,
        "invalid_request",
        "Sign-in failed",
        "The sign-in response was incomplete. Please try signing in again.",
      );
    }

    const cookieValue = readCookie(req, OIDC_STATE_COOKIE);
    if (!cookieValue) {
      return sendProblem(
        reply,
        400,
        "invalid_state",
        "Sign-in failed",
        "Your sign-in session expired. Please try signing in again.",
      );
    }
    let statePayload;
    try {
      statePayload = decodeOidcStateCookie(cookieValue, config.clientSecret, { now: deps.now });
    } catch {
      return sendProblem(
        reply,
        400,
        "invalid_state",
        "Sign-in failed",
        "Your sign-in session expired. Please try signing in again.",
      );
    }
    if (!safeEqual(stateParam, statePayload.state)) {
      return sendProblem(
        reply,
        400,
        "invalid_state",
        "Sign-in failed",
        "Your sign-in session could not be verified. Please try signing in again.",
      );
    }

    const endpoints = await loadDiscovery(reply);
    if (!endpoints) return;

    let idToken: string;
    try {
      const tokens = await exchangeCode(
        config,
        { code, codeVerifier: statePayload.verifier, tokenEndpoint: endpoints.tokenEndpoint },
        fetchFn,
      );
      idToken = tokens.id_token;
    } catch {
      return sendProblem(
        reply,
        502,
        "oidc_exchange_failed",
        "Sign-in failed",
        "The identity provider could not be reached. Please try again later.",
      );
    }

    let jwks: unknown;
    try {
      jwks = await fetchJwks(endpoints.jwksUri, fetchFn, { timeoutMs: deps.fetchTimeoutMs });
    } catch {
      return sendProblem(
        reply,
        502,
        "oidc_unavailable",
        "Single sign-on unavailable",
        "The identity provider could not be reached. Please try again later.",
      );
    }

    let claims;
    try {
      claims = verifyIdToken(idToken, {
        issuer: config.issuerUrl,
        clientId: config.clientId,
        jwks,
        now: deps.now,
        expectedNonce: statePayload.nonce,
      });
    } catch (err) {
      const codeOut =
        err instanceof OidcError && err.code === "nonce_mismatch" ? "nonce_mismatch" : "invalid_id_token";
      return sendProblem(
        reply,
        400,
        codeOut,
        "Sign-in failed",
        "The identity provider returned an invalid sign-in response. Please try signing in again.",
      );
    }

    const email = claims.email?.trim().toLowerCase() ?? "";
    if (!email || !email.includes("@")) {
      return sendProblem(
        reply,
        400,
        "missing_email",
        "Sign-in failed",
        "The identity provider did not provide an email address. Please try signing in again.",
      );
    }
    try {
      assertEmailVerifiedForJit(claims, requireVerifiedEmail);
    } catch {
      return sendProblem(
        reply,
        400,
        "email_not_verified",
        "Email not verified",
        "Your identity provider did not confirm this email address. Verify it with your provider, then try signing in again.",
      );
    }

    try {
      let user = await store.findUserByEmail(email);
      if (!user) {
        const localPart = email.slice(0, email.indexOf("@")) || email;
        const name = (claims.name?.trim() || localPart).slice(0, 200);
        // SSO-only account: password hash of random bytes (no known
        // plaintext credential ever exists for this hash).
        const randomSecret = Buffer.from(randomBytesFn(32)).toString("base64url");
        user = await store.createUser({ email, name, passwordHash: hashPassword(randomSecret) });
      }

      // JIT org mapping: first verified-domain org only, readonly role.
      // No match => session issued with no membership (see header).
      const domain = emailDomainOf(email);
      if (domain) {
        const org = await store.findVerifiedOrgByDomain(domain);
        if (org) {
          await store.addMembership(org.id, user.id, "readonly");
        }
      }

      const sessionToken = await store.createSession(user.id);

      const jar: string[] = [];
      setCookieCompat(
        reply,
        "as_session",
        sessionToken,
        {
          httpOnly: true,
          sameSite: "lax",
          secure: secureCookies,
          path: "/",
          maxAge: SESSION_TTL_MS / 1000,
        },
        jar,
      );
      setCookieCompat(
        reply,
        OIDC_STATE_COOKIE,
        "",
        {
          httpOnly: true,
          sameSite: "lax",
          secure: secureCookies,
          path: OIDC_COOKIE_PATH,
          expires: new Date(0),
        },
        jar,
      );
      applyFallbackCookies(reply, jar);
      return reply.redirect(safeSuccessRedirect(deps.successRedirect));
    } catch (err) {
      logCallbackError(err);
      return sendProblem(reply, 500, "server_error", "Internal error", "Something went wrong. Please try again.");
    }
  });
}
