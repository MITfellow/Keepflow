/**
 * Portal D7 client core for the bare top-level verbs (ADR-0012):
 * `validate|pack|submit|status|preview-link|test` are the remote
 * `/dev/v1` surface; `agent …` authoring verbs stay in cli.ts/emulator.
 *
 * - Base URL: `--api-url` ?? `$AGENTSTORE_API_URL` ?? `http://127.0.0.1:8080`.
 * - Token: `--token` ?? `$AGENTSTORE_TOKEN`, sent as `Authorization: Bearer …`.
 *   The token is never printed, logged, or included in error messages
 *   (server details are passed through `redactSecret` first). OIDC token
 *   exchange is a separate backend slice — this client never mints tokens.
 * - `validateManifest` is LOCAL ONLY (read + JSON parse) and says so;
 *   server-side package validation (`apps/api/src/catalog/validate.ts`)
 *   remains authoritative.
 * - `pack` writes ZIPs with the stdlib only (`node:zlib` deflateRaw +
 *   manual local/central headers — this package has no zip dependency).
 * - `submit` follows the D3 resumable-upload flow: create session →
 *   PUT 4 MiB parts → POST complete with a signing envelope. When a
 *   `--sign-key <pem>` is supplied, the manifest (`agent.json` inside the
 *   zip) is signed locally with Ed25519 over canonical JSON (keys sorted
 *   recursively, no whitespace — replicated from
 *   `apps/api/src/catalog/canonical.ts` so the bytes match the server).
 *   The derived keyId is the first 16 hex chars of SHA-256 over the
 *   public-key PEM, exactly as `registerSigningKey` derives it server-side.
 */
import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";

import { CliError } from "./errors.js";

export const DEFAULT_API_URL = "http://127.0.0.1:8080";
export const PART_SIZE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export type PortalFetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface SignatureEnvelope {
  keyId: string;
  alg: string;
  sig: string; // base64
}

export interface PortalClientOptions {
  baseUrl?: string;
  token?: string;
  fetchFn?: PortalFetchFn;
  timeoutMs?: number;
}

export interface ResolvePortalSettingsInput {
  apiUrlFlag?: string | undefined;
  tokenFlag?: string | undefined;
  env?: Record<string, string | undefined> | undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

/** Flag ?? env ?? default for base URL and token. Empty strings count as unset. */
export function resolvePortalSettings(input: ResolvePortalSettingsInput): { baseUrl: string; token?: string } {
  const env = input.env ?? {};
  const baseUrl = (nonEmpty(input.apiUrlFlag) ?? nonEmpty(env["AGENTSTORE_API_URL"]) ?? DEFAULT_API_URL).replace(/\/+$/, "");
  const token = nonEmpty(input.tokenFlag) ?? nonEmpty(env["AGENTSTORE_TOKEN"]);
  return { baseUrl, ...(token !== undefined ? { token } : {}) };
}

/** Remove the presented token (and Bearer / ask_live_ shapes) from any display string. */
export function redactSecret(text: string, secret?: string): string {
  let out = text;
  if (secret !== undefined && secret.length > 0) out = out.split(secret).join("[REDACTED]");
  out = out.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]");
  out = out.replace(/\bask_live_[A-Za-z0-9_-]+/g, "[REDACTED]");
  return out;
}

/* ------------------------- canonical JSON + signing ------------------------- */

/** Replicated from apps/api/src/catalog/canonical.ts (server is authoritative). */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new CliError("invalid_argument", "canonicalJson: non-finite number in manifest");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  throw new CliError("invalid_argument", `canonicalJson: unsupported manifest value of type ${typeof value}`);
}

/** Server-side keyId derivation (catalog/releases.ts registerSigningKey). */
export function keyIdForPublicKeyPem(publicKeyPem: string): string {
  return createHash("sha256").update(publicKeyPem, "utf8").digest("hex").slice(0, 16);
}

export function deriveKeyIdFromPrivateKeyPem(privateKeyPem: string): string {
  let key: ReturnType<typeof createPublicKey>;
  try {
    key = createPublicKey(createPrivateKey(privateKeyPem));
  } catch {
    throw new CliError("signing_key_invalid", "signing key file is not a valid PEM private key");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new CliError("signing_key_invalid", "signing key must be an Ed25519 private key");
  }
  const publicKeyPem = key.export({ type: "spki", format: "pem" }).toString();
  return keyIdForPublicKeyPem(publicKeyPem);
}

/** Sign canonical manifest JSON locally (Ed25519, node:crypto). */
export function signManifestCanonical(
  manifest: unknown,
  privateKeyPem: string,
  keyId?: string,
): SignatureEnvelope {
  let key: ReturnType<typeof createPrivateKey>;
  try {
    key = createPrivateKey(privateKeyPem);
  } catch {
    throw new CliError("signing_key_invalid", "signing key file is not a valid PEM private key");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new CliError("signing_key_invalid", "signing key must be an Ed25519 private key");
  }
  const sig = cryptoSign(null, Buffer.from(canonicalJson(manifest), "utf8"), key);
  return { keyId: keyId ?? deriveKeyIdFromPrivateKeyPem(privateKeyPem), alg: "ed25519", sig: sig.toString("base64") };
}

/* ------------------------------ ZIP (stdlib) ------------------------------ */

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = (CRC_TABLE[(crc ^ (data[i] as number)) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntryInput {
  name: string;
  data: Buffer;
}

/** Deterministic ZIP writer (fixed DOS date, sorted by caller). Method 8 deflate, 0 stored for empty. */
export function createZip(entries: readonly ZipEntryInput[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  const dosTime = 0;
  const dosDate = 0x21; // 1980-01-01
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const method = entry.data.length === 0 ? 0 : 8;
    const compressed = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x800, 6); // UTF-8 flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localChunks.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBytes);

    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralSize = centralChunks.reduce((sum, c) => sum + c.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localChunks, ...centralChunks, end]);
}

/** Minimal ZIP reader via the central directory (methods 0 stored, 8 deflate). */
export function readZipEntries(bytes: Buffer): Map<string, Buffer> {
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0; i -= 1) {
    if (bytes.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new CliError("archive_invalid", "not a ZIP archive (end-of-central-directory not found)");
  const count = bytes.readUInt16LE(eocd + 10);
  let pos = bytes.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  for (let n = 0; n < count; n += 1) {
    if (bytes.readUInt32LE(pos) !== 0x02014b50) {
      throw new CliError("archive_invalid", "corrupt ZIP central directory");
    }
    const method = bytes.readUInt16LE(pos + 10);
    const compressedSize = bytes.readUInt32LE(pos + 20);
    const nameLen = bytes.readUInt16LE(pos + 28);
    const extraLen = bytes.readUInt16LE(pos + 30);
    const commentLen = bytes.readUInt16LE(pos + 32);
    const localOffset = bytes.readUInt32LE(pos + 42);
    const name = bytes.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    if (bytes.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new CliError("archive_invalid", `corrupt ZIP local header for ${name}`);
    }
    const localNameLen = bytes.readUInt16LE(localOffset + 26);
    const localExtraLen = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = inflateRawSync(compressed);
    else throw new CliError("archive_invalid", `unsupported ZIP compression method ${method} for ${name}`);
    entries.set(name, data);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export function extractManifestFromZip(bytes: Buffer): unknown {
  const entries = readZipEntries(bytes);
  const raw = entries.get("agent.json");
  if (raw === undefined) {
    throw new CliError("manifest_missing", "archive root must contain agent.json");
  }
  try {
    return JSON.parse(raw.toString("utf8")) as unknown;
  } catch {
    throw new CliError("manifest_invalid", "agent.json is not valid JSON");
  }
}

/* ------------------------------ local helpers ------------------------------ */

export interface ValidateManifestResult {
  path: string;
  manifest: Record<string, unknown>;
  /** Always true: this check ran locally, no server validation was performed. */
  local: true;
}

export interface PackResult {
  zipPath: string;
  bytes: Buffer;
  entries: string[];
  /** Set when agentstore.manifest.json was packed as agent.json. */
  manifestSource?: string;
}

const PACK_SKIP_DIRS: ReadonlySet<string> = new Set([
  "node_modules", ".git", "dist", "build", "coverage", "__pycache__", ".next", ".agentstore",
]);
const SAFE_ENTRY_PATH = /^[A-Za-z0-9._/-]+$/;

function collectPackFiles(
  dir: string,
  base: string,
  out: { name: string; file: string }[],
  excludeFile?: string,
): void {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (excludeFile !== undefined && full === excludeFile) continue;
    if (entry.isDirectory()) {
      if (PACK_SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      collectPackFiles(full, base, out, excludeFile);
    } else if (entry.isFile()) {
      if (entry.name.startsWith(".")) continue;
      const rel = path.relative(base, full).split(path.sep).join("/");
      if (!SAFE_ENTRY_PATH.test(rel)) {
        throw new CliError(
          "pack_path_invalid",
          `cannot pack ${rel}: entry paths must match [A-Za-z0-9._/-] (the server archive rejects other characters)`,
        );
      }
      out.push({ name: rel, file: full });
    }
  }
}

function problemFields(payload: unknown): string {
  if (payload === null || typeof payload !== "object") return "";
  const record = payload as Record<string, unknown>;
  const fields = record["fields"];
  if (!Array.isArray(fields) || fields.length === 0) return "";
  const parts = fields
    .filter((f): f is Record<string, unknown> => f !== null && typeof f === "object")
    .map((f) => `${String(f["path"] ?? "body")}: ${String(f["message"] ?? "")}`)
    .filter((s) => s.length > 2);
  return parts.length > 0 ? ` (${parts.join("; ")})` : "";
}

/* ------------------------------ client ------------------------------ */

export interface SubmitOptions {
  orgId: string;
  keyId?: string | undefined;
  signature?: string | undefined;
  signKeyPath?: string | undefined;
  envelope?: SignatureEnvelope | undefined;
  partSize?: number | undefined;
}

export interface ReleaseListItem {
  id?: unknown;
  slug?: unknown;
  version?: unknown;
  state?: unknown;
  contentHash?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  [key: string]: unknown;
}

export interface PreviewLinkResult {
  id?: unknown;
  token?: unknown;
  expiresAt?: unknown;
  [key: string]: unknown;
}

export class PortalClient {
  readonly baseUrl: string;
  private readonly tokenValue: string | undefined;
  private readonly fetchFn: PortalFetchFn;
  private readonly timeoutMs: number;

  constructor(options: PortalClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
    this.tokenValue = nonEmpty(options.token);
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private requireToken(): string {
    if (this.tokenValue === undefined) {
      throw new CliError(
        "portal_token_missing",
        "no API token: pass --token or set AGENTSTORE_TOKEN (the CLI does not mint tokens; OIDC exchange is a separate backend slice)",
      );
    }
    return this.tokenValue;
  }

  private requireOrg(orgId: string | undefined): string {
    const org = nonEmpty(orgId);
    if (org === undefined) {
      throw new CliError("invalid_argument", "--org <organizationId> is required for this portal command");
    }
    return org;
  }

  private orgPath(orgId: string): string {
    return `/dev/v1/organizations/${encodeURIComponent(orgId)}`;
  }

  private async request(
    method: string,
    pathAndQuery: string,
    options: { json?: unknown; raw?: Uint8Array; idempotencyKey?: boolean } = {},
  ): Promise<unknown> {
    const token = this.requireToken();
    const headers: Record<string, string> = {
      accept: "application/json",
      authorization: `Bearer ${token}`,
    };
    let body: string | Uint8Array | undefined;
    if (options.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.json);
    }
    if (options.raw !== undefined) {
      headers["content-type"] = "application/octet-stream";
      body = options.raw;
    }
    if (options.idempotencyKey === true) {
      headers["idempotency-key"] = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
    }
    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}${pathAndQuery}`, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new CliError(
        "portal_unreachable",
        redactSecret(
          `could not reach the portal API at ${this.baseUrl} (${err instanceof Error ? err.message : String(err)})`,
          token,
        ),
      );
    }
    const text = await response.text();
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
        : {}) as Record<string, unknown>;
      const code = typeof record["code"] === "string" ? record["code"]
        : typeof nested["code"] === "string" ? nested["code"]
        : `http_${response.status}`;
      const detailRaw = typeof record["detail"] === "string" ? record["detail"]
        : typeof nested["message"] === "string" ? nested["message"]
        : `request failed with HTTP ${response.status}`;
      throw new CliError(code, redactSecret(`${detailRaw}${problemFields(payload)}`, token));
    }
    return payload;
  }

  /** LOCAL check only: read the file (or agent.json in a dir) and JSON-parse it. */
  validateManifest(manifestPath: string): ValidateManifestResult {
    let file = path.resolve(manifestPath);
    if (existsSync(file) && statSync(file).isDirectory()) {
      const agentJson = path.join(file, "agent.json");
      const scaffold = path.join(file, "agentstore.manifest.json");
      if (existsSync(agentJson)) file = agentJson;
      else if (existsSync(scaffold)) file = scaffold;
      else throw new CliError("manifest_not_found", `no agent.json or agentstore.manifest.json found in directory ${file}`);
    }
    if (!existsSync(file)) {
      throw new CliError("manifest_not_found", `manifest not found: ${file}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    } catch {
      throw new CliError("manifest_invalid_json", `${file} is not valid JSON (local check only)`);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CliError("manifest_invalid_json", `${file} must contain a JSON object (local check only)`);
    }
    return { path: file, manifest: parsed as Record<string, unknown>, local: true };
  }

  /** Pack a directory (or verify/copy an existing .zip) into a ZIP containing agent.json at the root. */
  pack(inputPath: string, options: { outPath?: string | undefined; cwd?: string | undefined } = {}): PackResult {
    const cwd = options.cwd ?? process.cwd();
    const input = path.resolve(cwd, inputPath);
    if (!existsSync(input)) {
      throw new CliError("pack_input_not_found", `pack input not found: ${input}`);
    }
    const stat = statSync(input);
    if (stat.isFile()) {
      if (!input.toLowerCase().endsWith(".zip")) {
        throw new CliError("invalid_argument", `pack expects a directory or a .zip file, got file: ${input}`);
      }
      const bytes = readFileSync(input);
      const entries = readZipEntries(bytes);
      if (!entries.has("agent.json")) {
        throw new CliError("manifest_missing", "archive root must contain agent.json");
      }
      const zipPath = options.outPath !== undefined ? path.resolve(cwd, options.outPath) : input;
      if (zipPath !== input) writeFileSync(zipPath, bytes);
      return { zipPath, bytes, entries: [...entries.keys()].sort() };
    }
    if (!stat.isDirectory()) {
      throw new CliError("invalid_argument", `pack expects a directory or a .zip file: ${input}`);
    }
    const files: { name: string; file: string }[] = [];
    // Never pack a previous --out zip that lives inside the source tree.
    const excludedOut = options.outPath !== undefined ? path.resolve(cwd, options.outPath) : undefined;
    collectPackFiles(input, input, files, excludedOut);
    const zipEntries: ZipEntryInput[] = files.map((f) => ({ name: f.name, data: readFileSync(f.file) }));
    let manifestSource: string | undefined;
    if (!zipEntries.some((e) => e.name === "agent.json")) {
      const idx = zipEntries.findIndex((e) => e.name === "agentstore.manifest.json");
      if (idx >= 0) {
        const renamed = zipEntries[idx] as ZipEntryInput;
        zipEntries[idx] = { name: "agent.json", data: renamed.data };
        manifestSource = "agentstore.manifest.json (packed as agent.json)";
      } else {
        throw new CliError(
          "manifest_missing",
          `no agent.json at the root of ${input} (looked for agent.json, then agentstore.manifest.json to pack as agent.json)`,
        );
      }
    }
    zipEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const bytes = createZip(zipEntries);
    const zipPath = options.outPath !== undefined
      ? path.resolve(cwd, options.outPath)
      : path.join(path.dirname(input), `${path.basename(input)}.zip`);
    mkdirSync(path.dirname(zipPath), { recursive: true });
    writeFileSync(zipPath, bytes);
    return {
      zipPath,
      bytes,
      entries: zipEntries.map((e) => e.name),
      ...(manifestSource !== undefined ? { manifestSource } : {}),
    };
  }

  /**
   * Chunked submit: POST uploads session → PUT parts (4 MiB default) →
   * POST complete with the signing envelope (which stores the release).
   */
  async submit(zipPath: string, options: SubmitOptions): Promise<unknown> {
    this.requireToken();
    const orgId = this.requireOrg(options.orgId);
    const input = path.resolve(zipPath);
    if (!existsSync(input)) throw new CliError("pack_input_not_found", `submit zip not found: ${input}`);
    const bytes = readFileSync(input);

    let envelope: SignatureEnvelope;
    if (options.envelope !== undefined) {
      envelope = options.envelope;
    } else if (options.signKeyPath !== undefined) {
      const keyFile = path.resolve(options.signKeyPath);
      if (!existsSync(keyFile)) throw new CliError("signing_key_not_found", `signing key not found: ${keyFile}`);
      const manifest = extractManifestFromZip(bytes);
      envelope = signManifestCanonical(manifest, readFileSync(keyFile, "utf8"), options.keyId);
    } else if (options.signature !== undefined) {
      const keyId = nonEmpty(options.keyId);
      if (keyId === undefined) {
        throw new CliError("invalid_argument", "--key-id is required when passing --signature");
      }
      envelope = { keyId, alg: "ed25519", sig: options.signature };
    } else {
      throw new CliError(
        "signature_missing",
        "a signature envelope is required to submit: pass --sign-key <ed25519-private-key.pem> (signs agent.json locally) or --key-id <id> --signature <base64>",
      );
    }

    const requestedPartSize = options.partSize ?? PART_SIZE_BYTES;
    const sessionPayload = (await this.request("POST", `${this.orgPath(orgId)}/uploads`, {
      json: { filename: path.basename(input), totalSize: bytes.length, partSize: requestedPartSize },
      idempotencyKey: true,
    })) as Record<string, unknown> | null;
    const uploadIdRaw = sessionPayload?.["uploadId"] ?? sessionPayload?.["id"];
    if (typeof uploadIdRaw !== "string" || uploadIdRaw.length === 0) {
      throw new CliError("portal_unexpected_response", "upload session response did not include an upload id");
    }
    const partSizeRaw = sessionPayload?.["partSize"];
    const partSize = typeof partSizeRaw === "number" && Number.isInteger(partSizeRaw) && partSizeRaw > 0
      ? partSizeRaw
      : requestedPartSize;

    let partNumber = 0;
    for (let offset = 0; offset < bytes.length; offset += partSize) {
      partNumber += 1;
      const slice = bytes.subarray(offset, Math.min(offset + partSize, bytes.length));
      await this.request(
        "PUT",
        `${this.orgPath(orgId)}/uploads/${encodeURIComponent(uploadIdRaw)}/parts/${partNumber}`,
        { raw: new Uint8Array(slice) },
      );
    }
    if (partNumber === 0) {
      throw new CliError("invalid_argument", `submit zip is empty: ${input}`);
    }
    return this.request("POST", `${this.orgPath(orgId)}/uploads/${encodeURIComponent(uploadIdRaw)}/complete`, {
      json: { envelope },
      idempotencyKey: true,
    });
  }

  /** GET the org release list, filtered to one slug when given. */
  async status(slug: string | undefined, options: { orgId: string }): Promise<ReleaseListItem[]> {
    const orgId = this.requireOrg(options.orgId);
    const payload = (await this.request("GET", `${this.orgPath(orgId)}/releases`)) as Record<string, unknown> | null;
    const itemsRaw = payload?.["items"];
    const items = Array.isArray(itemsRaw) ? (itemsRaw as ReleaseListItem[]) : [];
    if (slug === undefined || slug.length === 0) return items;
    return items.filter((item) => item["slug"] === slug);
  }

  /** POST a preview token for an org agent; returns id/token/expiresAt. */
  async previewLink(
    slug: string,
    options: { orgId: string; version?: string | undefined; ttlMinutes?: number | undefined },
  ): Promise<PreviewLinkResult> {
    const orgId = this.requireOrg(options.orgId);
    if (nonEmpty(slug) === undefined) throw new CliError("invalid_argument", "usage: agentstore preview-link <slug> --org <organizationId>");
    const body: Record<string, unknown> = {};
    if (options.version !== undefined) body["version"] = options.version;
    if (options.ttlMinutes !== undefined) body["ttlMinutes"] = options.ttlMinutes;
    const payload = (await this.request(
      "POST",
      `${this.orgPath(orgId)}/agents/${encodeURIComponent(slug)}/preview-tokens`,
      { json: body, idempotencyKey: true },
    )) as PreviewLinkResult | null;
    return payload ?? {};
  }

  /** Remote playground test: POST a dry-run playground run for an org agent. */
  async remoteTest(
    slug: string,
    options: { orgId: string; task?: string | undefined; version?: string | undefined },
  ): Promise<unknown> {
    const orgId = this.requireOrg(options.orgId);
    if (nonEmpty(slug) === undefined) throw new CliError("invalid_argument", "usage: agentstore test <slug> --org <organizationId> [--task TEXT]");
    const body: Record<string, unknown> = {
      task: nonEmpty(options.task) ?? "CLI smoke test (dry-run)",
      mode: "dry-run",
    };
    if (options.version !== undefined) body["version"] = options.version;
    return this.request(
      "POST",
      `${this.orgPath(orgId)}/agents/${encodeURIComponent(slug)}/playground-runs`,
      { json: body, idempotencyKey: true },
    );
  }
}

export const PORTAL_VERB_USAGE: Record<string, string> = {
  validate: "agentstore validate <manifestPath>",
  pack: "agentstore pack <dir|zip> [--out FILE]",
  submit: "agentstore submit <zip> --org <organizationId> (--sign-key <pem> | --key-id <id> --signature <base64>)",
  status: "agentstore status [slug] --org <organizationId>",
  "preview-link": "agentstore preview-link <slug> --org <organizationId> [--version V]",
  test: "agentstore test <slug> --org <organizationId> [--task TEXT] [--version V]   (remote playground dry-run; local emulator is `agentstore agent test`)",
};

export function portalVerbHelp(verb: string): string {
  const usage = PORTAL_VERB_USAGE[verb] ?? `agentstore ${verb}`;
  return `${usage}

Remote portal commands use --api-url (default $AGENTSTORE_API_URL or
${DEFAULT_API_URL}) and --token (default $AGENTSTORE_TOKEN), sent as a
Bearer authorization header and never printed. validate and pack are
local-only and labelled so.`;
}
