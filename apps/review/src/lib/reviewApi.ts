/**
 * Review Console API client (D6).
 *
 * Base URL: NEXT_PUBLIC_DEV_API_BASE_URL ?? "http://127.0.0.1:8080".
 * All paths are /dev/v1/review/... paths. Session cookie auth
 * (credentials: "include"); every request times out after 10s.
 * Errors are mapped from application/problem+json into ReviewApiError;
 * unknown codes pass through verbatim so server refusals (senior tier,
 * mandatory evals, separation of duties, enrollment) show as sent.
 *
 * Reviewer mutations require a WebAuthn assertion in the request body,
 * obtained by startHardwareStepUp() below. The assertion never leaves
 * this client except as base64url strings in the JSON body.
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

export class ReviewApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail?: string;
  readonly fields: ProblemField[];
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
    this.name = "ReviewApiError";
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
  return error instanceof ReviewApiError && error.isUnavailable;
}

export function problemMessage(error: unknown): string {
  if (error instanceof ReviewApiError) {
    return error.detail ?? error.title;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "Something went wrong. Please try again.";
}

/** Verbatim server refusal line for code-sensitive errors. */
export function problemCode(error: unknown): string | undefined {
  return error instanceof ReviewApiError ? error.code : undefined;
}

export function apiBaseUrl(): string {
  const raw =
    process.env.NEXT_PUBLIC_DEV_API_BASE_URL ?? "http://127.0.0.1:8080";
  return raw.replace(/\/+$/, "");
}

const TIMEOUT_MS = 10_000;

function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

function parseProblem(parsed: unknown): ProblemBody {
  if (parsed === null || typeof parsed !== "object") return {};
  const record = parsed as Record<string, unknown>;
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
  return {
    type: typeof source["type"] === "string" ? source["type"] : undefined,
    title: typeof source["title"] === "string" ? source["title"] : undefined,
    status:
      typeof source["status"] === "number" ? source["status"] : undefined,
    code: typeof source["code"] === "string" ? source["code"] : undefined,
    detail:
      typeof source["detail"] === "string" ? source["detail"] : undefined,
    fields,
  };
}

export interface ReviewRequestOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export async function reviewRequest<T>(
  path: string,
  options: ReviewRequestOptions = {},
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

  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (method !== "GET") {
    headers["Idempotency-Key"] =
      options.idempotencyKey ?? newIdempotencyKey();
  }

  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl()}${path}`, {
      method,
      headers,
      credentials: "include",
      signal: controller.signal,
      body:
        options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch (error) {
    if (timedOut) {
      throw new ReviewApiError({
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
    throw new ReviewApiError({
      status: 0,
      code: "network_unreachable",
      title: "Review service not connected yet",
      detail:
        "The review service could not be reached. Nothing was saved.",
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
    throw new ReviewApiError({
      status: response.status,
      code: problem.code ?? `http_${response.status}`,
      title: problem.title ?? "Request failed",
      detail: problem.detail,
      fields: problem.fields ?? [],
    });
  }

  return parsed as T;
}

function seg(value: string): string {
  return encodeURIComponent(value);
}

/* ---- Types (fixed D6 backend contract, tolerant of extra fields) ---- */

export interface QueueEvalScores {
  [suiteSlug: string]: unknown;
}

export interface QueueManifestPermission {
  scope?: string;
  justification?: string;
  [key: string]: unknown;
}

export interface QueueManifestSummary {
  name?: string;
  tagline?: string;
  description?: string;
  permissions?: QueueManifestPermission[];
  [key: string]: unknown;
}

export interface QueueItem {
  versionId: string;
  slug: string;
  version: string;
  publisherSlug?: string;
  orgId?: string;
  state: string;
  submittedAt?: string;
  widening?: boolean;
  missingMandatoryEvals?: string[];
  latestEvalScores?: QueueEvalScores | null;
  /** Present only if the backend includes a manifest summary. */
  manifest?: QueueManifestSummary | null;
  name?: string;
  tagline?: string;
  permissions?: QueueManifestPermission[];
  [key: string]: unknown;
}

export type ReviewDecisionKind =
  | "approve"
  | "changes_requested"
  | "reject"
  | "suspend";

export interface ReviewDecisionMessageRecord {
  id?: string;
  body?: string;
  authorRole?: string;
  authorId?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface ReviewDecisionRecord {
  id: string;
  decision: string;
  versionId?: string;
  requiresReapproval?: boolean;
  publicMessage?: string | null;
  scheduledAt?: string | null;
  messages?: ReviewDecisionMessageRecord[];
  createdAt?: string;
  [key: string]: unknown;
}

export interface AppealItem {
  id: string;
  strikeId?: string;
  orgId?: string;
  agentSlug?: string;
  body?: string;
  reason?: string;
  status?: string;
  outcome?: string | null;
  decisionMessage?: string | null;
  createdAt?: string;
  [key: string]: unknown;
}

export interface StrikeRecord {
  id: string;
  orgId?: string;
  agentSlug?: string | null;
  reason?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface ReportItem {
  id: string;
  agentSlug?: string;
  slug?: string;
  version?: string;
  reason?: string;
  details?: string;
  status?: string;
  dueAt?: string | null;
  overdue?: boolean;
  reporterWorkspaceId?: string | null;
  createdAt?: string;
  [key: string]: unknown;
}

export interface RolloutState {
  percent?: number;
  state?: string;
  tripped?: boolean;
  reason?: string | null;
  [key: string]: unknown;
}

export interface WebAuthnAssertion {
  credentialId: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
  challenge: string;
}

export interface ReviewChallenge {
  challenge: string;
  rpId: string;
}

/* ---- Queue / decisions / messages ---- */

export async function getQueue(): Promise<{ items: QueueItem[] }> {
  const result = await reviewRequest<unknown>("/dev/v1/review/queue");
  if (Array.isArray(result)) return { items: result as QueueItem[] };
  const items = (result as Record<string, unknown>)["items"];
  return { items: Array.isArray(items) ? (items as QueueItem[]) : [] };
}

export async function postReviewChallenge(): Promise<ReviewChallenge> {
  return reviewRequest<ReviewChallenge>("/dev/v1/review/challenge", {
    method: "POST",
    body: {},
  });
}

export async function postDecision(
  versionId: string,
  body: {
    decision: ReviewDecisionKind;
    publicMessage?: string;
    internalNotes?: string;
    scheduledAt?: string;
    assertion: WebAuthnAssertion;
  },
): Promise<ReviewDecisionRecord> {
  const payload: Record<string, unknown> = {
    decision: body.decision,
    assertion: body.assertion,
  };
  if (body.publicMessage) payload["publicMessage"] = body.publicMessage;
  if (body.internalNotes) payload["internalNotes"] = body.internalNotes;
  if (body.scheduledAt) payload["scheduledAt"] = body.scheduledAt;
  return reviewRequest<ReviewDecisionRecord>(
    `/dev/v1/review/decisions/${seg(versionId)}`,
    { method: "POST", body: payload },
  );
}

export async function postDecisionMessage(
  decisionId: string,
  body: string,
  assertion: WebAuthnAssertion,
): Promise<ReviewDecisionMessageRecord> {
  return reviewRequest<ReviewDecisionMessageRecord>(
    `/dev/v1/review/decisions/${seg(decisionId)}/messages`,
    { method: "POST", body: { body, assertion } },
  );
}

/* ---- Rollout / guardrail / agent actions ---- */

export async function setRollout(
  versionId: string,
  percent: number,
  assertion: WebAuthnAssertion,
): Promise<RolloutState> {
  return reviewRequest<RolloutState>(
    `/dev/v1/review/releases/${seg(versionId)}/rollout`,
    { method: "POST", body: { percent, assertion } },
  );
}

export async function pauseRollout(
  versionId: string,
  assertion: WebAuthnAssertion,
): Promise<RolloutState> {
  return reviewRequest<RolloutState>(
    `/dev/v1/review/releases/${seg(versionId)}/rollout:pause`,
    { method: "POST", body: { assertion } },
  );
}

export async function guardrailCheck(
  versionId: string,
  assertion: WebAuthnAssertion,
): Promise<RolloutState> {
  return reviewRequest<RolloutState>(
    `/dev/v1/review/releases/${seg(versionId)}/rollout/guardrail-check`,
    { method: "POST", body: { assertion } },
  );
}

export async function rollbackAgent(
  slug: string,
  toVersion: string,
  assertion: WebAuthnAssertion,
): Promise<Record<string, unknown>> {
  return reviewRequest<Record<string, unknown>>(
    `/dev/v1/review/agents/${seg(slug)}/rollback`,
    { method: "POST", body: { toVersion, assertion } },
  );
}

export async function revokeAgent(
  slug: string,
  reason: string,
  assertion: WebAuthnAssertion,
): Promise<Record<string, unknown>> {
  return reviewRequest<Record<string, unknown>>(
    `/dev/v1/review/agents/${seg(slug)}/revoke`,
    { method: "POST", body: { reason, assertion } },
  );
}

export async function takedownAgent(
  slug: string,
  reason: string,
  assertion: WebAuthnAssertion,
): Promise<Record<string, unknown>> {
  return reviewRequest<Record<string, unknown>>(
    `/dev/v1/review/agents/${seg(slug)}/takedown`,
    { method: "POST", body: { reason, assertion } },
  );
}

/* ---- Strikes / appeals / reports ---- */

export async function createStrike(
  orgId: string,
  body: { reason: string; agentSlug?: string; assertion: WebAuthnAssertion },
): Promise<StrikeRecord> {
  const payload: Record<string, unknown> = {
    reason: body.reason,
    assertion: body.assertion,
  };
  if (body.agentSlug) payload["agentSlug"] = body.agentSlug;
  return reviewRequest<StrikeRecord>(
    `/dev/v1/review/organizations/${seg(orgId)}/strikes`,
    { method: "POST", body: payload },
  );
}

/**
 * Opportunistic reviewer strike list. The fixed contract does not promise
 * this endpoint; callers must treat a 404 as "not available here" and
 * never as an empty list. Returns the raw items when present.
 */
export async function listReviewStrikes(): Promise<{
  items: StrikeRecord[];
}> {
  const result = await reviewRequest<unknown>("/dev/v1/review/strikes");
  if (Array.isArray(result)) return { items: result as StrikeRecord[] };
  const items = (result as Record<string, unknown>)["items"];
  return { items: Array.isArray(items) ? (items as StrikeRecord[]) : [] };
}

export async function getAppeals(): Promise<{ items: AppealItem[] }> {
  const result = await reviewRequest<unknown>("/dev/v1/review/appeals");
  if (Array.isArray(result)) return { items: result as AppealItem[] };
  const items = (result as Record<string, unknown>)["items"];
  return { items: Array.isArray(items) ? (items as AppealItem[]) : [] };
}

export async function decideAppeal(
  appealId: string,
  body: {
    outcome: "uphold" | "overturn";
    decisionMessage: string;
    assertion: WebAuthnAssertion;
  },
): Promise<AppealItem> {
  return reviewRequest<AppealItem>(
    `/dev/v1/review/appeals/${seg(appealId)}/decide`,
    {
      method: "POST",
      body: {
        outcome: body.outcome,
        decisionMessage: body.decisionMessage,
        assertion: body.assertion,
      },
    },
  );
}

export async function getReports(): Promise<{ items: ReportItem[] }> {
  const result = await reviewRequest<unknown>("/dev/v1/review/reports");
  if (Array.isArray(result)) return { items: result as ReportItem[] };
  const items = (result as Record<string, unknown>)["items"];
  return { items: Array.isArray(items) ? (items as ReportItem[]) : [] };
}

export async function patchReportStatus(
  reportId: string,
  status: string,
): Promise<ReportItem> {
  return reviewRequest<ReportItem>(
    `/dev/v1/review/reports/${seg(reportId)}`,
    { method: "PATCH", body: { status } },
  );
}

/* ---- WebAuthn helpers ---- */

export class HardwareKeyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "HardwareKeyError";
    this.code = code;
  }
}

const NO_KEY_MESSAGE = "No hardware key available in this browser.";

export function isWebAuthnAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    "PublicKeyCredential" in window &&
    !!navigator.credentials &&
    typeof navigator.credentials.get === "function" &&
    typeof navigator.credentials.create === "function"
  );
}

export function b64uEncode(data: ArrayBuffer | Uint8Array): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function b64uDecodeToUint8Array(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function hardwareErrorFrom(error: unknown): HardwareKeyError {
  if (error instanceof HardwareKeyError) return error;
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError") {
      return new HardwareKeyError(
        "hardware_key_unavailable",
        `${NO_KEY_MESSAGE} The prompt was cancelled or no authenticator responded.`,
      );
    }
    if (error.name === "SecurityError") {
      return new HardwareKeyError(
        "hardware_key_unavailable",
        `${NO_KEY_MESSAGE} This origin cannot use WebAuthn (a secure context / correct rpId is required).`,
      );
    }
    if (error.name === "NotSupportedError") {
      return new HardwareKeyError(
        "hardware_key_unsupported",
        `${NO_KEY_MESSAGE} This browser does not support the requested authenticator.`,
      );
    }
  }
  return new HardwareKeyError(
    "hardware_key_unavailable",
    error instanceof Error ? error.message : NO_KEY_MESSAGE,
  );
}

export const HARDWARE_KEY_PROMPT_CANCELLED_MESSAGE =
  "No response — the prompt was cancelled or timed out. You can try again.";

/**
 * Plain-language mapping for a dismissed browser authenticator prompt
 * (NotAllowedError from `navigator.credentials.create/get`, surfaced by
 * `hardwareErrorFrom` as a "cancelled" `hardware_key_unavailable`).
 * Returns undefined for every other failure — in particular for server
 * refusals such as `hardware_key_invalid` (a `ReviewApiError`), which
 * callers must keep showing verbatim and distinct from a prompt cancel.
 */
export function hardwareKeyPromptMessage(error: unknown): string | undefined {
  if (error instanceof DOMException && error.name === "NotAllowedError") {
    return HARDWARE_KEY_PROMPT_CANCELLED_MESSAGE;
  }
  if (
    error instanceof HardwareKeyError &&
    error.code === "hardware_key_unavailable" &&
    /cancelled|timed out/i.test(error.message)
  ) {
    return HARDWARE_KEY_PROMPT_CANCELLED_MESSAGE;
  }
  return undefined;
}

/**
 * Step-up assertion for a reviewer mutation: ask the service for a fresh
 * challenge, prompt for a hardware-key signature, and return the
 * base64url assertion object the backend contract expects.
 */
export async function startHardwareStepUp(): Promise<WebAuthnAssertion> {
  if (!isWebAuthnAvailable()) {
    throw new HardwareKeyError("hardware_key_unavailable", NO_KEY_MESSAGE);
  }
  const { challenge, rpId } = await postReviewChallenge();
  let credential: PublicKeyCredential | null;
  try {
    credential = (await navigator.credentials.get({
      publicKey: {
        challenge: b64uDecodeToUint8Array(challenge) as BufferSource,
        rpId: rpId || undefined,
        timeout: 60_000,
        userVerification: "preferred",
      },
    })) as PublicKeyCredential | null;
  } catch (error) {
    throw hardwareErrorFrom(error);
  }
  if (!credential) {
    throw new HardwareKeyError(
      "hardware_key_unavailable",
      `${NO_KEY_MESSAGE} No credential was returned.`,
    );
  }
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    credentialId: b64uEncode(credential.rawId),
    authenticatorData: b64uEncode(response.authenticatorData),
    clientDataJSON: b64uEncode(response.clientDataJSON),
    signature: b64uEncode(response.signature),
    challenge,
  };
}

/**
 * Enroll a hardware key for the signed-in reviewer session: create a
 * credential against a fresh service challenge, then POST the
 * attestation object (base64url) to register it.
 */
export async function registerHardwareKey(
  label?: string,
): Promise<{ credentialId?: string; [key: string]: unknown }> {
  if (!isWebAuthnAvailable()) {
    throw new HardwareKeyError("hardware_key_unavailable", NO_KEY_MESSAGE);
  }
  const { challenge, rpId } = await postReviewChallenge();
  let credential: PublicKeyCredential | null;
  try {
    credential = (await navigator.credentials.create({
      publicKey: {
        challenge: b64uDecodeToUint8Array(challenge) as BufferSource,
        rp: { id: rpId || undefined, name: rpId || "AgentStore Review" },
        user: {
          id: crypto.getRandomValues(new Uint8Array(16)) as BufferSource,
          name: "reviewer",
          displayName: "Reviewer",
        },
        timeout: 60_000,
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: { userVerification: "preferred" },
        attestation: "none",
      },
    })) as PublicKeyCredential | null;
  } catch (error) {
    throw hardwareErrorFrom(error);
  }
  if (!credential) {
    throw new HardwareKeyError(
      "hardware_key_unavailable",
      `${NO_KEY_MESSAGE} No credential was created.`,
    );
  }
  const response = credential.response as AuthenticatorAttestationResponse;
  const attestationObject = b64uEncode(response.attestationObject);
  const body: { attestationObject: string; label?: string } = {
    attestationObject,
  };
  if (label) body.label = label;
  return reviewRequest<{ credentialId?: string; [key: string]: unknown }>(
    "/dev/v1/review/credentials",
    { method: "POST", body },
  );
}

export function formatSubmittedAge(submittedAt?: string): string {
  if (!submittedAt) return "Unknown age";
  const date = new Date(submittedAt);
  if (Number.isNaN(date.getTime())) return `Submitted ${submittedAt}`;
  const diffMs = Date.now() - date.getTime();
  if (diffMs < 0) return `Submitted ${date.toLocaleString()}`;
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return `${minutes} min old`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h old`;
  const days = Math.floor(hours / 24);
  return `${days} d old`;
}

export function formatEvalScores(
  scores: QueueEvalScores | null | undefined,
): Array<{ suite: string; score: string }> {
  if (!scores || typeof scores !== "object") return [];
  return Object.entries(scores).map(([suite, value]) => {
    if (value !== null && typeof value === "object") {
      const record = value as Record<string, unknown>;
      const score =
        typeof record["score"] === "number" || typeof record["score"] === "string"
          ? String(record["score"])
          : JSON.stringify(value);
      const sample =
        typeof record["sampleSize"] === "number"
          ? ` (n=${String(record["sampleSize"])})`
          : "";
      return { suite, score: `${score}${sample}` };
    }
    return { suite, score: String(value) };
  });
}

/* ---- D11 reports triage helpers (appended; same endpoints as above) ---- */

/** Alias name for the D11 reports list; the wire shape is ReportItem. */
export type ReviewReport = ReportItem;

/**
 * List consumer reports for triage: GET /dev/v1/review/reports.
 * A 404 stays a ReviewApiError with status 404 so callers can show the
 * honest "not connected in this deployment" state instead of an
 * empty list.
 */
export async function listReviewReports(): Promise<{ items: ReportItem[] }> {
  return getReports();
}

/**
 * Set one report's triage status: PATCH /dev/v1/review/reports/:reportId
 * with { status }. Server refusals pass through verbatim.
 */
export async function setReviewReportStatus(
  reportId: string,
  status: string,
): Promise<ReportItem> {
  return patchReportStatus(reportId, status);
}

/**
 * Set one report's triage status with the hardware step-up the
 * mutation now requires (D13 follow-up): fetch a fresh challenge and
 * prompt for the hardware key via startHardwareStepUp(), then PATCH
 * { status, assertion }. A cancelled prompt throws HardwareKeyError
 * before anything is sent; callers should map it with
 * hardwareKeyPromptMessage() and keep their panel visible for retry.
 */
export async function patchReportStatusWithAssertion(
  reportId: string,
  status: string,
): Promise<ReportItem> {
  const assertion = await startHardwareStepUp();
  return reviewRequest<ReportItem>(
    `/dev/v1/review/reports/${seg(reportId)}`,
    { method: "PATCH", body: { status, assertion } },
  );
}
