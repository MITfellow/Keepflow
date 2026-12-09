import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes as nodeRandomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
  type JsonWebKey,
} from "node:crypto";

/**
 * OIDC authorization-code + PKCE client core (D1b SSO).
 *
 * Pure-ish: network (`fetchFn`), clock (`now`) and randomness
 * (`randomBytes`) are injected so unit/route tests run with fakes and
 * never touch a real IdP or the network. Only `node:crypto` and the
 * global `fetch` shape are used — no new dependencies.
 *
 * Coordinator env wiring (see routes/devOidc.ts):
 *   SSO_ISSUER_URL, SSO_CLIENT_ID, SSO_CLIENT_SECRET, SSO_REDIRECT_URI
 *   SSO_REQUIRE_VERIFIED_EMAIL (optional, default true; "false" disables)
 *
 * Nyquist rule: an `email` claim is NEVER trusted for JIT provisioning
 * unless `email_verified` is true (or the explicit
 * `requireVerifiedEmail=false` opt-out is configured). See
 * `assertEmailVerifiedForJit`.
 */

export interface OidcConfig {
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /**
   * When true (default), JIT provisioning requires the IdP to assert
   * `email_verified=true`. Set false only for a trusted IdP that omits
   * the claim but whose authenticated email is authoritative.
   */
  requireVerifiedEmail?: boolean;
}

export const SSO_ENV_VARS = {
  issuerUrl: "SSO_ISSUER_URL",
  clientId: "SSO_CLIENT_ID",
  clientSecret: "SSO_CLIENT_SECRET",
  redirectUri: "SSO_REDIRECT_URI",
  requireVerifiedEmail: "SSO_REQUIRE_VERIFIED_EMAIL",
} as const;

export type FetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** Clock input accepted everywhere a `now` option is taken. */
export type OidcNow = Date | number | (() => Date | number);

export type RandomBytesFn = (size: number) => Buffer | Uint8Array;

/** Error with a stable machine code; messages never carry tokens/secrets. */
export class OidcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "OidcError";
    this.code = code;
  }
}

const defaultFetch: FetchFn = (input, init) => fetch(input, init);
const defaultRandomBytes: RandomBytesFn = (size) => nodeRandomBytes(size);

/** Resolve an injected clock to epoch milliseconds. */
export function resolveNowMs(now?: OidcNow): number {
  if (now === undefined) return Date.now();
  if (typeof now === "function") return resolveNowMs(now());
  if (now instanceof Date) return now.getTime();
  // Numbers below 1e10 are epoch *seconds* (2026 ~1.8e9); above are ms
  // (2026 ~1.8e12). This makes both test-clock conventions work.
  return now < 10_000_000_000 ? now * 1000 : now;
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

/** https anywhere, or http only to a loopback host (local test IdPs). */
function isAllowedUrl(url: URL): boolean {
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && isLoopbackHostname(url.hostname);
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** Trim trailing slashes so `iss` comparison is exact-but-slash-insensitive. */
export function normalizeIssuerUrl(issuerUrl: string): string {
  const trimmed = issuerUrl.trim();
  const url = parseUrl(trimmed);
  if (!url) return trimmed.replace(/\/+$/, "");
  return url.href.replace(/\/+$/, "");
}

export function isConfigured(config: Partial<OidcConfig> | null | undefined): boolean {
  if (!config) return false;
  const issuerUrl = config.issuerUrl?.trim() ?? "";
  const clientId = config.clientId?.trim() ?? "";
  const clientSecret = config.clientSecret?.trim() ?? "";
  const redirectUri = config.redirectUri?.trim() ?? "";
  if (!issuerUrl || !clientId || !clientSecret || !redirectUri) return false;
  const issuer = parseUrl(issuerUrl);
  if (!issuer || !isAllowedUrl(issuer)) return false;
  const redirect = parseUrl(redirectUri);
  if (!redirect || (redirect.protocol !== "https:" && redirect.protocol !== "http:")) {
    return false;
  }
  if (redirect.username || redirect.password) return false;
  return true;
}

/** Alias with a less generic name for route/coordinator call sites. */
export function isOidcConfigured(config: Partial<OidcConfig> | null | undefined): boolean {
  return isConfigured(config);
}

/**
 * Build an OidcConfig from env (SSO_* names above). Returns undefined
 * when any required value is missing/invalid — callers then report
 * `not_configured` instead of attempting a half-configured flow.
 */
export function oidcConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OidcConfig | undefined {
  const rawRequire = (env[SSO_ENV_VARS.requireVerifiedEmail] ?? "").trim().toLowerCase();
  const config: OidcConfig = {
    issuerUrl: env[SSO_ENV_VARS.issuerUrl]?.trim() ?? "",
    clientId: env[SSO_ENV_VARS.clientId]?.trim() ?? "",
    clientSecret: env[SSO_ENV_VARS.clientSecret]?.trim() ?? "",
    redirectUri: env[SSO_ENV_VARS.redirectUri]?.trim() ?? "",
    requireVerifiedEmail: !(rawRequire === "false" || rawRequire === "0" || rawRequire === "no"),
  };
  return isConfigured(config) ? config : undefined;
}

export function normalizeBase64Url(input: string): string {
  return input.replace(/-/g, "+").replace(/_/g, "/");
}

/* ------------------------------- PKCE -------------------------------- */

const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

export function pkceChallenge(verifier: string): string {
  if (!PKCE_VERIFIER_RE.test(verifier)) {
    throw new OidcError(
      "invalid_pkce_verifier",
      "PKCE code verifier must be 43-128 unreserved characters.",
    );
  }
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

export interface GeneratedPkce {
  codeVerifier: string;
  /** Alias for codeVerifier (challenge's input name in RFC 7636). */
  verifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
}

/** 32 random bytes -> 43-char base64url verifier (RFC 7636 §4.1). */
export function generatePkce(randomBytesFn: RandomBytesFn = defaultRandomBytes): GeneratedPkce {
  const verifier = Buffer.from(randomBytesFn(32)).toString("base64url");
  return {
    codeVerifier: verifier,
    verifier,
    codeChallenge: pkceChallenge(verifier),
    codeChallengeMethod: "S256",
  };
}

/** Opaque base64url value (state / nonce) from injected randomness. */
export function generateOpaqueValue(
  randomBytesFn: RandomBytesFn = defaultRandomBytes,
  size = 32,
): string {
  return Buffer.from(randomBytesFn(size)).toString("base64url");
}

/* ------------------------- authorization URL ------------------------- */

export interface BuildAuthorizationUrlOptions {
  state: string;
  nonce: string;
  codeChallenge: string;
  /** Discovered endpoint; defaults to `{issuer}/authorize`. */
  authorizationEndpoint?: string;
  scope?: string;
}

export function buildAuthorizationUrl(
  config: OidcConfig,
  options: BuildAuthorizationUrlOptions,
): string {
  if (!options.state || !options.nonce || !options.codeChallenge) {
    throw new OidcError(
      "invalid_request",
      "Authorization URL requires state, nonce and code_challenge.",
    );
  }
  const endpoint =
    options.authorizationEndpoint?.trim() || `${normalizeIssuerUrl(config.issuerUrl)}/authorize`;
  const scope = options.scope?.trim() || "openid email profile";
  const params: Array<[string, string]> = [
    ["response_type", "code"],
    ["client_id", config.clientId],
    ["redirect_uri", config.redirectUri],
    ["scope", scope],
    ["state", options.state],
    ["nonce", options.nonce],
    ["code_challenge", options.codeChallenge],
    ["code_challenge_method", "S256"],
  ];
  const query = params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  return `${endpoint}?${query}`;
}

/* ------------------------------ discovery ---------------------------- */

export interface DiscoveredEndpoints {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
}

export interface OidcFetchOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 10_000;

function fetchSignal(options?: OidcFetchOptions): AbortSignal {
  if (options?.signal) return options.signal;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // AbortSignal.timeout exists on supported Node runtimes; tests inject
  // fakes that simply ignore the signal.
  return AbortSignal.timeout(timeoutMs);
}

function assertAllowedEndpoint(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new OidcError("discovery_failed", "Identity provider discovery is incomplete.");
  }
  const url = parseUrl(value.trim());
  // "Same-origin-ish": endpoints must be https (or http to loopback for
  // test IdPs) with no embedded credentials. Any https IdP origin is
  // accepted (providers legitimately split hosts); plaintext http to a
  // public host is not.
  if (!url || !isAllowedUrl(url)) {
    throw new OidcError("discovery_failed", `Identity provider ${field} is not trusted.`);
  }
  return value.trim();
}

export async function discover(
  config: OidcConfig,
  fetchFn: FetchFn = defaultFetch,
  options?: OidcFetchOptions,
): Promise<DiscoveredEndpoints> {
  if (!isConfigured(config)) {
    throw new OidcError("not_configured", "Single sign-on is not configured.");
  }
  const issuer = normalizeIssuerUrl(config.issuerUrl);
  const url = `${issuer}/.well-known/openid-configuration`;
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: fetchSignal(options),
    });
  } catch {
    throw new OidcError("discovery_failed", "Identity provider discovery failed.");
  }
  if (!res.ok) {
    throw new OidcError("discovery_failed", "Identity provider discovery failed.");
  }
  let doc: unknown;
  try {
    doc = await res.json();
  } catch {
    throw new OidcError("discovery_failed", "Identity provider discovery failed.");
  }
  if (!doc || typeof doc !== "object") {
    throw new OidcError("discovery_failed", "Identity provider discovery failed.");
  }
  const record = doc as Record<string, unknown>;
  if (typeof record.issuer === "string" && record.issuer.trim()) {
    if (normalizeIssuerUrl(record.issuer) !== issuer) {
      throw new OidcError("discovery_failed", "Identity provider discovery failed.");
    }
  }
  return {
    authorizationEndpoint: assertAllowedEndpoint(
      record.authorization_endpoint,
      "authorization_endpoint",
    ),
    tokenEndpoint: assertAllowedEndpoint(record.token_endpoint, "token_endpoint"),
    jwksUri: assertAllowedEndpoint(record.jwks_uri, "jwks_uri"),
  };
}

/** Fetch a JWKS document ({keys:[...]} or a bare array) from `jwksUri`. */
export async function fetchJwks(
  jwksUri: string,
  fetchFn: FetchFn = defaultFetch,
  options?: OidcFetchOptions,
): Promise<unknown> {
  assertAllowedEndpoint(jwksUri, "jwks_uri");
  let res: Response;
  try {
    res = await fetchFn(jwksUri, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: fetchSignal(options),
    });
  } catch {
    throw new OidcError("jwks_failed", "Could not load identity provider keys.");
  }
  if (!res.ok) {
    throw new OidcError("jwks_failed", "Could not load identity provider keys.");
  }
  try {
    return (await res.json()) as unknown;
  } catch {
    throw new OidcError("jwks_failed", "Could not load identity provider keys.");
  }
}

/* ---------------------------- token exchange ------------------------- */

export interface TokenResponse {
  id_token: string;
  access_token?: string;
  token_type?: string;
  expires_in?: number;
}

export interface ExchangeCodeParams {
  code: string;
  codeVerifier: string;
  /** Discovered token endpoint; when omitted, discovery runs first. */
  tokenEndpoint?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function exchangeCode(
  config: OidcConfig,
  params: ExchangeCodeParams,
  fetchFn: FetchFn = defaultFetch,
): Promise<TokenResponse> {
  if (!isConfigured(config)) {
    throw new OidcError("not_configured", "Single sign-on is not configured.");
  }
  if (!params.code || !params.codeVerifier) {
    throw new OidcError("invalid_request", "Authorization code exchange requires code and verifier.");
  }
  const tokenEndpoint =
    params.tokenEndpoint?.trim() ||
    (await discover(config, fetchFn, { timeoutMs: params.timeoutMs, signal: params.signal }))
      .tokenEndpoint;
  assertAllowedEndpoint(tokenEndpoint, "token_endpoint");

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: config.redirectUri,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code_verifier: params.codeVerifier,
  });

  let res: Response;
  try {
    res = await fetchFn(tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: body.toString(),
      signal: fetchSignal({ timeoutMs: params.timeoutMs, signal: params.signal }),
    });
  } catch {
    throw new OidcError("token_exchange_failed", "Identity provider token exchange failed.");
  }
  if (!res.ok) {
    throw new OidcError("token_exchange_failed", "Identity provider token exchange failed.");
  }
  let doc: unknown;
  try {
    doc = await res.json();
  } catch {
    throw new OidcError("token_exchange_failed", "Identity provider token exchange failed.");
  }
  if (!doc || typeof doc !== "object") {
    throw new OidcError("token_exchange_failed", "Identity provider token exchange failed.");
  }
  const record = doc as Record<string, unknown>;
  if (typeof record.id_token !== "string" || !record.id_token) {
    throw new OidcError("token_exchange_failed", "Identity provider token exchange failed.");
  }
  return {
    id_token: record.id_token,
    ...(typeof record.access_token === "string" ? { access_token: record.access_token } : {}),
    ...(typeof record.token_type === "string" ? { token_type: record.token_type } : {}),
    ...(typeof record.expires_in === "number" ? { expires_in: record.expires_in } : {}),
  };
}

/* ---------------------------- id_token verify ------------------------ */

export interface IdTokenClaims {
  sub: string;
  email?: string;
  email_verified: boolean;
  name?: string;
  nonce?: string;
}

export interface VerifyIdTokenOptions {
  issuer: string;
  clientId: string;
  /** JWKS document `{keys:[...]}` or a bare JWK array. */
  jwks: unknown;
  now?: OidcNow;
  /** Expected nonce. `nonce` is accepted as an alias (caller-checked). */
  expectedNonce?: string;
  nonce?: string;
  /** Tolerate clock skew in seconds (default 0 — strict exp > now). */
  clockSkewSec?: number;
}

function jwkList(jwks: unknown): Array<Record<string, unknown>> {
  const raw = Array.isArray(jwks)
    ? jwks
    : jwks && typeof jwks === "object"
      ? (jwks as { keys?: unknown }).keys
      : undefined;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (k): k is Record<string, unknown> => Boolean(k) && typeof k === "object",
  );
}

function decodeJsonSegment(segment: string): Record<string, unknown> {
  const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("not an object");
  }
  return parsed as Record<string, unknown>;
}

function normalizeVerified(value: unknown): boolean {
  return value === true || value === "true";
}

/**
 * Verify an RS256 id_token against a JWKS.
 *
 * Checks, in order: 3 segments; `alg === "RS256"` (alg=none and every
 * HMAC/other alg are rejected explicitly); `kid` present in the JWKS;
 * RSA-SHA256 signature over `${header}.${payload}` using
 * `createPublicKey({key: jwk, format: "jwk"})`; exact `iss`; `aud`
 * contains the clientId (string or array); `exp` strictly after now;
 * optional `nbf`; and the caller-supplied expected nonce when given.
 */
export function verifyIdToken(
  idToken: string,
  options: VerifyIdTokenOptions,
): IdTokenClaims {
  const parts = idToken.split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    throw new OidcError("invalid_id_token", "Identity token is malformed.");
  }
  const [headerSeg, payloadSeg, signatureSeg] = parts as [string, string, string];

  let header: Record<string, unknown>;
  try {
    header = decodeJsonSegment(headerSeg);
  } catch {
    throw new OidcError("invalid_id_token", "Identity token is malformed.");
  }
  // Explicit rejection: only RS256 is ever accepted. "none", HS256 and
  // every other alg fail here before any key lookup.
  if (header.alg !== "RS256") {
    throw new OidcError("unsupported_alg", "Identity token signing algorithm is not supported.");
  }
  const kid = header.kid;
  if (typeof kid !== "string" || !kid) {
    throw new OidcError("unknown_kid", "Identity token key id is missing.");
  }
  const jwk = jwkList(options.jwks).find((k) => k.kid === kid);
  if (!jwk) {
    throw new OidcError("unknown_kid", "Identity token key is not trusted.");
  }
  if (jwk.kty !== undefined && jwk.kty !== "RSA") {
    throw new OidcError("unsupported_alg", "Identity token key type is not supported.");
  }
  if (typeof jwk.n !== "string" || typeof jwk.e !== "string") {
    throw new OidcError("invalid_id_token", "Identity token key is malformed.");
  }

  let publicKey;
  try {
    publicKey = createPublicKey({ key: jwk as unknown as JsonWebKey, format: "jwk" });
  } catch {
    throw new OidcError("invalid_id_token", "Identity token key is malformed.");
  }
  let signatureValid = false;
  try {
    signatureValid = cryptoVerify(
      "RSA-SHA256",
      Buffer.from(`${headerSeg}.${payloadSeg}`, "utf8"),
      publicKey,
      Buffer.from(signatureSeg, "base64url"),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    throw new OidcError("invalid_signature", "Identity token signature is invalid.");
  }

  let payload: Record<string, unknown>;
  try {
    payload = decodeJsonSegment(payloadSeg);
  } catch {
    throw new OidcError("invalid_id_token", "Identity token is malformed.");
  }

  if (
    typeof payload.iss !== "string" ||
    normalizeIssuerUrl(payload.iss) !== normalizeIssuerUrl(options.issuer)
  ) {
    throw new OidcError("invalid_issuer", "Identity token issuer does not match.");
  }
  const audOk =
    payload.aud === options.clientId ||
    (Array.isArray(payload.aud) &&
      payload.aud.some((a) => a === options.clientId));
  if (!audOk) {
    throw new OidcError("invalid_audience", "Identity token audience does not match.");
  }

  const nowMs = resolveNowMs(options.now);
  const skewMs = Math.max(0, options.clockSkewSec ?? 0) * 1000;
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    throw new OidcError("invalid_id_token", "Identity token expiry is missing.");
  }
  if (payload.exp * 1000 <= nowMs - skewMs) {
    throw new OidcError("token_expired", "Identity token has expired.");
  }
  if (typeof payload.nbf === "number" && payload.nbf * 1000 > nowMs + skewMs) {
    throw new OidcError("token_not_yet_valid", "Identity token is not yet valid.");
  }

  const expectedNonce = options.expectedNonce ?? options.nonce;
  if (expectedNonce !== undefined) {
    if (typeof payload.nonce !== "string" || payload.nonce !== expectedNonce) {
      throw new OidcError("nonce_mismatch", "Identity token nonce does not match.");
    }
  }

  if (typeof payload.sub !== "string" || !payload.sub) {
    throw new OidcError("invalid_id_token", "Identity token subject is missing.");
  }
  if (payload.email !== undefined && typeof payload.email !== "string") {
    throw new OidcError("invalid_id_token", "Identity token email is malformed.");
  }
  if (payload.name !== undefined && typeof payload.name !== "string") {
    throw new OidcError("invalid_id_token", "Identity token name is malformed.");
  }

  return {
    sub: payload.sub,
    ...(typeof payload.email === "string" ? { email: payload.email } : {}),
    email_verified: normalizeVerified(payload.email_verified),
    ...(typeof payload.name === "string" && payload.name ? { name: payload.name } : {}),
    ...(typeof payload.nonce === "string" ? { nonce: payload.nonce } : {}),
  };
}

/**
 * Nyquist gate for JIT: refuse to provision/attach an identity from an
 * unverified email claim unless the deployment explicitly opted out
 * (`requireVerifiedEmail=false`). Default is true.
 */
export function assertEmailVerifiedForJit(
  claims: Pick<IdTokenClaims, "email_verified">,
  requireVerifiedEmail = true,
): void {
  if (requireVerifiedEmail && claims.email_verified !== true) {
    throw new OidcError(
      "email_not_verified",
      "Identity provider did not confirm this email address.",
    );
  }
}

/* --------------------------- domain matching ------------------------- */

function normalizeDomainLabel(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "").replace(/^\./, "");
}

/**
 * Exact-or-parent suffix match on a label boundary:
 * `mail.acme.test` matches verified `acme.test` and `mail.acme.test`,
 * but `evilacme.test` does NOT match `acme.test`, and a subdomain
 * never matches its child verified domain.
 */
export function domainMatchesVerifiedDomain(emailDomain: string, verifiedDomain: string): boolean {
  const domain = normalizeDomainLabel(emailDomain);
  const verified = normalizeDomainLabel(verifiedDomain);
  if (!domain || !verified) return false;
  return domain === verified || domain.endsWith(`.${verified}`);
}

/**
 * First candidate (callers order by organization createdAt ascending)
 * whose verified domain matches `emailDomain`, or null. Multiple
 * matches deliberately resolve to the first only — JIT never fans out
 * memberships across organizations.
 */
export function findFirstVerifiedOrgForDomain<T extends { domain: string }>(
  emailDomain: string,
  candidatesInPriorityOrder: readonly T[],
): T | null {
  for (const candidate of candidatesInPriorityOrder) {
    if (domainMatchesVerifiedDomain(emailDomain, candidate.domain)) return candidate;
  }
  return null;
}

/** Lowercased domain part of an email, or null when malformed. */
export function emailDomainOf(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return null;
  const domain = normalizeDomainLabel(email.slice(at + 1));
  return domain.includes(".") ? domain : null;
}

/* ---------------------- signed state cookie -------------------------- */

export interface OidcStateCookiePayload {
  state: string;
  nonce: string;
  verifier: string;
  /** Issued-at, epoch milliseconds. */
  iat: number;
}

export const OIDC_STATE_MAX_AGE_MS = 10 * 60 * 1000;

function stateCookieKey(clientSecret: string): Buffer {
  return createHash("sha256").update(clientSecret, "utf8").digest();
}

/**
 * `base64url(JSON).base64url(HMAC-SHA256(sha256(clientSecret), body))`.
 * Integrity only (the payload is readable by the browser, which is
 * fine: it holds state/nonce/verifier for this one login attempt).
 */
export function signOidcStateCookie(
  payload: OidcStateCookiePayload,
  clientSecret: string,
): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", stateCookieKey(clientSecret)).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function decodeOidcStateCookie(
  value: string,
  clientSecret: string,
  options?: { now?: OidcNow; maxAgeMs?: number },
): OidcStateCookiePayload {
  const dot = value.lastIndexOf(".");
  if (dot <= 0 || dot === value.length - 1) {
    throw new OidcError("invalid_state", "Sign-in state is invalid.");
  }
  const body = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  const expected = createHmac("sha256", stateCookieKey(clientSecret)).update(body).digest();
  const actual = Buffer.from(sig, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new OidcError("invalid_state", "Sign-in state is invalid.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as unknown;
  } catch {
    throw new OidcError("invalid_state", "Sign-in state is invalid.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new OidcError("invalid_state", "Sign-in state is invalid.");
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.state !== "string" ||
    !record.state ||
    typeof record.nonce !== "string" ||
    !record.nonce ||
    typeof record.verifier !== "string" ||
    !record.verifier ||
    typeof record.iat !== "number" ||
    !Number.isFinite(record.iat)
  ) {
    throw new OidcError("invalid_state", "Sign-in state is invalid.");
  }
  const maxAgeMs = options?.maxAgeMs ?? OIDC_STATE_MAX_AGE_MS;
  const nowMs = resolveNowMs(options?.now);
  const ageMs = nowMs - record.iat;
  // 10-minute freshness window; tolerate a 60s future-iata clock skew.
  if (ageMs > maxAgeMs || ageMs < -60_000) {
    throw new OidcError("invalid_state", "Sign-in state has expired.");
  }
  return {
    state: record.state,
    nonce: record.nonce,
    verifier: record.verifier,
    iat: record.iat,
  };
}
