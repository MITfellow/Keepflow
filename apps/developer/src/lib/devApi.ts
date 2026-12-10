/**
 * Developer Portal API client (D1 UI, contract-first).
 *
 * Base URL: NEXT_PUBLIC_DEV_API_BASE_URL ?? "http://127.0.0.1:8080".
 * All paths passed to devApiRequest are /dev/v1/... paths.
 *
 * Error contract (docs/portal/04-dev-api.md §1): application/problem+json
 * { type, title, status, code, detail?, fields?: [{ path, issue, message? }] }.
 * 404/501/503 responses and network/timeout failures are flagged
 * `isUnavailable` so callers can show an honest "service not connected yet"
 * state instead of fake success. Unknown problem codes are passed through
 * verbatim (code is a string, never an assumed enum).
 *
 * Every mutating request carries an Idempotency-Key (crypto.randomUUID()
 * unless the caller supplies a stable key to reuse across retries of the
 * same logical submit). Credentials are always included (session cookie).
 * Every request times out after 10s via AbortController.
 */

export interface ProblemField {
  path: string;
  issue?: string;
  message?: string;
}

export interface ProblemBody {
  type?: string;
  title?: string;
  status?: number;
  code?: string;
  detail?: string;
  fields?: ProblemField[];
}

export class DevApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail?: string;
  readonly fields: ProblemField[];
  /** True for 404 / 501 / 503 / network / timeout: service not reachable yet. */
  readonly isUnavailable: boolean;

  constructor(init: {
    status: number;
    code: string;
    title: string;
    detail?: string;
    fields?: ProblemField[];
    isUnavailable?: boolean;
  }) {
    super(init.detail ?? init.title);
    this.name = "DevApiError";
    this.status = init.status;
    this.code = init.code;
    this.title = init.title;
    this.detail = init.detail;
    this.fields = init.fields ?? [];
    this.isUnavailable =
      init.isUnavailable ??
      (init.status === 404 ||
        init.status === 501 ||
        init.status === 503 ||
        init.status === 0 ||
        init.code === "endpoint_not_yet_available" ||
        init.code === "network_unreachable" ||
        init.code === "timeout");
  }
}

export function isUnavailableError(error: unknown): boolean {
  return error instanceof DevApiError && error.isUnavailable;
}

/** Human-readable message for an error: detail, else title, else fallback. */
export function problemMessage(error: unknown): string {
  if (error instanceof DevApiError) {
    return error.detail ?? error.title;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "Something went wrong. Please try again.";
}

/**
 * Find the first field error whose path ends with (or contains) one of the
 * given field names, e.g. path "organization.slug" matches "slug".
 * Returns the server message, falling back to the issue code.
 */
export function fieldMessage(
  fields: ProblemField[],
  names: string[],
): string | undefined {
  for (const field of fields) {
    const lastSegment = field.path.split(".").pop() ?? field.path;
    if (names.includes(lastSegment) || names.includes(field.path)) {
      return field.message ?? field.issue ?? "Check this field and try again.";
    }
  }
  for (const field of fields) {
    if (names.some((name) => field.path.includes(name))) {
      return field.message ?? field.issue ?? "Check this field and try again.";
    }
  }
  return undefined;
}

export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

export function apiBaseUrl(): string {
  const raw =
    process.env.NEXT_PUBLIC_DEV_API_BASE_URL ?? "http://127.0.0.1:8080";
  return raw.replace(/\/+$/, "");
}

export interface DevApiRequestOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** JSON body. Omit for bodiless requests. */
  body?: unknown;
  /** Stable key reused across retries of one logical submit. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

const TIMEOUT_MS = 10_000;

export async function devApiRequest<T>(
  path: string,
  options: DevApiRequestOptions = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, TIMEOUT_MS);
  const onCallerAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      options.signal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (method !== "GET") {
    headers["Idempotency-Key"] = options.idempotencyKey ?? newIdempotencyKey();
  }

  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl()}${path}`, {
      method,
      headers,
      credentials: "include",
      signal: controller.signal,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch (error) {
    if (timedOut) {
      throw new DevApiError({
        status: 0,
        code: "timeout",
        title: "Request timed out",
        detail:
          "The request took too long and was stopped. Check your connection and try again.",
        isUnavailable: true,
      });
    }
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    throw new DevApiError({
      status: 0,
      code: "network_unreachable",
      title: "Organization service not connected yet",
      detail:
        "The organization service could not be reached. Nothing was saved.",
      isUnavailable: true,
    });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }

  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const problem = parseProblem(parsed);
    throw new DevApiError({
      status: response.status,
      code: problem.code ?? `http_${response.status}`,
      title: problem.title ?? "Request failed",
      detail: problem.detail,
      fields: problem.fields ?? [],
    });
  }

  return parsed as T;
}

export interface DevApiRawRequestOptions {
  method?: "PUT" | "POST";
  /** Raw bytes (upload part). Sent as-is, never JSON-stringified. */
  body: Blob | ArrayBuffer | Uint8Array;
  contentType: string;
  /** Stable key reused across retries of one logical upload part. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

/**
 * Raw-body sibling of devApiRequest for upload parts (D3): same base URL,
 * timeout, credentials and problem mapping, but the body is sent verbatim
 * with the caller's content type instead of JSON.
 */
export async function devApiRawRequest<T>(
  path: string,
  options: DevApiRawRequestOptions,
): Promise<T> {
  const method = options.method ?? "PUT";
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, TIMEOUT_MS);
  const onCallerAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      options.signal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl()}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        "Content-Type": options.contentType,
        "Idempotency-Key": options.idempotencyKey ?? newIdempotencyKey(),
      },
      credentials: "include",
      signal: controller.signal,
      body: options.body as BodyInit,
    });
  } catch (error) {
    if (timedOut) {
      throw new DevApiError({
        status: 0,
        code: "timeout",
        title: "Request timed out",
        detail:
          "The request took too long and was stopped. Check your connection and try again.",
        isUnavailable: true,
      });
    }
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    throw new DevApiError({
      status: 0,
      code: "network_unreachable",
      title: "Upload service not connected yet",
      detail:
        "The upload service could not be reached. Nothing was saved for this part.",
      isUnavailable: true,
    });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }

  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const problem = parseProblem(parsed);
    throw new DevApiError({
      status: response.status,
      code: problem.code ?? `http_${response.status}`,
      title: problem.title ?? "Request failed",
      detail: problem.detail,
      fields: problem.fields ?? [],
    });
  }

  return parsed as T;
}

function parseProblem(parsed: unknown): ProblemBody {
  if (parsed === null || typeof parsed !== "object") {
    return {};
  }
  const record = parsed as Record<string, unknown>;
  // Support the /dev/v1 problem+json envelope; fall back to a nested
  // { error: {...} } envelope so a mismatched backend still surfaces a
  // readable message instead of crashing the form.
  const source =
    record.error !== null && typeof record.error === "object"
      ? (record.error as Record<string, unknown>)
      : record;
  const fieldsRaw = source["fields"];
  const fields: ProblemField[] = Array.isArray(fieldsRaw)
    ? fieldsRaw.flatMap((entry) => {
        if (entry === null || typeof entry !== "object") return [];
        const f = entry as Record<string, unknown>;
        return [
          {
            path: typeof f["path"] === "string" ? f["path"] : "",
            issue: typeof f["issue"] === "string" ? f["issue"] : undefined,
            message:
              typeof f["message"] === "string" ? f["message"] : undefined,
          },
        ];
      })
    : [];
  // Legacy /v1 envelope { error: { code, message } } (e.g. POST
  // /v1/auth/signup) carries no title/detail; surface its message so
  // signup errors stay readable instead of a generic fallback.
  const message =
    typeof source["message"] === "string" ? source["message"] : undefined;
  return {
    type: typeof source["type"] === "string" ? source["type"] : undefined,
    title:
      typeof source["title"] === "string"
        ? source["title"]
        : typeof source["message"] === "string" &&
            typeof record["error"] === "object"
          ? undefined
          : message,
    status: typeof source["status"] === "number" ? source["status"] : undefined,
    code: typeof source["code"] === "string" ? source["code"] : undefined,
    detail:
      typeof source["detail"] === "string"
        ? source["detail"]
        : typeof record["error"] === "object"
          ? message
          : undefined,
    fields,
  };
}

/** Read the first string value among alias keys (backend shape tolerance). */
export function pickString(
  record: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

export function pickStringArray(
  record: Record<string, unknown>,
  keys: string[],
): string[] {
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      return value.filter((v): v is string => typeof v === "string");
    }
  }
  return [];
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

/* ---- Response shapes (OpenAPI schemas, with documented alias tolerance) ---- */

export interface OrganizationSummary {
  id: string;
  name?: string;
  slug?: string;
  countryRegion?: string;
  status?: string;
  verificationState?: string;
  createdAt?: string;
}

export interface MemberItem {
  id: string;
  userId?: string;
  email?: string;
  name?: string;
  role?: string;
  joinedAt?: string;
}

export interface InvitationItem {
  id: string;
  email?: string;
  role?: string;
  expiresAt?: string;
  acceptedAt?: string | null;
}

export interface PagedItems<T> {
  items: T[];
  nextCursor?: string | null;
  hasMore?: boolean;
}

export const ORG_STORAGE_KEY = "dev-org-id";
export const ORG_SLUG_STORAGE_KEY = "dev-org-slug";

export function readStoredOrgId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(ORG_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function storeOrgId(id: string, slug?: string): void {
  try {
    window.localStorage.setItem(ORG_STORAGE_KEY, id);
    if (slug) {
      window.localStorage.setItem(ORG_SLUG_STORAGE_KEY, slug);
    }
  } catch {
    // Storage unavailable (private mode): settings pages will show the
    // empty state until a session-based org context exists. Never fake it.
  }
}

/* ---- D2 org agents + listing preview (fixed backend contract) ---- */

/**
 * Agent manifest as stored by the backend. Known listing fields are typed;
 * unknown keys are preserved opaquely (`[key: string]: unknown`) so the
 * editor's raw-JSON mode can round-trip fields it does not render as form
 * controls (permissions, dataHandling, versions, publisher, ...).
 */
export interface AgentManifestPricing {
  model?: string;
  displayText?: string;
  [key: string]: unknown;
}

export interface AgentManifestPermission {
  scope?: string;
  justification?: string;
  resourcePattern?: string;
  risk?: string;
  alwaysRequiresApproval?: boolean;
  optional?: boolean;
  [key: string]: unknown;
}

export interface AgentManifestDataHandling {
  retention?: string;
  thirdPartySharing?: boolean;
  sharedWith?: string[];
  usedForTraining?: boolean;
  [key: string]: unknown;
}

export interface AgentManifestVersion {
  version?: string;
  changelog?: string;
  publishedAt?: string;
  current?: boolean;
  [key: string]: unknown;
}

export interface AgentManifestPublisher {
  name?: string;
  slug?: string;
  verified?: boolean;
  [key: string]: unknown;
}

export interface AgentManifest {
  name?: string;
  tagline?: string;
  description?: string;
  categories?: string[];
  canDo?: string[];
  limitations?: string[];
  languages?: string[];
  regions?: string[];
  supportUrl?: string;
  privacyUrl?: string;
  termsUrl?: string;
  statusUrl?: string;
  pricing?: AgentManifestPricing;
  permissions?: AgentManifestPermission[];
  dataHandling?: AgentManifestDataHandling;
  versions?: AgentManifestVersion[];
  publisher?: AgentManifestPublisher;
  [key: string]: unknown;
}

export interface OrgAgentSummary {
  slug: string;
  name: string;
  tagline?: string;
  state: string;
  version: string;
  contentHash?: string;
  updatedAt?: string;
}

export interface OrgAgentList {
  items: OrgAgentSummary[];
  hasMore?: boolean;
}

export interface CreateOrgAgentBody {
  slug: string;
  name: string;
  tagline?: string;
  description?: string;
  category?: string;
  version?: string;
}

export interface CreatedOrgAgent {
  slug: string;
  version: string;
  state: string;
  contentHash: string;
  manifest: AgentManifest;
}

export interface OrgAgentVersionSummary {
  version: string;
  state: string;
  contentHash?: string;
  updatedAt?: string;
}

export interface OrgAgentDraft {
  version: string;
  state: string;
  contentHash: string;
  manifest: AgentManifest;
}

export interface OrgAgentDetail {
  slug: string;
  publisherSlug?: string;
  versions: OrgAgentVersionSummary[];
  draft: OrgAgentDraft | null;
}

export interface SaveOrgDraftResult {
  contentHash: string;
  unchanged?: boolean;
}

export interface PreviewTokenCreated {
  id: string;
  token: string;
  expiresAt: string;
}

export interface ListingPreview {
  preview?: boolean;
  state?: string;
  version?: string;
  slug?: string;
  publisher?: AgentManifestPublisher;
  versions?: AgentManifestVersion[];
  manifest: AgentManifest;
}

/**
 * Discriminated preview result. DevApiError flags every 404 as
 * `isUnavailable`, which would conflate "token invalid/expired" with
 * "service not connected". This helper separates them: network/timeout,
 * 501/503 and endpoint_not_yet_available are `unavailable`; a 404/410 on
 * the public preview route (or an invalid/expired/not_found problem code)
 * is `invalid`. A 404 from a not-yet-deployed backend route also lands in
 * `invalid` — the ambiguous case is documented in REPORT.md.
 */
export type ListingPreviewResult =
  | { kind: "ok"; preview: ListingPreview }
  | { kind: "invalid" }
  | { kind: "unavailable"; message: string };

function seg(value: string): string {
  return encodeURIComponent(value);
}

export async function listOrgAgents(orgId: string): Promise<OrgAgentList> {
  return devApiRequest<OrgAgentList>(
    `/dev/v1/organizations/${seg(orgId)}/agents`,
  );
}

export async function createOrgAgent(
  orgId: string,
  body: CreateOrgAgentBody,
): Promise<CreatedOrgAgent> {
  return devApiRequest<CreatedOrgAgent>(
    `/dev/v1/organizations/${seg(orgId)}/agents`,
    { method: "POST", body },
  );
}

export async function getOrgAgent(
  orgId: string,
  slug: string,
): Promise<OrgAgentDetail> {
  return devApiRequest<OrgAgentDetail>(
    `/dev/v1/organizations/${seg(orgId)}/agents/${seg(slug)}`,
  );
}

export async function saveOrgDraft(
  orgId: string,
  slug: string,
  version: string,
  manifest: AgentManifest,
  baseContentHash: string,
): Promise<SaveOrgDraftResult> {
  return devApiRequest<SaveOrgDraftResult>(
    `/dev/v1/organizations/${seg(orgId)}/agents/${seg(slug)}/versions/${seg(version)}`,
    { method: "PUT", body: { manifest, baseContentHash } },
  );
}

export async function createPreviewToken(
  orgId: string,
  slug: string,
  version?: string,
): Promise<PreviewTokenCreated> {
  return devApiRequest<PreviewTokenCreated>(
    `/dev/v1/organizations/${seg(orgId)}/agents/${seg(slug)}/preview-tokens`,
    { method: "POST", body: version ? { version } : {} },
  );
}

export async function revokePreviewToken(
  orgId: string,
  slug: string,
  id: string,
): Promise<{ revoked: true }> {
  return devApiRequest<{ revoked: true }>(
    `/dev/v1/organizations/${seg(orgId)}/agents/${seg(slug)}/preview-tokens/${seg(id)}/revoke`,
    { method: "POST", body: {} },
  );
}

export async function fetchListingPreview(
  token: string,
): Promise<ListingPreviewResult> {
  try {
    const preview = await devApiRequest<ListingPreview>(
      `/dev/v1/preview/${seg(token)}`,
    );
    return { kind: "ok", preview };
  } catch (error) {
    if (error instanceof DevApiError) {
      const code = error.code.toLowerCase();
      const invalidCode =
        code.includes("invalid") ||
        code.includes("expired") ||
        code.includes("not_found") ||
        code.includes("notfound");
      if (error.status === 410 || invalidCode) {
        return { kind: "invalid" };
      }
      if (error.status === 404 && code !== "endpoint_not_yet_available") {
        return { kind: "invalid" };
      }
      return { kind: "unavailable", message: problemMessage(error) };
    }
    return { kind: "unavailable", message: problemMessage(error) };
  }
}

/* ---- D3 signing keys, chunked uploads, releases (fixed backend contract) ---- */

export interface SigningKeyItem {
  id: string;
  label: string;
  keyId?: string;
  fingerprint?: string;
  createdAt?: string;
  revokedAt?: string | null;
}

export interface SigningKeyCreated {
  id: string;
  label: string;
  keyId: string;
  fingerprint: string;
  createdAt: string;
}

export interface SigningEnvelope {
  keyId: string;
  alg: "ed25519";
  sig: string;
}

export interface ReleaseItem {
  id: string;
  slug: string;
  version: string;
  state: string;
  contentHash: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ReleaseSubmitResult {
  releaseId: string;
  /** Alias some shapes may carry instead of releaseId. */
  id?: string;
  slug: string;
  version: string;
  state: string;
  contentHash: string;
  status?: string;
}

export interface UploadPartInfo {
  partNumber: number;
  sha256?: string;
  size?: number;
}

/**
 * One upload session shape covering create (id/partSize/partCount/expiresAt)
 * and stat (status/parts/expiresAt). `parts` elements may be part objects
 * or bare part numbers depending on the backend response; callers normalize.
 */
export interface UploadSession {
  id?: string;
  status?: string;
  partSize?: number;
  partCount?: number;
  parts?: Array<UploadPartInfo | number>;
  expiresAt?: string;
}

export interface UploadPartResult {
  partNumber: number;
  sha256: string;
  size: number;
}

export async function listSigningKeys(
  orgId: string,
): Promise<{ items: SigningKeyItem[] }> {
  return devApiRequest<{ items: SigningKeyItem[] }>(
    `/dev/v1/organizations/${seg(orgId)}/signing-keys`,
  );
}

export async function registerSigningKey(
  orgId: string,
  label: string,
  publicKeyPem: string,
): Promise<SigningKeyCreated> {
  return devApiRequest<SigningKeyCreated>(
    `/dev/v1/organizations/${seg(orgId)}/signing-keys`,
    { method: "POST", body: { label, publicKeyPem } },
  );
}

export async function revokeSigningKey(
  orgId: string,
  id: string,
): Promise<{ revoked: true }> {
  return devApiRequest<{ revoked: true }>(
    `/dev/v1/organizations/${seg(orgId)}/signing-keys/${seg(id)}`,
    { method: "DELETE" },
  );
}

export async function createUploadSession(
  orgId: string,
  filename: string,
  totalSize: number,
  partSize?: number,
): Promise<UploadSession> {
  return devApiRequest<UploadSession>(
    `/dev/v1/organizations/${seg(orgId)}/uploads`,
    {
      method: "POST",
      body: partSize ? { filename, totalSize, partSize } : { filename, totalSize },
    },
  );
}

export async function putUploadPart(
  orgId: string,
  uploadId: string,
  partNumber: number,
  chunk: Blob | ArrayBuffer | Uint8Array,
): Promise<UploadPartResult> {
  return devApiRawRequest<UploadPartResult>(
    `/dev/v1/organizations/${seg(orgId)}/uploads/${seg(uploadId)}/parts/${seg(String(partNumber))}`,
    {
      method: "PUT",
      body: chunk,
      contentType: "application/octet-stream",
      // Stable per part so a retry of the same part is the same logical write.
      idempotencyKey: `upload-${uploadId}-part-${partNumber}`,
    },
  );
}

export async function getUploadSession(
  orgId: string,
  uploadId: string,
): Promise<UploadSession> {
  return devApiRequest<UploadSession>(
    `/dev/v1/organizations/${seg(orgId)}/uploads/${seg(uploadId)}`,
  );
}

export async function completeUpload(
  orgId: string,
  uploadId: string,
  envelope: SigningEnvelope,
  idempotencyKey?: string,
): Promise<ReleaseSubmitResult> {
  return devApiRequest<ReleaseSubmitResult>(
    `/dev/v1/organizations/${seg(orgId)}/uploads/${seg(uploadId)}/complete`,
    { method: "POST", body: { envelope }, idempotencyKey },
  );
}

export async function submitReleaseManifest(
  orgId: string,
  manifest: AgentManifest,
  envelope: SigningEnvelope,
  idempotencyKey?: string,
): Promise<ReleaseSubmitResult> {
  return devApiRequest<ReleaseSubmitResult>(
    `/dev/v1/organizations/${seg(orgId)}/releases`,
    { method: "POST", body: { manifest, envelope }, idempotencyKey },
  );
}

export async function listReleases(
  orgId: string,
): Promise<{ items: ReleaseItem[] }> {
  return devApiRequest<{ items: ReleaseItem[] }>(
    `/dev/v1/organizations/${seg(orgId)}/releases`,
  );
}

/** SSE stream URL for one release's status events (session cookie auth). */
export function releaseEventsUrl(orgId: string, releaseId: string): string {
  return `${apiBaseUrl()}/dev/v1/organizations/${seg(orgId)}/releases/${seg(releaseId)}/events`;
}

/* ---- D4 Studio: org tools, scope lint, playground, packaging (fixed backend contract) ---- */

export type OrgToolRisk = "low" | "medium" | "high";

export interface OrgTool {
  id: string;
  slug: string;
  name?: string;
  description?: string;
  scopes: string[];
  risk?: OrgToolRisk | string;
  endpointUrl?: string | null;
  enabled?: boolean;
  createdAt?: string;
}

export interface RegisterOrgToolBody {
  slug: string;
  name?: string;
  description?: string;
  scopes: string[];
  risk?: OrgToolRisk;
  endpointUrl?: string;
}

export type LintSeverity = "error" | "warning" | "info";

export interface LintFinding {
  severity: LintSeverity;
  code: string;
  path: string;
  message: string;
}

export interface LintAgentResult {
  findings: LintFinding[];
  widening: LintFinding[];
}

export type PlaygroundMode = "dry-run" | "live-test";

export interface PlaygroundRunSummary {
  id: string;
  agentSlug: string;
  version?: string;
  task?: string;
  status: string;
  costMinor?: number | null;
  mode?: PlaygroundMode | string;
  createdAt?: string;
  finishedAt?: string | null;
  output?: unknown;
  [key: string]: unknown;
}

export interface PlaygroundRunCreated {
  runId: string;
  status: string;
  mode?: PlaygroundMode | string;
  output?: unknown;
}

/**
 * One playground event. The fixed contract only promises an event record,
 * not its field names, so known fields stay optional and unknown keys are
 * preserved for tolerant rendering (type/title/text/payload are read at
 * render time, payload shown verbatim in a <details>).
 */
export interface PlaygroundRunEvent {
  id?: string;
  type?: string;
  eventType?: string;
  title?: string;
  text?: string;
  message?: string;
  summary?: string;
  payload?: unknown;
  createdAt?: string;
  [key: string]: unknown;
}

export interface PlaygroundRunDetail {
  run: PlaygroundRunSummary;
  events: PlaygroundRunEvent[];
  snapshot?: unknown;
}

export interface CreatePlaygroundRunBody {
  task: string;
  mode?: PlaygroundMode;
  version?: string;
  confirmLiveTest?: boolean;
}

export interface PackageAgentResult {
  packaged: boolean;
  submitted: boolean;
  manifest?: AgentManifest | Record<string, unknown>;
  instructions?: unknown;
  contentHash?: string;
  release?: ReleaseSubmitResult | Record<string, unknown>;
}

export async function listOrgTools(
  orgId: string,
): Promise<{ items: OrgTool[] }> {
  return devApiRequest<{ items: OrgTool[] }>(
    `/dev/v1/organizations/${seg(orgId)}/tools`,
  );
}

export async function registerOrgTool(
  orgId: string,
  body: RegisterOrgToolBody,
): Promise<OrgTool> {
  const payload: RegisterOrgToolBody = { slug: body.slug, scopes: body.scopes };
  if (body.name !== undefined) payload.name = body.name;
  if (body.description !== undefined) payload.description = body.description;
  if (body.risk !== undefined) payload.risk = body.risk;
  if (body.endpointUrl !== undefined) payload.endpointUrl = body.endpointUrl;
  return devApiRequest<OrgTool>(
    `/dev/v1/organizations/${seg(orgId)}/tools`,
    { method: "POST", body: payload },
  );
}

export async function disableOrgTool(
  orgId: string,
  toolId: string,
): Promise<{ disabled: true }> {
  return devApiRequest<{ disabled: true }>(
    `/dev/v1/organizations/${seg(orgId)}/tools/${seg(toolId)}`,
    { method: "DELETE" },
  );
}

export async function lintAgent(
  orgId: string,
  slug: string,
  manifest?: AgentManifest,
): Promise<LintAgentResult> {
  return devApiRequest<LintAgentResult>(
    `/dev/v1/organizations/${seg(orgId)}/agents/${seg(slug)}/lint`,
    { method: "POST", body: manifest ? { manifest } : {} },
  );
}

export async function createPlaygroundRun(
  orgId: string,
  slug: string,
  body: CreatePlaygroundRunBody,
): Promise<PlaygroundRunCreated> {
  const payload: CreatePlaygroundRunBody = { task: body.task };
  if (body.mode !== undefined) payload.mode = body.mode;
  if (body.version !== undefined) payload.version = body.version;
  if (body.confirmLiveTest !== undefined) {
    payload.confirmLiveTest = body.confirmLiveTest;
  }
  return devApiRequest<PlaygroundRunCreated>(
    `/dev/v1/organizations/${seg(orgId)}/agents/${seg(slug)}/playground-runs`,
    { method: "POST", body: payload },
  );
}

/**
 * Playground list/detail are org-scoped (.../organizations/:orgId/playground-runs);
 * create is agent-scoped. Summary items carry agentSlug.
 */
export async function listPlaygroundRuns(
  orgId: string,
): Promise<{ items: PlaygroundRunSummary[] }> {
  return devApiRequest<{ items: PlaygroundRunSummary[] }>(
    `/dev/v1/organizations/${seg(orgId)}/playground-runs`,
  );
}

export async function getPlaygroundRun(
  orgId: string,
  runId: string,
): Promise<PlaygroundRunDetail> {
  return devApiRequest<PlaygroundRunDetail>(
    `/dev/v1/organizations/${seg(orgId)}/playground-runs/${seg(runId)}`,
  );
}

export async function packageAgent(
  orgId: string,
  slug: string,
  envelope?: SigningEnvelope,
): Promise<PackageAgentResult> {
  return devApiRequest<PackageAgentResult>(
    `/dev/v1/organizations/${seg(orgId)}/agents/${seg(slug)}/package`,
    { method: "POST", body: envelope ? { envelope } : {} },
  );
}

export async function setLiveTestOptIn(
  orgId: string,
  enabled: boolean,
): Promise<{ enabled: boolean }> {
  return devApiRequest<{ enabled: boolean }>(
    `/dev/v1/organizations/${seg(orgId)}/live-test-opt-in`,
    { method: "POST", body: { enabled } },
  );
}

/* ---- D5 evaluations: eval suites, runs, baselines (fixed backend contract) ---- */

export interface EvalSuiteCase {
  task: string;
  expectContains?: string;
}

export interface EvalSuiteSummary {
  id: string;
  slug: string;
  name: string;
  description?: string;
  grader?: string;
  mandatory: boolean;
  suiteVersion?: string;
  caseCount?: number;
  /** Present only if the backend returns case bodies (e.g. on create);
   * the list contract carries caseCount, not the cases themselves. */
  cases?: EvalSuiteCase[];
  createdAt?: string;
}

export interface CreateEvalSuiteBody {
  name: string;
  slug?: string;
  description?: string;
  cases: EvalSuiteCase[];
  grader?: string;
}

export interface UpdateEvalSuiteBody {
  name?: string;
  description?: string;
  cases?: EvalSuiteCase[];
  grader?: string;
}

export interface EvalRunSummary {
  id: string;
  suiteSlug: string;
  score?: number | null;
  sampleSize?: number | null;
  reproducibility?: string | null;
  status?: string;
  version?: string | null;
  createdAt?: string;
}

export interface RunAgentEvalsBody {
  suiteId?: string;
  suiteSlug?: string;
  version?: string;
}

export interface EvalBaselinePoint {
  score?: number | null;
  sampleSize?: number | null;
  date?: string | null;
  runId?: string | null;
}

export interface EvalBaselineItem {
  suiteSlug: string;
  latest: EvalBaselinePoint | null;
  previous: EvalBaselinePoint | null;
  regression: boolean;
}

function evalCasePayload(caseItem: EvalSuiteCase): {
  task: string;
  expectContains?: string;
} {
  const payload: { task: string; expectContains?: string } = {
    task: caseItem.task.trim(),
  };
  const expected = caseItem.expectContains?.trim();
  if (expected) {
    payload.expectContains = expected;
  }
  return payload;
}

export async function listEvalSuites(
  orgId: string,
): Promise<{ items: EvalSuiteSummary[] }> {
  return devApiRequest<{ items: EvalSuiteSummary[] }>(
    `/dev/v1/organizations/${seg(orgId)}/eval-suites`,
  );
}

export async function createEvalSuite(
  orgId: string,
  body: CreateEvalSuiteBody,
): Promise<EvalSuiteSummary> {
  const payload: CreateEvalSuiteBody = {
    name: body.name,
    cases: body.cases.map(evalCasePayload),
  };
  const slug = body.slug?.trim();
  if (slug) payload.slug = slug;
  if (body.description !== undefined) payload.description = body.description;
  if (body.grader !== undefined) payload.grader = body.grader;
  return devApiRequest<EvalSuiteSummary>(
    `/dev/v1/organizations/${seg(orgId)}/eval-suites`,
    { method: "POST", body: payload },
  );
}

export async function updateEvalSuite(
  orgId: string,
  suiteId: string,
  body: UpdateEvalSuiteBody,
): Promise<EvalSuiteSummary> {
  const payload: UpdateEvalSuiteBody = {};
  if (body.name !== undefined) payload.name = body.name;
  if (body.description !== undefined) payload.description = body.description;
  if (body.cases !== undefined) {
    payload.cases = body.cases.map(evalCasePayload);
  }
  if (body.grader !== undefined) payload.grader = body.grader;
  return devApiRequest<EvalSuiteSummary>(
    `/dev/v1/organizations/${seg(orgId)}/eval-suites/${seg(suiteId)}`,
    { method: "PATCH", body: payload },
  );
}

export async function runAgentEvals(
  orgId: string,
  slug: string,
  body: RunAgentEvalsBody,
): Promise<EvalRunSummary> {
  const payload: RunAgentEvalsBody = {};
  const suiteId = body.suiteId?.trim();
  if (suiteId) payload.suiteId = suiteId;
  const suiteSlug = body.suiteSlug?.trim();
  if (suiteSlug) payload.suiteSlug = suiteSlug;
  const version = body.version?.trim();
  if (version) payload.version = version;
  return devApiRequest<EvalRunSummary>(
    `/dev/v1/organizations/${seg(orgId)}/agents/${seg(slug)}/eval-runs`,
    { method: "POST", body: payload },
  );
}

export async function listAgentEvalRuns(
  orgId: string,
  slug: string,
): Promise<{ items: EvalRunSummary[] }> {
  return devApiRequest<{ items: EvalRunSummary[] }>(
    `/dev/v1/organizations/${seg(orgId)}/agents/${seg(slug)}/eval-runs`,
  );
}

/**
 * Baseline may be `{ items: [...] }` or a bare array depending on the
 * backend build; normalize to `{ items }` so callers handle one shape.
 */
export async function getEvalBaseline(
  orgId: string,
  slug: string,
): Promise<{ items: EvalBaselineItem[] }> {
  const result = await devApiRequest<unknown>(
    `/dev/v1/organizations/${seg(orgId)}/agents/${seg(slug)}/eval-baseline`,
  );
  if (Array.isArray(result)) {
    return { items: result as EvalBaselineItem[] };
  }
  const items = asRecord(result)["items"];
  return {
    items: Array.isArray(items) ? (items as EvalBaselineItem[]) : [],
  };
}

/* ---- D6 publisher review thread: decisions, strikes, new versions ---- */

export interface ReviewDecisionMessageItem {
  id?: string;
  body?: string;
  authorRole?: string;
  authorId?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface ReviewDecisionItem {
  id: string;
  decision: string;
  versionId?: string;
  version?: string;
  publicMessage?: string | null;
  requiresReapproval?: boolean;
  messages?: ReviewDecisionMessageItem[];
  createdAt?: string;
  [key: string]: unknown;
}

export interface AgentStrikeItem {
  id: string;
  orgId?: string;
  agentSlug?: string | null;
  reason?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface CreatedAgentVersion {
  version: string;
  state?: string;
  slug?: string;
  [key: string]: unknown;
}

function normalizeItems<T>(result: unknown): { items: T[] } {
  if (Array.isArray(result)) {
    return { items: result as T[] };
  }
  const items = asRecord(result)["items"];
  return { items: Array.isArray(items) ? (items as T[]) : [] };
}

export async function listReviewDecisions(
  orgId: string,
  slug: string,
): Promise<{ items: ReviewDecisionItem[] }> {
  const result = await devApiRequest<unknown>(
    `/dev/v1/organizations/${seg(orgId)}/agents/${seg(slug)}/review-decisions`,
  );
  return normalizeItems<ReviewDecisionItem>(result);
}

export async function replyReviewDecision(
  orgId: string,
  slug: string,
  decisionId: string,
  body: string,
): Promise<ReviewDecisionMessageItem> {
  return devApiRequest<ReviewDecisionMessageItem>(
    `/dev/v1/organizations/${seg(orgId)}/agents/${seg(slug)}/review-decisions/${seg(decisionId)}/messages`,
    { method: "POST", body: { body } },
  );
}

export async function createAgentVersion(
  orgId: string,
  slug: string,
  version: string,
): Promise<CreatedAgentVersion> {
  return devApiRequest<CreatedAgentVersion>(
    `/dev/v1/organizations/${seg(orgId)}/agents/${seg(slug)}/versions`,
    { method: "POST", body: { version } },
  );
}

export async function listAgentStrikes(
  orgId: string,
  slug: string,
): Promise<{ items: AgentStrikeItem[] }> {
  const result = await devApiRequest<unknown>(
    `/dev/v1/organizations/${seg(orgId)}/agents/${seg(slug)}/strikes`,
  );
  return normalizeItems<AgentStrikeItem>(result);
}

export async function submitStrikeAppeal(
  orgId: string,
  strikeId: string,
  body: string,
): Promise<Record<string, unknown>> {
  return devApiRequest<Record<string, unknown>>(
    `/dev/v1/organizations/${seg(orgId)}/strikes/${seg(strikeId)}/appeals`,
    { method: "POST", body: { body } },
  );
}
