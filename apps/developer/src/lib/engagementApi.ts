/**
 * Developer Portal engagement API client (Portal D11).
 *
 * Support threads, publisher review responses, and webhook endpoints.
 * All paths go through devApiRequest (session cookie, 10s timeout,
 * problem+json mapping, idempotency key on mutations). This module is
 * additive: it does not modify devApi.ts, and shapes are tolerated
 * (bare array vs { items }) where the parallel backend contract is
 * still settling, so a mismatch surfaces as an empty/unknown state
 * instead of a crash.
 *
 * Backend contract (parallel build):
 * - GET  /dev/v1/organizations/:orgId/support/threads
 * - GET  .../support/threads/:threadId/messages
 * - POST .../support/threads/:threadId/messages { body }
 * - POST /dev/v1/reviews/:reviewId/response { body }
 * - GET  /v1/agents/:slug/reviews (public consumer reviews)
 * - GET/POST /dev/v1/organizations/:orgId/webhooks
 * - DELETE .../webhooks/:endpointId
 * - POST .../webhooks/:endpointId/test
 */

import {
  asRecord,
  devApiRequest,
  pickString,
  pickStringArray,
} from "@/lib/devApi";

function seg(value: string): string {
  return encodeURIComponent(value);
}

function normalizeItems<T>(result: unknown): { items: T[] } {
  if (Array.isArray(result)) {
    return { items: result as T[] };
  }
  const items = asRecord(result)["items"];
  return { items: Array.isArray(items) ? (items as T[]) : [] };
}

function pickNumber(
  record: Record<string, unknown>,
  keys: string[],
): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

/* ---- Support threads ---- */

export interface SupportThread {
  id: string;
  subject?: string;
  status?: string;
  agentSlug?: string | null;
  createdAt?: string;
  [key: string]: unknown;
}

export interface SupportThreadMessage {
  id?: string;
  authorKind?: string;
  body?: string;
  createdAt?: string;
  [key: string]: unknown;
}

function normalizeThread(raw: unknown): SupportThread {
  const record = asRecord(raw);
  return {
    ...record,
    id: pickString(record, ["id", "threadId"]) ?? "",
    subject: pickString(record, ["subject", "title"]),
    status: pickString(record, ["status", "state"]),
    agentSlug: pickString(record, ["agentSlug", "slug"]) ?? null,
    createdAt: pickString(record, ["createdAt", "created_at"]),
  };
}

function normalizeThreadMessage(raw: unknown): SupportThreadMessage {
  const record = asRecord(raw);
  return {
    ...record,
    id: pickString(record, ["id", "messageId"]),
    authorKind: pickString(record, [
      "authorKind",
      "author_kind",
      "kind",
      "role",
      "authorRole",
      "senderKind",
      "sender",
    ]),
    body: pickString(record, ["body", "text", "message", "content"]),
    createdAt: pickString(record, ["createdAt", "created_at"]),
  };
}

export async function listSupportThreads(
  orgId: string,
): Promise<{ items: SupportThread[] }> {
  const result = await devApiRequest<unknown>(
    `/dev/v1/organizations/${seg(orgId)}/support/threads`,
  );
  const { items } = normalizeItems<unknown>(result);
  return { items: items.map(normalizeThread).filter((t) => t.id.length > 0) };
}

export async function listThreadMessages(
  orgId: string,
  threadId: string,
): Promise<{ items: SupportThreadMessage[] }> {
  const result = await devApiRequest<unknown>(
    `/dev/v1/organizations/${seg(orgId)}/support/threads/${seg(threadId)}/messages`,
  );
  const { items } = normalizeItems<unknown>(result);
  return { items: items.map(normalizeThreadMessage) };
}

export async function postThreadMessage(
  orgId: string,
  threadId: string,
  body: string,
  idempotencyKey?: string,
): Promise<SupportThreadMessage> {
  const result = await devApiRequest<unknown>(
    `/dev/v1/organizations/${seg(orgId)}/support/threads/${seg(threadId)}/messages`,
    { method: "POST", body: { body }, idempotencyKey },
  );
  return normalizeThreadMessage(result);
}

/* ---- Consumer reviews + publisher response ---- */

/**
 * Public consumer review, shape from GET /v1/agents/:slug/reviews
 * (apps/api routes/reviews.ts + contracts ReviewSchema): items carry
 * id, authorName, stars, title, body, verifiedRun, helpfulCount,
 * createdAt and publisherResponse (string | null).
 */
export interface AgentReviewItem {
  id: string;
  agentSlug?: string;
  authorName?: string;
  authorInitials?: string;
  stars?: number;
  title?: string;
  body?: string;
  tags?: string[];
  verifiedRun?: boolean;
  helpfulCount?: number;
  createdAt?: string;
  publisherResponse?: string | null;
  [key: string]: unknown;
}

export interface AgentReviewList {
  items: AgentReviewItem[];
  nextCursor?: string | null;
  hasMore?: boolean;
  total?: number;
}

export interface ReviewResponseCreated {
  id: string;
  reviewId?: string;
  body?: string;
  publisherResponse?: string | null;
  [key: string]: unknown;
}

export async function listAgentReviews(
  slug: string,
  sort: "newest" | "most_helpful" | "highest" | "lowest" = "newest",
): Promise<AgentReviewList> {
  const result = await devApiRequest<unknown>(
    `/v1/agents/${seg(slug)}/reviews?sort=${seg(sort)}`,
  );
  const record = asRecord(result);
  const { items } = normalizeItems<AgentReviewItem>(result);
  const normalized = items.map((item) => {
    const r = asRecord(item);
    return {
      ...r,
      id: pickString(r, ["id", "reviewId"]) ?? "",
      agentSlug: pickString(r, ["agentSlug", "slug"]),
      authorName: pickString(r, ["authorName", "author", "name"]),
      authorInitials: pickString(r, ["authorInitials", "initials"]),
      stars: pickNumber(r, ["stars", "rating"]),
      title: pickString(r, ["title"]),
      body: pickString(r, ["body", "text", "content"]),
      tags: pickStringArray(r, ["tags"]),
      verifiedRun:
        typeof r["verifiedRun"] === "boolean" ? r["verifiedRun"] : undefined,
      helpfulCount: pickNumber(r, ["helpfulCount", "helpful_count"]),
      createdAt: pickString(r, ["createdAt", "created_at"]),
      publisherResponse:
        typeof r["publisherResponse"] === "string"
          ? r["publisherResponse"]
          : typeof r["publisher_response"] === "string"
            ? r["publisher_response"]
            : null,
    } satisfies AgentReviewItem;
  });
  return {
    items: normalized.filter((r) => r.id.length > 0),
    nextCursor:
      typeof record["nextCursor"] === "string" ? record["nextCursor"] : null,
    hasMore: typeof record["hasMore"] === "boolean" ? record["hasMore"] : undefined,
    total: pickNumber(record, ["total"]),
  };
}

export async function respondToReview(
  reviewId: string,
  body: string,
  idempotencyKey?: string,
): Promise<ReviewResponseCreated> {
  const result = await devApiRequest<unknown>(
    `/dev/v1/reviews/${seg(reviewId)}/response`,
    { method: "POST", body: { body }, idempotencyKey },
  );
  const record = asRecord(result);
  return {
    ...record,
    id: pickString(record, ["id", "responseId"]) ?? reviewId,
    reviewId: pickString(record, ["reviewId"]) ?? reviewId,
    body: pickString(record, ["body", "publisherResponse", "text"]),
    publisherResponse:
      typeof record["publisherResponse"] === "string"
        ? record["publisherResponse"]
        : undefined,
  };
}

/* ---- Webhooks ---- */

export interface WebhookEndpoint {
  id: string;
  url?: string;
  events: string[];
  enabled?: boolean;
  failureCount?: number;
  consecutiveFailureCount?: number;
  lastFailureAt?: string | null;
  lastError?: string | null;
  createdAt?: string;
  [key: string]: unknown;
}

export interface WebhookCreated {
  endpoint: WebhookEndpoint;
  /** Signing secret. Returned once at creation; never on list. */
  secret?: string;
}

export interface WebhookTestResult {
  id?: string;
  endpointId?: string;
  status?: string;
  statusCode?: number;
  delivered?: boolean;
  ok?: boolean;
  attempts?: number;
  attempted?: boolean;
  nextAttemptAt?: string | null;
  error?: string | null;
  [key: string]: unknown;
}

function normalizeWebhook(raw: unknown): WebhookEndpoint {
  // The create response carries the signing secret alongside the endpoint
  // fields; never keep it on the endpoint object itself (list responses
  // never include it, and the secret lives only in the one-time banner).
  const record: Record<string, unknown> = { ...asRecord(raw) };
  delete record["secret"];
  delete record["signingSecret"];
  delete record["signing_secret"];
  delete record["secretOnce"];
  const eventsValue = record["events"];
  const failureCount = pickNumber(record, [
    "failureCount",
    "failure_count",
    "failures",
    "failedDeliveries",
  ]);
  const consecutive = pickNumber(record, [
    "consecutiveFailureCount",
    "consecutiveFailures",
    "consecutive_failure_count",
  ]);
  const enabledValue = record["enabled"] ?? record["isEnabled"] ?? record["active"];
  return {
    ...record,
    id: pickString(record, ["id", "endpointId", "webhookId"]) ?? "",
    url: pickString(record, ["url", "endpointUrl", "targetUrl"]),
    events: Array.isArray(eventsValue)
      ? eventsValue.filter((v): v is string => typeof v === "string")
      : [],
    enabled: typeof enabledValue === "boolean" ? enabledValue : undefined,
    failureCount: failureCount ?? consecutive,
    consecutiveFailureCount: consecutive,
    lastFailureAt:
      pickString(record, ["lastFailureAt", "last_failed_at"]) ?? null,
    lastError: pickString(record, ["lastError", "last_error"]) ?? null,
    createdAt: pickString(record, ["createdAt", "created_at"]),
  };
}

export async function listWebhooks(
  orgId: string,
): Promise<{ items: WebhookEndpoint[] }> {
  const result = await devApiRequest<unknown>(
    `/dev/v1/organizations/${seg(orgId)}/webhooks`,
  );
  const { items } = normalizeItems<unknown>(result);
  return {
    items: items.map(normalizeWebhook).filter((w) => w.id.length > 0),
  };
}

export async function createWebhook(
  orgId: string,
  body: { url: string; events: string[] },
  idempotencyKey?: string,
): Promise<WebhookCreated> {
  const result = await devApiRequest<unknown>(
    `/dev/v1/organizations/${seg(orgId)}/webhooks`,
    {
      method: "POST",
      body: { url: body.url, events: body.events },
      idempotencyKey,
    },
  );
  const record = asRecord(result);
  const endpointRecord =
    record["endpoint"] !== null && typeof record["endpoint"] === "object"
      ? (record["endpoint"] as Record<string, unknown>)
      : record;
  const secret = pickString(record, [
    "secret",
    "signingSecret",
    "signing_secret",
    "secretOnce",
  ]);
  return {
    endpoint: normalizeWebhook(endpointRecord),
    secret,
  };
}

export async function deleteWebhook(
  orgId: string,
  endpointId: string,
): Promise<Record<string, unknown>> {
  return devApiRequest<Record<string, unknown>>(
    `/dev/v1/organizations/${seg(orgId)}/webhooks/${seg(endpointId)}`,
    { method: "DELETE" },
  );
}

export async function testWebhook(
  orgId: string,
  endpointId: string,
): Promise<WebhookTestResult> {
  const result = await devApiRequest<unknown>(
    `/dev/v1/organizations/${seg(orgId)}/webhooks/${seg(endpointId)}/test`,
    { method: "POST", body: {} },
  );
  const record = asRecord(result);
  const delivery =
    record["delivery"] !== null && typeof record["delivery"] === "object"
      ? (record["delivery"] as Record<string, unknown>)
      : record;
  return {
    ...delivery,
    id: pickString(delivery, ["id", "deliveryId"]),
    endpointId: pickString(delivery, ["endpointId", "webhookId"]) ?? endpointId,
    status: pickString(delivery, ["status", "state", "result"]),
    statusCode: pickNumber(delivery, ["statusCode", "status_code", "httpStatus"]),
    delivered:
      typeof delivery["delivered"] === "boolean"
        ? delivery["delivered"]
        : typeof delivery["ok"] === "boolean"
          ? delivery["ok"]
          : undefined,
    ok:
      typeof delivery["ok"] === "boolean"
        ? delivery["ok"]
        : typeof delivery["success"] === "boolean"
          ? delivery["success"]
          : undefined,
    attempts: pickNumber(delivery, ["attempts"]),
    attempted:
      typeof delivery["attempted"] === "boolean"
        ? delivery["attempted"]
        : undefined,
    nextAttemptAt:
      pickString(delivery, ["nextAttemptAt", "next_attempt_at"]) ?? null,
    error:
      pickString(delivery, ["error", "errorMessage", "message", "lastError"]) ??
      null,
  };
}
