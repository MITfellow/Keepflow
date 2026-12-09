import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import {
  SsrfError,
  assertPublicHttpsUrl as assertPublicHttpsUrlDefault,
} from "../gateway/egress.js";

/**
 * Domain verification challenges (portal org domain proof).
 *
 * Pure service module: every network/clock/random operation is injected, so
 * tests run with fakes and never touch real DNS or HTTPS. The HTTPS-file
 * method reuses the gateway egress SSRF guard
 * (`assertPublicHttpsUrl` from `../gateway/egress.js`, which itself imports
 * only Node stdlib — no import cycle): the guarded URL is asserted before
 * the injected `fetchText` is ever called, and no new SSRF surface is added.
 * Callers may inject their own `assertPublicHttpsUrl` dep (e.g. a fake in
 * tests, or a pinned-resolver variant in wiring) to replace the default.
 *
 * `createdAt` is part of the record because token rotation ("rotate an
 * unused token after 30 days") needs the token issue time; `lastCheckedAt`
 * moves on every poll and cannot serve that purpose.
 */

export type DomainVerificationMethod = "dns_txt" | "https_file";
export type DomainVerificationStatus = "pending" | "verified" | "failed";

export interface DomainVerificationRecord {
  id: string;
  organizationId: string;
  domain: string;
  method: DomainVerificationMethod;
  token: string;
  status: DomainVerificationStatus;
  /** Token issue time; drives 30-day rotation for still-pending records. */
  createdAt: Date;
  lastCheckedAt: Date | null;
  verifiedAt: Date | null;
  failureReason: string | null;
}

export interface DomainCheckResult {
  status: "verified" | "pending";
  /** Plain-language explanation when pending; absent when verified. */
  failureReason?: string;
  checkedAt: Date;
}

export type TimeSource = Date | string | number | (() => Date | string | number);

export interface DomainVerificationDeps {
  /** DNS TXT lookup for `name` under `domain`. Required for dns_txt checks. */
  resolveTxt?: (domain: string, name: string) => Promise<string[]>;
  /**
   * HTTPS text fetch. Required for https_file checks. Implementations must
   * honour `timeoutMs` (abort at the deadline) and `maxBytes` (abort/read
   * cap) and must not blindly follow redirects to unguarded hosts; the URL
   * is SSRF-guarded before this is called.
   */
  fetchText?: (
    url: string,
    options: { timeoutMs: number; maxBytes: number },
  ) => Promise<string>;
  /**
   * SSRF guard for the HTTPS-file URL. Defaults to the gateway egress
   * guard (`assertPublicHttpsUrl`); injectable for tests/wiring.
   */
  assertPublicHttpsUrl?: (url: string) => Promise<unknown>;
  now?: TimeSource;
  timeoutMs?: number;
  maxBytes?: number;
}

export const VERIFICATION_TOKEN_BYTES = 32;
export const VERIFICATION_TXT_VALUE_PREFIX = "agentstore-verify=";
export const VERIFICATION_TXT_NAME_PREFIX = "_agentstore-verify";
export const VERIFICATION_HTTPS_FILE_PATH = "/.well-known/agentstore-verify.txt";
export const VERIFICATION_FETCH_TIMEOUT_MS = 5_000;
export const VERIFICATION_FETCH_MAX_BYTES = 4_096;
export const TOKEN_ROTATION_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

const MAX_DOMAIN_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;
const MIN_TLD_LENGTH = 2;
const LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const ALPHA_TLD_PATTERN = /^[a-z]{2,}$/;
const PUNYCODE_TLD_PATTERN = /^xn--[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

export class DomainValidationError extends Error {
  readonly code = "invalid_domain" as const;
  constructor(message: string) {
    super(message);
    this.name = "DomainValidationError";
  }
}

function invalid(message: string): DomainValidationError {
  return new DomainValidationError(message);
}

/**
 * Normalize and validate a bare domain (no scheme, port, path or userinfo).
 * Lowercases, strips trailing dots, and punycodes international names via
 * the URL parser. Rejects IPs, localhost/.local names, single-label names,
 * empty/oversized labels and malformed TLDs. Subdomains are allowed: each
 * domain verifies itself; parent coverage is a separate helper below.
 */
export function normalizeDomain(domain: string): string {
  if (typeof domain !== "string") {
    throw invalid("Domain must be text.");
  }
  const trimmed = domain.trim();
  if (trimmed.length === 0) {
    throw invalid("Domain must not be empty.");
  }
  if (/[\s/@:?#[\]\\]/.test(trimmed) || trimmed.includes("://")) {
    throw invalid("Domain must be a bare host name, without a scheme, port or path.");
  }
  const withoutTrailingDots = trimmed.toLowerCase().replace(/\.+$/, "");
  if (withoutTrailingDots.length === 0) {
    throw invalid("Domain must not be empty.");
  }

  let host: string;
  try {
    host = new URL(`https://${withoutTrailingDots}`).hostname;
  } catch {
    throw invalid("Domain is not a valid host name.");
  }
  host = host.toLowerCase().replace(/\.+$/, "");
  if (host.length === 0) {
    throw invalid("Domain must not be empty.");
  }
  if (host.length > MAX_DOMAIN_LENGTH) {
    throw invalid("Domain is longer than 253 characters.");
  }
  if (isIP(host) !== 0) {
    throw invalid("Domain must be a host name, not an IP address.");
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw invalid("Localhost and .local domains cannot be verified.");
  }

  const labels = host.split(".");
  if (labels.length < 2) {
    throw invalid("Domain must contain at least two labels, such as example.com.");
  }
  for (const label of labels) {
    if (label.length === 0) {
      throw invalid("Domain contains an empty label.");
    }
    if (label.length > MAX_LABEL_LENGTH) {
      throw invalid("A domain label is longer than 63 characters.");
    }
    if (!LABEL_PATTERN.test(label)) {
      throw invalid("Domain contains a label with invalid characters or hyphens.");
    }
  }
  if (labels.every((label) => /^[0-9]+$/.test(label))) {
    throw invalid("Domain must be a host name, not an IP address.");
  }
  const tld = labels[labels.length - 1] as string;
  if (tld.length < MIN_TLD_LENGTH || (!ALPHA_TLD_PATTERN.test(tld) && !PUNYCODE_TLD_PATTERN.test(tld))) {
    throw invalid("Domain has an invalid top-level domain.");
  }
  return host;
}

export function isValidDomain(domain: string): boolean {
  try {
    normalizeDomain(domain);
    return true;
  } catch {
    return false;
  }
}

/** True when `domain` is strictly below `parent` (not equal to it). */
export function isSubdomainOf(domain: string, parent: string): boolean {
  try {
    const normalizedDomain = normalizeDomain(domain);
    const normalizedParent = normalizeDomain(parent);
    return normalizedDomain !== normalizedParent && normalizedDomain.endsWith(`.${normalizedParent}`);
  } catch {
    return false;
  }
}

/**
 * Parent-domain proof rule for namespace reservation: a domain is covered
 * when it exactly matches a verified domain or is a subdomain of one. This
 * does not verify the subdomain itself — each domain still proves control
 * through is own challenge; coverage only lets an already-verified parent
 * trust its subdomains for reservation purposes.
 */
export function isCoveredByVerifiedDomain(
  domain: string,
  verifiedDomains: readonly string[],
): boolean {
  let normalizedDomain: string;
  try {
    normalizedDomain = normalizeDomain(domain);
  } catch {
    return false;
  }
  for (const verified of verifiedDomains) {
    let normalizedVerified: string;
    try {
      normalizedVerified = normalizeDomain(verified);
    } catch {
      continue;
    }
    if (
      normalizedDomain === normalizedVerified ||
      normalizedDomain.endsWith(`.${normalizedVerified}`)
    ) {
      return true;
    }
  }
  return false;
}

function assertToken(token: string): string {
  if (typeof token !== "string" || token.trim().length === 0) {
    throw new TypeError("Verification token must be a non-empty string.");
  }
  return token.trim();
}

/** Create a fresh challenge token: 32 random bytes, base64url (43 chars). */
export function createChallenge(
  domain: string,
  deps: { randomBytes?: (size: number) => Uint8Array } = {},
): string {
  normalizeDomain(domain);
  const source = deps.randomBytes ?? ((size: number) => randomBytes(size));
  const bytes = source(VERIFICATION_TOKEN_BYTES);
  if (bytes.byteLength !== VERIFICATION_TOKEN_BYTES) {
    throw new Error(`Challenge token source must return ${VERIFICATION_TOKEN_BYTES} bytes.`);
  }
  return Buffer.from(bytes).toString("base64url");
}

export function dnsTxtRecordName(domain: string): string {
  return `${VERIFICATION_TXT_NAME_PREFIX}.${normalizeDomain(domain)}`;
}

export function dnsTxtExpectedValue(token: string): string {
  return `${VERIFICATION_TXT_VALUE_PREFIX}${assertToken(token)}`;
}

export function httpsFileUrl(domain: string): string {
  return `https://${normalizeDomain(domain)}${VERIFICATION_HTTPS_FILE_PATH}`;
}

export function httpsFileExpectedBody(token: string): string {
  return `${assertToken(token)}\n`;
}

export interface CreateDomainVerificationInput {
  id: string;
  organizationId: string;
  domain: string;
  method: DomainVerificationMethod;
  /** Existing challenge token; a fresh one is minted when omitted. */
  token?: string;
}

export function createDomainVerificationRecord(
  input: CreateDomainVerificationInput,
  deps: { now?: TimeSource; randomBytes?: (size: number) => Uint8Array } = {},
): DomainVerificationRecord {
  const domain = normalizeDomain(input.domain);
  return {
    id: input.id,
    organizationId: input.organizationId,
    domain,
    method: input.method,
    token: input.token !== undefined ? assertToken(input.token) : createChallenge(domain, deps),
    status: "pending",
    createdAt: toDate(deps.now),
    lastCheckedAt: null,
    verifiedAt: null,
    failureReason: null,
  };
}

function toDate(value: TimeSource | undefined): Date {
  if (value === undefined) return new Date();
  if (typeof value === "function") return toDate(value());
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new TypeError("Invalid time value supplied for domain verification.");
  }
  return date;
}

function coerceTimeMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value === "string" || typeof value === "number") {
    const ms = new Date(value).getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

function toDateOrNull(value: unknown): Date | null {
  const ms = coerceTimeMs(value);
  return ms === null ? null : new Date(ms);
}

/**
 * True when a still-pending token was issued 30 days ago or more and has
 * not been used successfully. Verified/failed records never rotate here.
 */
export function needsRotation(
  record: Pick<DomainVerificationRecord, "status" | "createdAt" | "lastCheckedAt">,
  now: TimeSource = new Date(),
): boolean {
  if (record.status !== "pending") return false;
  const issuedMs = coerceTimeMs(record.createdAt) ?? coerceTimeMs(record.lastCheckedAt);
  if (issuedMs === null) return false;
  return toDate(now).getTime() - issuedMs >= TOKEN_ROTATION_AFTER_MS;
}

/** Apply a check outcome to a record (pure; returns a new record). */
export function applyCheckResult(
  record: DomainVerificationRecord,
  result: DomainCheckResult,
): DomainVerificationRecord {
  const checkedAt = toDate(result.checkedAt);
  if (result.status === "verified") {
    return {
      ...record,
      status: "verified",
      failureReason: null,
      lastCheckedAt: checkedAt,
      verifiedAt: toDateOrNull(record.verifiedAt) ?? checkedAt,
    };
  }
  return {
    ...record,
    status: "pending",
    failureReason: result.failureReason ?? null,
    lastCheckedAt: checkedAt,
  };
}

function pending(failureReason: string, checkedAt: Date): DomainCheckResult {
  return { status: "pending", failureReason, checkedAt };
}

function verified(checkedAt: Date): DomainCheckResult {
  return { status: "verified", checkedAt };
}

function errorCode(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
    if (typeof code === "number") return String(code);
  }
  return "";
}

function errorText(err: unknown): string {
  return err instanceof Error ? `${err.name} ${err.message}` : "";
}

function isTimeoutError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : "";
  return (
    name === "AbortError" ||
    name === "TimeoutError" ||
    /timeout|timed\s*out|ETIMEDOUT|ETIMEOUT/i.test(`${errorCode(err)} ${errorText(err)}`)
  );
}

function isSsrfBlockedError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : "";
  return err instanceof SsrfError || name === "SsrfError" || errorCode(err) === "ssrf_blocked";
}

function isDnsNotFoundError(err: unknown): boolean {
  const code = errorCode(err);
  return (
    code === "ENOTFOUND" ||
    code === "ENODATA" ||
    /ENOTFOUND|ENODATA|NXDOMAIN/i.test(errorText(err))
  );
}

function stripSurroundingQuotes(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1);
  }
  return value;
}

async function checkDnsTxt(
  domain: string,
  token: string,
  deps: DomainVerificationDeps,
  checkedAt: Date,
): Promise<DomainCheckResult> {
  if (typeof deps.resolveTxt !== "function") {
    throw new TypeError("checkDomain requires a resolveTxt dependency for dns_txt records.");
  }
  const name = dnsTxtRecordName(domain);
  const expected = dnsTxtExpectedValue(token);
  let values: string[];
  try {
    values = await deps.resolveTxt(domain, name);
  } catch (err) {
    if (isTimeoutError(err)) {
      return pending(
        `Looking up the DNS TXT record at ${name} timed out. Check again in a moment.`,
        checkedAt,
      );
    }
    if (isDnsNotFoundError(err)) {
      return pending(
        `No verification record found at ${name}. Add the TXT record shown, then check again.`,
        checkedAt,
      );
    }
    return pending(
      `The DNS TXT records for ${name} could not be read. Check that the record shown exists, then check again.`,
      checkedAt,
    );
  }
  if (!Array.isArray(values)) {
    return pending(
      `The DNS TXT records for ${name} could not be read. Check that the record shown exists, then check again.`,
      checkedAt,
    );
  }
  const candidates = values
    .filter((value): value is string => typeof value === "string")
    .map((value) => stripSurroundingQuotes(value.trim()))
    .filter((value) => value.length > 0);

  if (candidates.includes(expected)) {
    return verified(checkedAt);
  }
  if (candidates.length === 0) {
    return pending(
      `No verification record found at ${name}. Add the TXT record shown, then check again.`,
      checkedAt,
    );
  }
  if (candidates.some((candidate) => candidate.toLowerCase().startsWith(VERIFICATION_TXT_VALUE_PREFIX))) {
    return pending(
      `A verification record was found at ${name}, but it does not match this challenge. Replace its value with the TXT record shown, then check again.`,
      checkedAt,
    );
  }
  return pending(
    `TXT records were found at ${name}, but none contains the verification value shown. Add the TXT record shown, then check again.`,
    checkedAt,
  );
}

async function checkHttpsFile(
  domain: string,
  token: string,
  deps: DomainVerificationDeps,
  checkedAt: Date,
): Promise<DomainCheckResult> {
  if (typeof deps.fetchText !== "function") {
    throw new TypeError("checkDomain requires a fetchText dependency for https_file records.");
  }
  const timeoutMs = deps.timeoutMs ?? VERIFICATION_FETCH_TIMEOUT_MS;
  const maxBytes = deps.maxBytes ?? VERIFICATION_FETCH_MAX_BYTES;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("checkDomain timeoutMs must be a positive number.");
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new TypeError("checkDomain maxBytes must be a positive number.");
  }

  const url = httpsFileUrl(domain);
  const guard = deps.assertPublicHttpsUrl ?? ((u: string) => assertPublicHttpsUrlDefault(u));
  let guardedUrl = url;
  try {
    const guarded = await guard(url);
    if (guarded instanceof URL) {
      guardedUrl = guarded.href;
    } else if (typeof guarded === "string" && guarded.length > 0) {
      guardedUrl = guarded;
    }
  } catch (err) {
    if (isSsrfBlockedError(err)) {
      return pending(
        `The verification file address for ${domain} was blocked because it does not resolve to a public address. Check that ${domain} points to a public server, or use the DNS TXT method instead.`,
        checkedAt,
      );
    }
    return pending(
      `Could not load ${url} from the public internet. Check that the file is published there over HTTPS, then check again.`,
      checkedAt,
    );
  }

  let body: string;
  try {
    body = await deps.fetchText(guardedUrl, { timeoutMs, maxBytes });
  } catch (err) {
    if (isTimeoutError(err)) {
      return pending(
        `Timed out waiting for ${url}. Check that the file is served over HTTPS, then check again.`,
        checkedAt,
      );
    }
    return pending(
      `Could not load ${url} from the public internet. Check that the file is published there over HTTPS, then check again.`,
      checkedAt,
    );
  }
  if (typeof body !== "string") {
    return pending(
      `Could not load ${url} from the public internet. Check that the file is published there over HTTPS, then check again.`,
      checkedAt,
    );
  }
  if (Buffer.byteLength(body, "utf8") > maxBytes) {
    return pending(
      `The verification file at ${url} is larger than expected. Replace it with a file containing only the token shown, then check again.`,
      checkedAt,
    );
  }
  const trimmed = body.trim();
  if (trimmed === token) {
    return verified(checkedAt);
  }
  if (trimmed.length === 0) {
    return pending(
      `The verification file at ${url} is empty. Put the token shown in the file, then check again.`,
      checkedAt,
    );
  }
  return pending(
    `The verification file at ${url} was found, but its contents do not match this challenge. Replace the file contents with the token shown, then check again.`,
    checkedAt,
  );
}

/**
 * Check one verification record by its own method. Returns only
 * `verified`/`pending`: a failed attempt stays pending with a
 * plain-language `failureReason` for the portal to show and poll against.
 * Network errors are reported by category only — raw resolver/fetch error
 * text (which can contain internal addresses) is never echoed back.
 */
export async function checkDomain(
  record: Pick<DomainVerificationRecord, "domain" | "method" | "token">,
  deps: DomainVerificationDeps = {},
): Promise<DomainCheckResult> {
  const checkedAt = toDate(deps.now);
  let domain: string;
  try {
    domain = normalizeDomain(record.domain);
  } catch {
    return pending(
      "The domain on this verification record is not valid. Create a new verification challenge, then check again.",
      checkedAt,
    );
  }
  const token = typeof record.token === "string" ? record.token.trim() : "";
  if (token.length === 0) {
    return pending(
      "This verification challenge has no token. Create a new verification challenge, then check again.",
      checkedAt,
    );
  }
  if (record.method === "dns_txt") {
    return checkDnsTxt(domain, token, deps, checkedAt);
  }
  if (record.method === "https_file") {
    return checkHttpsFile(domain, token, deps, checkedAt);
  }
  return pending(
    "This verification challenge uses a method that is not supported. Create a new verification challenge, then check again.",
    checkedAt,
  );
}
