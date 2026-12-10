/**
 * Typed portal client for `/dev/v1` (portal D7, ADR-0012 — this is the
 * *portal client* `@agentstore/sdk`, not the agent-authoring SDK).
 *
 * Zero-dependency fetch client for browsers and Node ≥18:
 * - `Authorization: Bearer <token>` when a token is configured (the
 *   token is never included in error messages — server details are
 *   redacted before being surfaced).
 * - problem+json errors become {@link PortalClientError} with the
 *   server `code` preserved.
 * - Mutations send an `Idempotency-Key` so retries are safe to replay.
 *
 * Endpoints mirror apps/api routes (devReleases/devAgents/devEvals):
 * releases, resumable uploads (session → parts → complete), preview
 * tokens, and eval suites/runs. Signing stays with the caller (the CLI
 * `submit` verb signs locally); this client carries the envelope the
 * server expects: `{ keyId, alg: "ed25519", sig: <base64> }`.
 */

export interface SignatureEnvelope {
  keyId: string;
  alg: string;
  sig: string;
}

export interface OrgRelease {
  id: string;
  slug: string;
  version: string;
  state: string;
  contentHash: string;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

export interface SubmitReleaseResult {
  status: "stored" | "unchanged";
  id: string;
  releaseId: string;
  slug: string;
  version: string;
  state: string;
  contentHash: string;
  archiveHash: string | null;
  entryCount: number | null;
  filesStored: number;
  [key: string]: unknown;
}

export interface UploadSession {
  id: string;
  uploadId: string;
  organizationId?: string;
  filename?: string;
  totalSize?: number;
  partSize: number;
  status?: string;
  expiresAt?: string;
  [key: string]: unknown;
}

export interface UploadPartResult {
  partNumber: number;
  sha256: string;
  size: number;
  [key: string]: unknown;
}

export interface PreviewTokenResult {
  id: string;
  token: string;
  expiresAt: string;
  [key: string]: unknown;
}

export interface EvalSuite {
  id: string;
  slug?: string;
  name?: string;
  [key: string]: unknown;
}

export interface AgentStoreDevClientOptions {
  baseUrl: string;
  token?: string | undefined;
  fetchFn?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
}

const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_PART_SIZE = 4 * 1024 * 1024;

/** problem+json error with the server's stable code; messages never contain the token. */
export class PortalClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, detail: string) {
    super(detail);
    this.name = "PortalClientError";
    this.status = status;
    this.code = code;
  }
}

/** Strip the presented token (and Bearer / ask_live_ shapes) from display strings. */
export function redactSecret(text: string, secret?: string): string {
  let out = text;
  if (secret !== undefined && secret.length > 0) out = out.split(secret).join("[REDACTED]");
  out = out.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]");
  out = out.replace(/\bask_live_[A-Za-z0-9_-]+/g, "[REDACTED]");
  return out;
}

function newIdempotencyKey(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `${Date.now()}-${Math.random()}`;
}

function fieldsSuffix(payload: unknown): string {
  if (payload === null || typeof payload !== "object") return "";
  const fields = (payload as Record<string, unknown>)["fields"];
  if (!Array.isArray(fields) || fields.length === 0) return "";
  const parts = fields
    .filter((f): f is Record<string, unknown> => f !== null && typeof f === "object")
    .map((f) => `${String(f["path"] ?? "body")}: ${String(f["message"] ?? "")}`)
    .filter((s) => s.length > 2);
  return parts.length > 0 ? ` (${parts.join("; ")})` : "";
}

export class AgentStoreDevClient {
  readonly baseUrl: string;
  private readonly tokenValue: string | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: AgentStoreDevClientOptions) {
    const base = options.baseUrl.trim().replace(/\/+$/, "");
    if (base.length === 0) throw new PortalClientError(0, "invalid_argument", "baseUrl is required");
    this.baseUrl = base;
    this.tokenValue = options.token !== undefined && options.token.length > 0 ? options.token : undefined;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private orgPath(orgId: string): string {
    return `/dev/v1/organizations/${encodeURIComponent(orgId)}`;
  }

  private async request(
    method: string,
    pathAndQuery: string,
    options: { json?: unknown; raw?: Uint8Array; idempotencyKey?: boolean } = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.tokenValue !== undefined) headers["authorization"] = `Bearer ${this.tokenValue}`;
    let body: string | Uint8Array<ArrayBuffer> | undefined;
    if (options.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.json);
    }
    if (options.raw !== undefined) {
      headers["content-type"] = "application/octet-stream";
      body = new Uint8Array(options.raw);
    }
    if (options.idempotencyKey === true) headers["idempotency-key"] = newIdempotencyKey();

    let response: Response;
    try {
      const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(this.timeoutMs)
        : undefined;
      response = await this.fetchFn(`${this.baseUrl}${pathAndQuery}`, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (err) {
      throw new PortalClientError(
        0,
        "portal_unreachable",
        redactSecret(
          `could not reach the portal API at ${this.baseUrl} (${err instanceof Error ? err.message : String(err)})`,
          this.tokenValue,
        ),
      );
    }
    const text = typeof response.text === "function" ? await response.text() : "";
    let payload: unknown = null;
    if (text.length > 0) {
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        payload = null;
      }
    }
    if (!response.ok) {
      const record = (payload !== null && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
      const nested = (record["error"] !== null && typeof record["error"] === "object"
        ? (record["error"] as Record<string, unknown>)
        : {});
      const code = typeof record["code"] === "string" ? record["code"]
        : typeof nested["code"] === "string" ? nested["code"]
        : `http_${response.status}`;
      const detailRaw = typeof record["detail"] === "string" ? record["detail"]
        : typeof nested["message"] === "string" ? nested["message"]
        : `request failed with HTTP ${response.status}`;
      throw new PortalClientError(response.status, code, redactSecret(`${detailRaw}${fieldsSuffix(payload)}`, this.tokenValue));
    }
    return payload;
  }

  /* ------------------------------ releases ------------------------------ */

  async listReleases(orgId: string): Promise<{ items: OrgRelease[] }> {
    const payload = (await this.request("GET", `${this.orgPath(orgId)}/releases`)) as { items?: OrgRelease[] } | null;
    return { items: Array.isArray(payload?.items) ? payload.items : [] };
  }

  /** Direct manifest submission (POST /releases). The server requires a valid envelope. */
  async submitReleaseManifest(
    orgId: string,
    input: { manifest: unknown; envelope: SignatureEnvelope },
  ): Promise<SubmitReleaseResult> {
    return (await this.request("POST", `${this.orgPath(orgId)}/releases`, {
      json: { manifest: input.manifest, envelope: input.envelope },
      idempotencyKey: true,
    })) as SubmitReleaseResult;
  }

  /* ------------------------------ uploads ------------------------------ */

  async createUploadSession(
    orgId: string,
    input: { filename: string; totalSize: number; partSize?: number | undefined },
  ): Promise<UploadSession> {
    const payload = (await this.request("POST", `${this.orgPath(orgId)}/uploads`, {
      json: {
        filename: input.filename,
        totalSize: input.totalSize,
        ...(input.partSize !== undefined ? { partSize: input.partSize } : {}),
      },
      idempotencyKey: true,
    })) as Record<string, unknown> | null;
    const idRaw = payload?.["uploadId"] ?? payload?.["id"];
    if (typeof idRaw !== "string" || idRaw.length === 0) {
      throw new PortalClientError(0, "portal_unexpected_response", "upload session response did not include an upload id");
    }
    const partSizeRaw = payload?.["partSize"];
    return {
      ...(payload as UploadSession),
      id: idRaw,
      uploadId: idRaw,
      partSize: typeof partSizeRaw === "number" && partSizeRaw > 0 ? partSizeRaw : (input.partSize ?? DEFAULT_PART_SIZE),
    };
  }

  async putPart(
    orgId: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
  ): Promise<UploadPartResult> {
    return (await this.request(
      "PUT",
      `${this.orgPath(orgId)}/uploads/${encodeURIComponent(uploadId)}/parts/${partNumber}`,
      { raw: bytes },
    )) as UploadPartResult;
  }

  /** Complete an upload session; the server assembles the parts and stores the release. */
  async completeUpload(
    orgId: string,
    uploadId: string,
    envelope?: SignatureEnvelope | undefined,
  ): Promise<SubmitReleaseResult> {
    return (await this.request("POST", `${this.orgPath(orgId)}/uploads/${encodeURIComponent(uploadId)}/complete`, {
      json: envelope !== undefined ? { envelope } : {},
      idempotencyKey: true,
    })) as SubmitReleaseResult;
  }

  /** Full chunked-upload helper: session → PUT parts (server partSize) → complete with envelope. */
  async uploadAndComplete(
    orgId: string,
    bytes: Uint8Array,
    envelope: SignatureEnvelope,
    options: { filename?: string | undefined; partSize?: number | undefined } = {},
  ): Promise<SubmitReleaseResult> {
    if (bytes.byteLength === 0) {
      throw new PortalClientError(0, "invalid_argument", "cannot upload an empty body");
    }
    const session = await this.createUploadSession(orgId, {
      filename: options.filename ?? "agent.zip",
      totalSize: bytes.byteLength,
      partSize: options.partSize ?? DEFAULT_PART_SIZE,
    });
    let partNumber = 0;
    for (let offset = 0; offset < bytes.byteLength; offset += session.partSize) {
      partNumber += 1;
      await this.putPart(orgId, session.uploadId, partNumber, bytes.subarray(offset, offset + session.partSize));
    }
    return this.completeUpload(orgId, session.uploadId, envelope);
  }

  /* --------------------------- preview + evals --------------------------- */

  async createPreviewToken(
    orgId: string,
    slug: string,
    options: { version?: string | undefined; ttlMinutes?: number | undefined } = {},
  ): Promise<PreviewTokenResult> {
    const body: Record<string, unknown> = {};
    if (options.version !== undefined) body["version"] = options.version;
    if (options.ttlMinutes !== undefined) body["ttlMinutes"] = options.ttlMinutes;
    return (await this.request(
      "POST",
      `${this.orgPath(orgId)}/agents/${encodeURIComponent(slug)}/preview-tokens`,
      { json: body, idempotencyKey: true },
    )) as PreviewTokenResult;
  }

  async listEvalSuites(orgId: string): Promise<{ items: EvalSuite[] }> {
    const payload = (await this.request("GET", `${this.orgPath(orgId)}/eval-suites`)) as { items?: EvalSuite[] } | null;
    return { items: Array.isArray(payload?.items) ? payload.items : [] };
  }

  async runEvalSuite(
    orgId: string,
    slug: string,
    input: { suiteId?: string | undefined; suiteSlug?: string | undefined; version?: string | undefined } = {},
  ): Promise<Record<string, unknown>> {
    const body: Record<string, unknown> = {};
    if (input.suiteId !== undefined) body["suiteId"] = input.suiteId;
    if (input.suiteSlug !== undefined) body["suiteSlug"] = input.suiteSlug;
    if (input.version !== undefined) body["version"] = input.version;
    return (await this.request(
      "POST",
      `${this.orgPath(orgId)}/agents/${encodeURIComponent(slug)}/eval-runs`,
      { json: body, idempotencyKey: true },
    )) as Record<string, unknown>;
  }
}
