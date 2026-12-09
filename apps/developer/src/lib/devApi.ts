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

function apiBaseUrl(): string {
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
