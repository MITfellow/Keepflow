import {
  createHmac,
  generateKeyPairSync,
  sign as cryptoSign,
} from "node:crypto";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { describe, expect, it } from "vitest";
import {
  assertEmailVerifiedForJit,
  buildAuthorizationUrl,
  decodeOidcStateCookie,
  discover,
  domainMatchesVerifiedDomain,
  emailDomainOf,
  exchangeCode,
  generatePkce,
  isConfigured,
  oidcConfigFromEnv,
  pkceChallenge,
  signOidcStateCookie,
  verifyIdToken,
  type FetchFn,
  type OidcConfig,
  findFirstVerifiedOrgForDomain,
} from "./oidc.js";
import {
  registerDevOidcRoutes,
  type OidcJitRole,
  type OidcUser,
  type OidcUserStore,
  type OidcVerifiedOrg,
} from "../routes/devOidc.js";

/**
 * D1b OIDC tests: core unit tests + route tests via Fastify inject with
 * a fake IdP (discovery/JWKS/token endpoints, real RSA keypair signed
 * in-test) and a fake user store. No live DB, no real network.
 */

const ISSUER = "https://idp.example.test";
const KID = "test-key-1";
const NOW_MS = Date.UTC(2026, 0, 1, 12, 0, 0);
const NOW_SEC = Math.floor(NOW_MS / 1000);

const CONFIG: OidcConfig = {
  issuerUrl: ISSUER,
  clientId: "agentstore-dev",
  clientSecret: "test-client-secret",
  redirectUri: "http://127.0.0.1:8080/dev/v1/auth/oidc/callback",
};

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const exportedJwk = publicKey.export({ format: "jwk" }) as unknown as Record<string, unknown>;
const PUBLIC_JWK: Record<string, unknown> = {
  ...exportedJwk,
  kid: KID,
  alg: "RS256",
  use: "sig",
};

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: CONFIG.clientId,
    sub: "subject-1",
    email: "ada@acme.test",
    email_verified: true,
    name: "Ada Lovelace",
    nonce: "nonce-1",
    iat: NOW_SEC - 10,
    exp: NOW_SEC + 600,
    ...overrides,
  };
}

function signToken(
  claims: Record<string, unknown>,
  headerOverrides: Record<string, unknown> = {},
): string {
  const header = { alg: "RS256", typ: "JWT", kid: KID, ...headerOverrides };
  const signingInput = `${b64urlJson(header)}.${b64urlJson(claims)}`;
  const signature = cryptoSign("RSA-SHA256", Buffer.from(signingInput, "utf8"), privateKey);
  return `${signingInput}.${signature.toString("base64url")}`;
}

function errorCode(fn: () => unknown): string {
  try {
    fn();
    return "__no_throw__";
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : "__no_code__";
  }
}

function verify(token: string, extra: Record<string, unknown> = {}) {
  return verifyIdToken(token, {
    issuer: ISSUER,
    clientId: CONFIG.clientId,
    jwks: { keys: [PUBLIC_JWK] },
    now: () => new Date(NOW_MS),
    ...extra,
  });
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/* ------------------------------ PKCE --------------------------------- */

describe("PKCE (RFC 7636)", () => {
  it("matches the RFC 7636 Appendix B known vector", () => {
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("rejects verifiers outside 43-128 unreserved characters", () => {
    expect(() => pkceChallenge("too-short")).toThrow();
    expect(() => pkceChallenge("a".repeat(129))).toThrow();
    expect(() => pkceChallenge(`${"a".repeat(42)}!`)).toThrow();
  });

  it("generates a 43-char verifier whose challenge matches (injected randomness)", () => {
    const pkce = generatePkce((size) => Buffer.alloc(size, 7));
    expect(pkce.codeVerifier).toHaveLength(43);
    expect(pkce.verifier).toBe(pkce.codeVerifier);
    expect(pkce.codeVerifier).toMatch(/^[A-Za-z0-9\-_]{43}$/);
    expect(pkce.codeChallenge).toBe(pkceChallenge(pkce.codeVerifier));
    expect(pkce.codeChallengeMethod).toBe("S256");
  });
});

/* --------------------------- config gating --------------------------- */

describe("isConfigured / oidcConfigFromEnv", () => {
  it("accepts https issuer and http loopback issuer; rejects public http", () => {
    expect(isConfigured(CONFIG)).toBe(true);
    expect(isConfigured({ ...CONFIG, issuerUrl: "http://127.0.0.1:9999" })).toBe(true);
    expect(isConfigured({ ...CONFIG, issuerUrl: "http://localhost:9999" })).toBe(true);
    expect(isConfigured({ ...CONFIG, issuerUrl: "http://idp.example.test" })).toBe(false);
    expect(isConfigured({ ...CONFIG, issuerUrl: "not a url" })).toBe(false);
  });

  it("requires every field", () => {
    expect(isConfigured(undefined)).toBe(false);
    expect(isConfigured(null)).toBe(false);
    expect(isConfigured({ ...CONFIG, clientSecret: "  " })).toBe(false);
    expect(isConfigured({ ...CONFIG, clientId: "" })).toBe(false);
    expect(isConfigured({ ...CONFIG, redirectUri: "" })).toBe(false);
  });

  it("reads SSO_* env names; missing secret -> undefined; verified-email flag parses", () => {
    const full = oidcConfigFromEnv({
      SSO_ISSUER_URL: ISSUER,
      SSO_CLIENT_ID: CONFIG.clientId,
      SSO_CLIENT_SECRET: CONFIG.clientSecret,
      SSO_REDIRECT_URI: CONFIG.redirectUri,
    });
    expect(full).toMatchObject({ issuerUrl: ISSUER, clientId: CONFIG.clientId });
    expect(full?.requireVerifiedEmail).toBe(true);

    const lax = oidcConfigFromEnv({
      SSO_ISSUER_URL: ISSUER,
      SSO_CLIENT_ID: CONFIG.clientId,
      SSO_CLIENT_SECRET: CONFIG.clientSecret,
      SSO_REDIRECT_URI: CONFIG.redirectUri,
      SSO_REQUIRE_VERIFIED_EMAIL: "false",
    });
    expect(lax?.requireVerifiedEmail).toBe(false);

    expect(
      oidcConfigFromEnv({
        SSO_ISSUER_URL: ISSUER,
        SSO_CLIENT_ID: CONFIG.clientId,
        SSO_REDIRECT_URI: CONFIG.redirectUri,
      }),
    ).toBeUndefined();
  });
});

/* ------------------------- authorization URL ------------------------- */

describe("buildAuthorizationUrl", () => {
  it("builds {issuer}/authorize with all required params", () => {
    const url = buildAuthorizationUrl(CONFIG, {
      state: "state-1",
      nonce: "nonce-1",
      codeChallenge: "challenge-1",
    });
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(`${ISSUER}/authorize`);
    expect(parsed.searchParams.get("response_type")).toBe("code");
    expect(parsed.searchParams.get("client_id")).toBe(CONFIG.clientId);
    expect(parsed.searchParams.get("redirect_uri")).toBe(CONFIG.redirectUri);
    expect(parsed.searchParams.get("scope")).toBe("openid email profile");
    expect(parsed.searchParams.get("state")).toBe("state-1");
    expect(parsed.searchParams.get("nonce")).toBe("nonce-1");
    expect(parsed.searchParams.get("code_challenge")).toBe("challenge-1");
    expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("uses a discovered authorization endpoint when provided", () => {
    const url = buildAuthorizationUrl(CONFIG, {
      state: "s",
      nonce: "n",
      codeChallenge: "c",
      authorizationEndpoint: "https://portal.example.test/oauth2/authorize",
    });
    expect(url.startsWith("https://portal.example.test/oauth2/authorize?")).toBe(true);
  });
});

/* ------------------------------ discovery ---------------------------- */

describe("discover", () => {
  const goodDoc = (overrides: Record<string, unknown> = {}) => ({
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    jwks_uri: `${ISSUER}/jwks.json`,
    ...overrides,
  });

  it("parses endpoints from the well-known document", async () => {
    const seen: string[] = [];
    const fetchFn: FetchFn = async (input) => {
      seen.push(String(input));
      return jsonResponse(goodDoc());
    };
    const endpoints = await discover(CONFIG, fetchFn);
    expect(seen).toEqual([`${ISSUER}/.well-known/openid-configuration`]);
    expect(endpoints).toEqual({
      authorizationEndpoint: `${ISSUER}/authorize`,
      tokenEndpoint: `${ISSUER}/token`,
      jwksUri: `${ISSUER}/jwks.json`,
    });
  });

  it("rejects an issuer mismatch and a plaintext public endpoint", async () => {
    const badIssuer: FetchFn = async () => jsonResponse(goodDoc({ issuer: "https://evil.example.test" }));
    await expect(discover(CONFIG, badIssuer)).rejects.toMatchObject({ code: "discovery_failed" });

    const badEndpoint: FetchFn = async () =>
      jsonResponse(goodDoc({ token_endpoint: "http://idp.example.test/token" }));
    await expect(discover(CONFIG, badEndpoint)).rejects.toMatchObject({ code: "discovery_failed" });
  });

  it("rejects missing endpoints and non-ok responses", async () => {
    const missing: FetchFn = async () => jsonResponse({ issuer: ISSUER });
    await expect(discover(CONFIG, missing)).rejects.toMatchObject({ code: "discovery_failed" });
    const notOk: FetchFn = async () => jsonResponse({ error: "nope" }, 500);
    await expect(discover(CONFIG, notOk)).rejects.toMatchObject({ code: "discovery_failed" });
  });
});

/* ---------------------------- token exchange ------------------------- */

describe("exchangeCode", () => {
  it("POSTs the authorization-code form (with PKCE verifier) to the token endpoint", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const fetchFn: FetchFn = async (input, init) => {
      seenUrl = String(input);
      seenInit = init;
      return jsonResponse({ id_token: "header.payload.sig", access_token: "access-1", token_type: "Bearer" });
    };
    const tokens = await exchangeCode(
      CONFIG,
      { code: "code-123", codeVerifier: "verifier-abc", tokenEndpoint: `${ISSUER}/token` },
      fetchFn,
    );
    expect(tokens).toMatchObject({ id_token: "header.payload.sig", access_token: "access-1" });
    expect(seenUrl).toBe(`${ISSUER}/token`);
    expect(seenInit?.method).toBe("POST");
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers["content-type"]).toContain("application/x-www-form-urlencoded");
    const body = new URLSearchParams(String(seenInit?.body ?? ""));
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("code-123");
    expect(body.get("redirect_uri")).toBe(CONFIG.redirectUri);
    expect(body.get("client_id")).toBe(CONFIG.clientId);
    expect(body.get("client_secret")).toBe(CONFIG.clientSecret);
    expect(body.get("code_verifier")).toBe("verifier-abc");
    expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
  });

  it("discovers the token endpoint when none is supplied", async () => {
    const fetchFn: FetchFn = async (input) => {
      const url = String(input);
      if (url.endsWith("/.well-known/openid-configuration")) {
        return jsonResponse({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          jwks_uri: `${ISSUER}/jwks.json`,
        });
      }
      return jsonResponse({ id_token: "h.p.s", access_token: "a" });
    };
    const tokens = await exchangeCode(CONFIG, { code: "c", codeVerifier: "v".repeat(43) }, fetchFn);
    expect(tokens.id_token).toBe("h.p.s");
  });

  it("fails generically on non-ok token responses (no body leakage)", async () => {
    const fetchFn: FetchFn = async () => jsonResponse({ error: "invalid_grant", detail: "secret internals" }, 400);
    await expect(
      exchangeCode(CONFIG, { code: "c", codeVerifier: "v".repeat(43), tokenEndpoint: `${ISSUER}/token` }, fetchFn),
    ).rejects.toMatchObject({ code: "token_exchange_failed" });
  });
});

/* ---------------------------- id_token verify ------------------------ */

describe("verifyIdToken", () => {
  it("accepts a valid RS256 token and returns normalized claims", () => {
    const claims = verify(signToken(validClaims()));
    expect(claims).toMatchObject({
      sub: "subject-1",
      email: "ada@acme.test",
      email_verified: true,
      name: "Ada Lovelace",
      nonce: "nonce-1",
    });
  });

  it("accepts an aud array containing the clientId and the `nonce` alias option", () => {
    const token = signToken(validClaims({ aud: ["other", CONFIG.clientId] }));
    expect(verify(token, { nonce: "nonce-1" }).sub).toBe("subject-1");
  });

  it("rejects a bad signature (tampered payload)", () => {
    const [headerSeg, , signatureSeg] = signToken(validClaims()).split(".") as [string, string, string];
    const tampered = `${headerSeg}.${b64urlJson(validClaims({ email: "mallory@acme.test" }))}.${signatureSeg}`;
    expect(errorCode(() => verify(tampered))).toBe("invalid_signature");
  });

  it("rejects expired tokens and future-nbf tokens", () => {
    expect(errorCode(() => verify(signToken(validClaims({ exp: NOW_SEC - 60 }))))).toBe("token_expired");
    expect(errorCode(() => verify(signToken(validClaims({ nbf: NOW_SEC + 600 }))))).toBe("token_not_yet_valid");
  });

  it("rejects wrong audience and wrong issuer", () => {
    expect(errorCode(() => verify(signToken(validClaims({ aud: "someone-else" }))))).toBe("invalid_audience");
    expect(errorCode(() => verify(signToken(validClaims({ aud: ["someone-else"] }))))).toBe("invalid_audience");
    expect(errorCode(() => verify(signToken(validClaims({ iss: "https://evil.example.test" }))))).toBe("invalid_issuer");
  });

  it("rejects alg=none and alg=HS256 explicitly", () => {
    const noneToken = `${b64urlJson({ alg: "none", typ: "JWT" })}.${b64urlJson(validClaims())}.AAAA`;
    expect(errorCode(() => verify(noneToken))).toBe("unsupported_alg");

    const hsInput = `${b64urlJson({ alg: "HS256", typ: "JWT", kid: KID })}.${b64urlJson(validClaims())}`;
    const hsSig = createHmac("sha256", "shared-secret").update(hsInput).digest("base64url");
    expect(errorCode(() => verify(`${hsInput}.${hsSig}`))).toBe("unsupported_alg");
  });

  it("rejects unknown kid and missing kid", () => {
    expect(errorCode(() => verify(signToken(validClaims(), { kid: "unknown-key" })))).toBe("unknown_kid");
    const noKid = `${b64urlJson({ alg: "RS256", typ: "JWT" })}.${b64urlJson(validClaims())}.AAAA`;
    expect(errorCode(() => verify(noKid))).toBe("unknown_kid");
  });

  it("rejects nonce mismatch when an expected nonce is supplied", () => {
    const token = signToken(validClaims({ nonce: "nonce-1" }));
    expect(errorCode(() => verify(token, { expectedNonce: "nonce-2" }))).toBe("nonce_mismatch");
    expect(verify(token, { expectedNonce: "nonce-1" }).nonce).toBe("nonce-1");
  });

  it("assertEmailVerifiedForJit gates unverified emails by default", () => {
    expect(() => assertEmailVerifiedForJit({ email_verified: true })).not.toThrow();
    expect(errorCode(() => assertEmailVerifiedForJit({ email_verified: false }))).toBe("email_not_verified");
    expect(() => assertEmailVerifiedForJit({ email_verified: false }, false)).not.toThrow();
  });
});

/* --------------------------- domain matching ------------------------- */

describe("domain exact-or-parent matching", () => {
  it("matches exact and parent domains on a label boundary only", () => {
    expect(domainMatchesVerifiedDomain("acme.test", "acme.test")).toBe(true);
    expect(domainMatchesVerifiedDomain("mail.acme.test", "acme.test")).toBe(true);
    expect(domainMatchesVerifiedDomain("deep.mail.acme.test", "acme.test")).toBe(true);
    expect(domainMatchesVerifiedDomain("evilacme.test", "acme.test")).toBe(false);
    expect(domainMatchesVerifiedDomain("acme.test", "mail.acme.test")).toBe(false);
    expect(domainMatchesVerifiedDomain("ACME.TEST", "acme.test")).toBe(true);
  });

  it("picks the first candidate in priority order, else null", () => {
    const candidates = [
      { id: "org-1", domain: "acme.test" },
      { id: "org-2", domain: "acme.test" },
    ];
    expect(findFirstVerifiedOrgForDomain("acme.test", candidates)?.id).toBe("org-1");
    expect(findFirstVerifiedOrgForDomain("other.test", candidates)).toBeNull();
  });

  it("extracts a normalized email domain", () => {
    expect(emailDomainOf("Ada@Mail.ACME.test")).toBe("mail.acme.test");
    expect(emailDomainOf("no-at-sign")).toBeNull();
    expect(emailDomainOf("a@localhost")).toBeNull();
  });
});

/* ------------------------- signed state cookie ----------------------- */

describe("signed OIDC state cookie", () => {
  const payload = { state: "state-1", nonce: "nonce-1", verifier: "v".repeat(43), iat: NOW_MS };

  it("roundtrips and rejects tampering", () => {
    const value = signOidcStateCookie(payload, CONFIG.clientSecret);
    expect(decodeOidcStateCookie(value, CONFIG.clientSecret, { now: () => new Date(NOW_MS) })).toEqual(payload);
    const tampered = `${value.slice(0, -3)}aaa`;
    expect(errorCode(() => decodeOidcStateCookie(tampered, CONFIG.clientSecret))).toBe("invalid_state");
    expect(errorCode(() => decodeOidcStateCookie(value, "wrong-secret"))).toBe("invalid_state");
  });

  it("rejects state older than 10 minutes", () => {
    const old = signOidcStateCookie({ ...payload, iat: NOW_MS - 11 * 60 * 1000 }, CONFIG.clientSecret);
    expect(errorCode(() => decodeOidcStateCookie(old, CONFIG.clientSecret, { now: NOW_MS }))).toBe("invalid_state");
  });
});

/* ------------------------------------------------------------------ */
/* Route tests: fake IdP + fake store over Fastify inject              */
/* ------------------------------------------------------------------ */

interface FakeIdpState {
  pendingNonce?: string;
  pendingEmail?: string;
  pendingEmailVerified?: boolean;
  pendingName?: string;
  lastTokenParams?: URLSearchParams;
}

function makeFakeIdp(state: FakeIdpState): FetchFn {
  return async (input, init) => {
    const url = String(input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return jsonResponse({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/jwks.json`,
      });
    }
    if (url.endsWith("/jwks.json")) {
      return jsonResponse({ keys: [PUBLIC_JWK] });
    }
    if (url.endsWith("/token") && (init?.method ?? "GET") === "POST") {
      const params = new URLSearchParams(String(init?.body ?? ""));
      state.lastTokenParams = params;
      const claims = validClaims({
        nonce: state.pendingNonce ?? "nonce-1",
        email: state.pendingEmail ?? "ada@acme.test",
        email_verified: state.pendingEmailVerified ?? true,
        ...(state.pendingName !== undefined ? { name: state.pendingName } : {}),
      });
      return jsonResponse({
        id_token: signToken(claims),
        access_token: "fake-access-token",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    return jsonResponse({ error: "not_found" }, 404);
  };
}

class FakeStore implements OidcUserStore {
  usersByEmail = new Map<string, OidcUser>();
  created: Array<{ email: string; name: string; passwordHash: string }> = [];
  memberships: Array<{ orgId: string; userId: string; role: OidcJitRole }> = [];
  sessions: Array<{ userId: string; token: string }> = [];
  private userSeq = 0;
  private sessionSeq = 0;

  constructor(
    private orgs: Array<{ id: string; domain: string; createdAt: Date }> = [],
  ) {}

  seedUser(email: string, name: string, id: string): OidcUser {
    const user = { id, email: email.toLowerCase(), name };
    this.usersByEmail.set(user.email, user);
    return user;
  }

  async findUserByEmail(email: string): Promise<OidcUser | null> {
    return this.usersByEmail.get(email.toLowerCase()) ?? null;
  }

  async createUser(input: { email: string; name: string; passwordHash: string }): Promise<OidcUser> {
    this.created.push(input);
    this.userSeq += 1;
    const user = { id: `user-${this.userSeq}`, email: input.email.toLowerCase(), name: input.name };
    this.usersByEmail.set(user.email, user);
    return user;
  }

  async findVerifiedOrgByDomain(domain: string): Promise<OidcVerifiedOrg | null> {
    const sorted = [...this.orgs].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return findFirstVerifiedOrgForDomain(domain, sorted);
  }

  async addMembership(orgId: string, userId: string, role: OidcJitRole): Promise<void> {
    if (!this.memberships.some((m) => m.orgId === orgId && m.userId === userId)) {
      this.memberships.push({ orgId, userId, role });
    }
  }

  async createSession(userId: string): Promise<string> {
    this.sessionSeq += 1;
    const token = `fake-session-${this.sessionSeq}-${userId}`;
    this.sessions.push({ userId, token });
    return token;
  }
}

interface TestApp {
  app: ReturnType<typeof Fastify>;
  store: FakeStore;
  idp: FakeIdpState;
}

async function buildTestApp(opts: {
  orgs?: Array<{ id: string; domain: string; createdAt: Date }>;
  configured?: boolean;
  requireVerifiedEmail?: boolean;
}): Promise<TestApp> {
  const app = Fastify();
  await app.register(cookie);
  const store = new FakeStore(opts.orgs ?? []);
  const idp: FakeIdpState = {};
  registerDevOidcRoutes(app, {
    config: opts.configured === false ? undefined : CONFIG,
    userStore: store,
    fetchFn: makeFakeIdp(idp),
    now: () => new Date(NOW_MS),
    secureCookies: false,
    ...(opts.requireVerifiedEmail !== undefined
      ? { requireVerifiedEmail: opts.requireVerifiedEmail }
      : {}),
  });
  await app.ready();
  return { app, store, idp };
}

function setCookieList(headers: Record<string, unknown>): string[] {
  const raw = headers["set-cookie"];
  if (Array.isArray(raw)) return raw.map(String);
  return raw === undefined ? [] : [String(raw)];
}

function cookiePair(headers: Record<string, unknown>, name: string): string {
  const found = setCookieList(headers).find((c) => c.startsWith(`${name}=`));
  if (!found) throw new Error(`missing ${name} cookie`);
  return found.split(";")[0] as string;
}

async function loginOnly(app: TestApp["app"]) {
  const login = await app.inject({ method: "GET", url: "/dev/v1/auth/oidc/login" });
  expect(login.statusCode).toBe(302);
  const location = new URL(String(login.headers.location ?? ""));
  const state = location.searchParams.get("state") ?? "";
  const nonce = location.searchParams.get("nonce") ?? "";
  return { login, location, state, nonce };
}

async function fullFlow(app: TestApp["app"], idp: FakeIdpState) {
  const { login, location, state, nonce } = await loginOnly(app);
  idp.pendingNonce = nonce;
  const cookie = cookiePair(login.headers as Record<string, unknown>, "as_oidc_state");
  const callback = await app.inject({
    method: "GET",
    url: `/dev/v1/auth/oidc/callback?code=auth-code-123&state=${encodeURIComponent(state)}`,
    headers: { cookie },
  });
  return { login, location, state, nonce, callback };
}

describe("devOidc routes", () => {
  it("login -> 503 problem+json when SSO is not configured", async () => {
    const { app } = await buildTestApp({ configured: false });
    try {
      const res = await app.inject({ method: "GET", url: "/dev/v1/auth/oidc/login" });
      expect(res.statusCode).toBe(503);
      expect(res.headers["content-type"]).toContain("application/problem+json");
      expect(res.json()).toMatchObject({ code: "not_configured", title: "SSO not configured", status: 503 });
    } finally {
      await app.close();
    }
  });

  it("login -> 503 not_configured when SSO is configured but the DB/store is absent", async () => {
    const app = Fastify();
    await app.register(cookie);
    registerDevOidcRoutes(app, {
      config: CONFIG,
      fetchFn: makeFakeIdp({}),
      now: () => new Date(NOW_MS),
      secureCookies: false,
    });
    await app.ready();
    try {
      const res = await app.inject({ method: "GET", url: "/dev/v1/auth/oidc/login" });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: "not_configured", title: "SSO not configured", status: 503 });
    } finally {
      await app.close();
    }
  });

  it("login redirects to the IdP authorize URL and sets a signed HttpOnly state cookie", async () => {
    const { app } = await buildTestApp({});
    try {
      const { login, location } = await loginOnly(app);
      expect(location.origin + location.pathname).toBe(`${ISSUER}/authorize`);
      expect(location.searchParams.get("response_type")).toBe("code");
      expect(location.searchParams.get("client_id")).toBe(CONFIG.clientId);
      expect(location.searchParams.get("redirect_uri")).toBe(CONFIG.redirectUri);
      expect(location.searchParams.get("scope")).toBe("openid email profile");
      expect(location.searchParams.get("code_challenge_method")).toBe("S256");
      expect(location.searchParams.get("state")).toBeTruthy();
      expect(location.searchParams.get("nonce")).toBeTruthy();
      expect(location.searchParams.get("code_challenge")).toBeTruthy();
      const stateCookie = setCookieList(login.headers as Record<string, unknown>).find((c) =>
        c.startsWith("as_oidc_state="),
      );
      expect(stateCookie).toContain("HttpOnly");
      expect(stateCookie).toContain("SameSite=Lax");
    } finally {
      await app.close();
    }
  });

  it("full flow: JIT user + readonly membership (never owner) + session cookie", async () => {
    const t = await buildTestApp({
      orgs: [{ id: "org-acme", domain: "acme.test", createdAt: new Date(Date.UTC(2026, 0, 1)) }],
    });
    try {
      const { callback, location } = await fullFlow(t.app, t.idp);
      expect(callback.statusCode).toBe(302);
      expect(callback.headers.location).toBe("/");

      // Token exchange carried the PKCE verifier matching the challenge.
      const params = t.idp.lastTokenParams;
      expect(params?.get("grant_type")).toBe("authorization_code");
      expect(params?.get("code")).toBe("auth-code-123");
      const verifier = params?.get("code_verifier") ?? "";
      expect(verifier).toHaveLength(43);
      expect(pkceChallenge(verifier)).toBe(location.searchParams.get("code_challenge"));

      // JIT user created from claims; password is a scrypt hash of random bytes.
      expect(t.store.created).toHaveLength(1);
      expect(t.store.created[0]).toMatchObject({ email: "ada@acme.test", name: "Ada Lovelace" });
      expect(t.store.created[0]?.passwordHash).toMatch(/^scrypt\$/);

      // Membership: exactly one, readonly — never owner/admin.
      expect(t.store.memberships).toHaveLength(1);
      expect(t.store.memberships[0]).toMatchObject({ orgId: "org-acme", role: "readonly" });
      expect(t.store.memberships.map((m) => m.role)).not.toContain("owner");
      expect(t.store.memberships.map((m) => m.role)).not.toContain("admin");

      // Session issued; cookie mirrors auth.ts attributes.
      expect(t.store.sessions).toHaveLength(1);
      const sessionCookie = setCookieList(callback.headers as Record<string, unknown>).find((c) =>
        c.startsWith("as_session="),
      );
      expect(sessionCookie).toContain(t.store.sessions[0]?.token ?? "");
      expect(sessionCookie).toContain("HttpOnly");
      expect(sessionCookie).toContain("SameSite=Lax");
      expect(sessionCookie).toContain("Path=/");
      expect(sessionCookie).toContain("Max-Age=2592000");
    } finally {
      await t.app.close();
    }
  });

  it("parent verified domain matches a subdomain email", async () => {
    const t = await buildTestApp({
      orgs: [{ id: "org-acme", domain: "acme.test", createdAt: new Date(Date.UTC(2026, 0, 1)) }],
    });
    t.idp.pendingEmail = "ada@mail.acme.test";
    try {
      const { callback } = await fullFlow(t.app, t.idp);
      expect(callback.statusCode).toBe(302);
      expect(t.store.memberships).toEqual([
        { orgId: "org-acme", userId: t.store.sessions[0]?.userId ?? "", role: "readonly" },
      ]);
    } finally {
      await t.app.close();
    }
  });

  it("multiple matching orgs -> first by createdAt only (no fan-out)", async () => {
    const t = await buildTestApp({
      orgs: [
        { id: "org-second", domain: "acme.test", createdAt: new Date(Date.UTC(2026, 5, 1)) },
        { id: "org-first", domain: "acme.test", createdAt: new Date(Date.UTC(2026, 0, 1)) },
      ],
    });
    try {
      const { callback } = await fullFlow(t.app, t.idp);
      expect(callback.statusCode).toBe(302);
      expect(t.store.memberships).toHaveLength(1);
      expect(t.store.memberships[0]?.orgId).toBe("org-first");
    } finally {
      await t.app.close();
    }
  });

  it("unknown domain -> session issued but NO membership", async () => {
    const t = await buildTestApp({
      orgs: [{ id: "org-acme", domain: "acme.test", createdAt: new Date(Date.UTC(2026, 0, 1)) }],
    });
    t.idp.pendingEmail = "bob@stranger.example";
    t.idp.pendingName = "Bob Stranger";
    try {
      const { callback } = await fullFlow(t.app, t.idp);
      expect(callback.statusCode).toBe(302);
      expect(t.store.sessions).toHaveLength(1);
      expect(t.store.memberships).toHaveLength(0);
      expect(t.store.created[0]).toMatchObject({ email: "bob@stranger.example", name: "Bob Stranger" });
    } finally {
      await t.app.close();
    }
  });

  it("unverified email claim is rejected when requireVerifiedEmail is on (no user/session)", async () => {
    const t = await buildTestApp({
      orgs: [{ id: "org-acme", domain: "acme.test", createdAt: new Date(Date.UTC(2026, 0, 1)) }],
    });
    t.idp.pendingEmailVerified = false;
    try {
      const { callback } = await fullFlow(t.app, t.idp);
      expect(callback.statusCode).toBe(400);
      expect(callback.headers["content-type"]).toContain("application/problem+json");
      expect(callback.json()).toMatchObject({ code: "email_not_verified", status: 400 });
      expect(t.store.created).toHaveLength(0);
      expect(t.store.sessions).toHaveLength(0);
      expect(t.store.memberships).toHaveLength(0);
    } finally {
      await t.app.close();
    }
  });

  it("existing user by email is reused (no duplicate create)", async () => {
    const t = await buildTestApp({
      orgs: [{ id: "org-acme", domain: "acme.test", createdAt: new Date(Date.UTC(2026, 0, 1)) }],
    });
    t.store.seedUser("ada@acme.test", "Ada Existing", "user-existing");
    try {
      const { callback } = await fullFlow(t.app, t.idp);
      expect(callback.statusCode).toBe(302);
      expect(t.store.created).toHaveLength(0);
      expect(t.store.sessions[0]?.userId).toBe("user-existing");
      expect(t.store.memberships[0]).toMatchObject({ userId: "user-existing", role: "readonly" });
    } finally {
      await t.app.close();
    }
  });

  it("callback rejects a mismatched state param", async () => {
    const t = await buildTestApp({});
    try {
      const { login } = await loginOnly(t.app);
      const cookie = cookiePair(login.headers as Record<string, unknown>, "as_oidc_state");
      const res = await t.app.inject({
        method: "GET",
        url: "/dev/v1/auth/oidc/callback?code=auth-code-123&state=wrong-state",
        headers: { cookie },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "invalid_state", status: 400 });
      expect(t.store.sessions).toHaveLength(0);
    } finally {
      await t.app.close();
    }
  });

  it("callback rejects a tampered state cookie", async () => {
    const t = await buildTestApp({});
    try {
      const { state } = await loginOnly(t.app);
      const res = await t.app.inject({
        method: "GET",
        url: `/dev/v1/auth/oidc/callback?code=auth-code-123&state=${encodeURIComponent(state)}`,
        headers: { cookie: "as_oidc_state=garbage.garbage" },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "invalid_state", status: 400 });
      expect(t.store.sessions).toHaveLength(0);
    } finally {
      await t.app.close();
    }
  });
});
