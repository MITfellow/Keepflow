import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, asc, eq, gt, isNotNull, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { uploadParts, uploadSessions } from "../db/schema.js";
import { assertMember, assertWriteRole } from "./devListings.js";

/**
 * Resumable multipart ZIP uploads (D3): a session row per upload,
 * part bytes on disk under UPLOAD_DIR/<session id>/part-<n>.bin, and
 * one upload_parts row per part (SHA-256 + size). Tenancy is enforced
 * here (org-scoped session lookup → 404 cross-org); write-role checks
 * live in the route for the actor-less helpers (putPart /
 * completeUploadBytes / getUpload) and in createUploadSession, which
 * receives the actor. Buffers are assembled in memory on completion
 * (archives are capped at 50 MiB downstream anyway).
 */

export const UPLOAD_DIR = process.env.UPLOAD_DIR ?? path.join(tmpdir(), "agentstore-uploads");

const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_ASSEMBLED_BYTES = 50 * 1024 * 1024;
const DEFAULT_PART_SIZE = 4 * 1024 * 1024;
const MIN_PART_SIZE = 1024 * 1024;
const MAX_PART_SIZE = 8 * 1024 * 1024;
const MAX_ACTIVE_SESSIONS = 5;
const MAX_PART_NUMBER = 10_000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface UploadField {
  path: string;
  issue?: string;
  message: string;
}

export class UploadError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields?: UploadField[];
  constructor(status: number, code: string, detail: string, fields?: UploadField[]) {
    super(detail);
    this.name = "UploadError";
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

function uploadRoot(): string {
  const fromEnv = process.env.UPLOAD_DIR?.trim();
  return fromEnv ? fromEnv : UPLOAD_DIR;
}

function sessionDir(sessionId: string): string {
  if (!UUID_RE.test(sessionId)) {
    throw new UploadError(404, "not_found", "Upload not found.");
  }
  return path.join(uploadRoot(), sessionId);
}

function partPath(sessionId: string, partNumber: number): string {
  return path.join(sessionDir(sessionId), `part-${partNumber}.bin`);
}

export type UploadSessionRow = typeof uploadSessions.$inferSelect;
export type UploadPartRow = typeof uploadParts.$inferSelect;

function notFound(): UploadError {
  return new UploadError(404, "not_found", "Upload not found.");
}

async function findSession(db: Db, orgId: string, uploadId: string): Promise<UploadSessionRow> {
  if (!UUID_RE.test(uploadId)) throw notFound();
  const rows = await db
    .select()
    .from(uploadSessions)
    .where(and(eq(uploadSessions.id, uploadId), eq(uploadSessions.organizationId, orgId)));
  const row = rows[0];
  if (!row) throw notFound();
  return row;
}

export interface CreateUploadSessionInput {
  orgId: string;
  actorId: string;
  filename: string;
  totalSize: number;
  partSize?: number;
}

/**
 * Open an upload session. Quotas: ≤512 MiB total (413 otherwise) and
 * at most 5 live (open + unexpired) sessions per org (429). Part size
 * defaults to 4 MiB and is clamped to 1–8 MiB. Sessions expire in 24h.
 */
export async function createUploadSession(
  db: Db,
  input: CreateUploadSessionInput,
): Promise<UploadSessionRow> {
  const member = await assertMember(db, input.orgId, input.actorId);
  assertWriteRole(member);

  const filename = input.filename.trim();
  if (!filename || filename.length > 500) {
    throw new UploadError(422, "validation_failed", "A filename is required.", [
      { path: "filename", issue: "filename_invalid", message: "must be 1..500 characters" },
    ]);
  }
  if (!Number.isInteger(input.totalSize) || input.totalSize <= 0) {
    throw new UploadError(422, "validation_failed", "totalSize must be a positive integer.", [
      { path: "totalSize", issue: "total_size_invalid", message: "must be a positive integer" },
    ]);
  }
  if (input.totalSize > MAX_TOTAL_BYTES) {
    throw new UploadError(413, "payload_too_large", "Uploads are limited to 512 MiB.");
  }
  let partSize = DEFAULT_PART_SIZE;
  if (input.partSize !== undefined) {
    if (!Number.isFinite(input.partSize)) {
      throw new UploadError(422, "validation_failed", "partSize must be a number.", [
        { path: "partSize", issue: "part_size_invalid", message: "must be a number of bytes" },
      ]);
    }
    partSize = Math.min(MAX_PART_SIZE, Math.max(MIN_PART_SIZE, Math.floor(input.partSize)));
  }

  const now = new Date();
  // H-1: quota count + insert in one transaction so concurrent creates
  // cannot race past the active-session cap.
  const row = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    const active = await txDb
      .select({ id: uploadSessions.id })
      .from(uploadSessions)
      .where(
        and(
          eq(uploadSessions.organizationId, input.orgId),
          eq(uploadSessions.status, "open"),
          gt(uploadSessions.expiresAt, now),
        ),
      );
    if (active.length >= MAX_ACTIVE_SESSIONS) {
      throw new UploadError(
        429,
        "upload_quota_exceeded",
        "Too many active uploads for this organization. Finish or abandon one first.",
      );
    }
    const [inserted] = await txDb
      .insert(uploadSessions)
      .values({
        organizationId: input.orgId,
        createdBy: input.actorId,
        filename,
        totalSize: input.totalSize,
        partSize,
        status: "open",
        expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
      })
      .returning();
    if (!inserted) throw new UploadError(500, "server_error", "Could not create the upload session.");
    return inserted;
  });
  await mkdir(sessionDir(row.id), { recursive: true });
  return row;
}

export interface PutPartResult {
  partNumber: number;
  sha256: string;
  size: number;
}

/**
 * Store one part (idempotent upsert by part number). The session must
 * be open, unexpired, and owned by the org — anything else is 404.
 */
export async function putPart(
  db: Db,
  input: { orgId: string; uploadId: string; partNumber: number; bytes: Buffer | Uint8Array },
): Promise<PutPartResult> {
  const session = await findSession(db, input.orgId, input.uploadId);
  if (session.status !== "open" || session.expiresAt.getTime() <= Date.now()) {
    throw notFound();
  }
  if (!Number.isInteger(input.partNumber) || input.partNumber < 1 || input.partNumber > MAX_PART_NUMBER) {
    throw new UploadError(422, "validation_failed", "partNumber must be between 1 and 10000.", [
      { path: "partNumber", issue: "part_number_invalid", message: "must be 1..10000" },
    ]);
  }
  // H-1: part number must exist within the declared upload shape.
  const expectedParts = Math.ceil(session.totalSize / session.partSize);
  if (input.partNumber > expectedParts) {
    throw new UploadError(422, "part_out_of_range", "partNumber is beyond the declared upload size.", [
      { path: "partNumber", issue: "part_out_of_range", message: `must be 1..${expectedParts}` },
    ]);
  }
  const bytes = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes);
  if (bytes.byteLength === 0) {
    throw new UploadError(422, "validation_failed", "Part bodies must not be empty.", [
      { path: "partNumber", issue: "part_empty", message: "part body is empty" },
    ]);
  }
  // H-1: a part may never exceed the session's declared part size.
  if (bytes.byteLength > session.partSize) {
    throw new UploadError(422, "part_too_large", "Part exceeds the session part size.", [
      { path: "partNumber", issue: "part_too_large", message: `must be at most ${session.partSize} bytes` },
    ]);
  }
  // H-1: cumulative bytes (replacement-adjusted) may not exceed the
  // declared totalSize, capped at 512 MiB.
  const existingParts = await db
    .select({ partNumber: uploadParts.partNumber, size: uploadParts.size })
    .from(uploadParts)
    .where(eq(uploadParts.sessionId, session.id));
  const replacedSize = existingParts.find((p) => p.partNumber === input.partNumber)?.size ?? 0;
  const cumulative =
    existingParts.reduce((sum, p) => sum + Number(p.size), 0) - Number(replacedSize) + bytes.byteLength;
  if (cumulative > Math.min(session.totalSize, MAX_TOTAL_BYTES)) {
    throw new UploadError(413, "payload_too_large", "Upload exceeds its declared total size.");
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await mkdir(sessionDir(session.id), { recursive: true });
  await writeFile(partPath(session.id, input.partNumber), bytes);
  await db
    .insert(uploadParts)
    .values({ sessionId: session.id, partNumber: input.partNumber, sha256, size: bytes.byteLength })
    .onConflictDoUpdate({
      target: [uploadParts.sessionId, uploadParts.partNumber],
      set: { sha256, size: bytes.byteLength },
    });
  return { partNumber: input.partNumber, sha256, size: bytes.byteLength };
}

export interface UploadDetail extends UploadSessionRow {
  parts: UploadPartRow[];
}

/** One session + its parts, org-scoped (404 cross-org). */
export async function getUpload(db: Db, orgId: string, id: string): Promise<UploadDetail> {
  const session = await findSession(db, orgId, id);
  const parts = await db
    .select()
    .from(uploadParts)
    .where(eq(uploadParts.sessionId, session.id))
    .orderBy(asc(uploadParts.partNumber));
  return { ...session, parts };
}

/**
 * Assemble a completed upload into a single Buffer. Parts must be
 * exactly 1..ceil(totalSize/partSize) and each file must still hash
 * to its stored SHA-256 (422 upload_incomplete / upload_corrupt
 * otherwise). Marks the session completed; the caller consumes the
 * bytes and then deletes the files via deleteUploadFiles.
 */
export async function completeUploadBytes(
  db: Db,
  input: { orgId: string; uploadId: string },
): Promise<Buffer> {
  const session = await findSession(db, input.orgId, input.uploadId);
  if (session.status !== "open") {
    throw new UploadError(422, "upload_not_open", "This upload is no longer open.");
  }
  if (session.expiresAt.getTime() <= Date.now()) throw notFound();

  const expected = Math.ceil(session.totalSize / session.partSize);
  const parts = await db
    .select()
    .from(uploadParts)
    .where(eq(uploadParts.sessionId, session.id))
    .orderBy(asc(uploadParts.partNumber));
  const byNumber = new Map(parts.map((p) => [p.partNumber, p]));
  const missing: number[] = [];
  for (let n = 1; n <= expected; n += 1) {
    if (!byNumber.has(n)) missing.push(n);
  }
  const extra = parts.filter((p) => p.partNumber < 1 || p.partNumber > expected);
  if (missing.length > 0 || extra.length > 0) {
    const detail = [
      ...(missing.length ? [`missing part(s): ${missing.join(", ")}`] : []),
      ...(extra.length ? [`unexpected part(s): ${extra.map((p) => p.partNumber).join(", ")}`] : []),
    ].join("; ");
    throw new UploadError(422, "upload_incomplete", "The upload is incomplete. Send every part, then complete it.", [
      { path: "parts", issue: "missing_parts", message: detail },
    ]);
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for (let n = 1; n <= expected; n += 1) {
    const row = byNumber.get(n);
    if (!row) throw notFound(); // unreachable: missing checked above
    let bytes: Buffer;
    try {
      bytes = await readFile(partPath(session.id, n));
    } catch {
      throw new UploadError(422, "upload_incomplete", "The upload is incomplete. Send every part, then complete it.", [
        { path: "parts", issue: "missing_parts", message: `part ${n} file is missing` },
      ]);
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== row.sha256 || bytes.byteLength !== row.size) {
      throw new UploadError(422, "upload_corrupt", "An uploaded part does not match its stored hash. Re-send it.", [
        { path: "parts", issue: "part_hash_mismatch", message: `part ${n} failed its integrity check` },
      ]);
    }
    chunks.push(bytes);
    total += bytes.byteLength;
    if (total > MAX_ASSEMBLED_BYTES) {
      throw new UploadError(413, "archive_too_large", "The assembled archive exceeds the 50 MiB limit.");
    }
  }

  const updated = await db
    .update(uploadSessions)
    .set({ status: "completed", completedAt: new Date() })
    .where(
      and(
        eq(uploadSessions.id, session.id),
        eq(uploadSessions.organizationId, input.orgId),
        eq(uploadSessions.status, "open"),
      ),
    )
    .returning({ id: uploadSessions.id });
  if (!updated[0]) {
    throw new UploadError(422, "upload_not_open", "This upload is no longer open.");
  }
  return Buffer.concat(chunks, total);
}

/** Remove a session's part files from disk (idempotent). */
export async function deleteUploadFiles(sessionId: string): Promise<void> {
  if (!UUID_RE.test(sessionId)) return;
  await rm(path.join(uploadRoot(), sessionId), { recursive: true, force: true });
}

export interface UploadSweepResult {
  expiredSessionsDeleted: number;
  completedDirsDeleted: number;
}

const COMPLETED_LEFTOVER_MS = 60 * 60 * 1000;

/**
 * H-1 sweeper: delete expired open sessions (rows cascade to
 * upload_parts; part files removed first so a failure can retry) and
 * completed-session leftover part directories older than 1h (rows are
 * kept — only the on-disk parts are reclaimed).
 */
export async function sweepExpiredUploads(db: Db, now: Date): Promise<UploadSweepResult> {
  const expired = await db
    .select({ id: uploadSessions.id })
    .from(uploadSessions)
    .where(and(eq(uploadSessions.status, "open"), lte(uploadSessions.expiresAt, now)));
  for (const row of expired) {
    await deleteUploadFiles(row.id);
    await db.delete(uploadSessions).where(eq(uploadSessions.id, row.id));
  }

  const leftoverCutoff = new Date(now.getTime() - COMPLETED_LEFTOVER_MS);
  const completed = await db
    .select({ id: uploadSessions.id })
    .from(uploadSessions)
    .where(
      and(
        eq(uploadSessions.status, "completed"),
        isNotNull(uploadSessions.completedAt),
        lte(uploadSessions.completedAt, leftoverCutoff),
      ),
    );
  for (const row of completed) {
    await deleteUploadFiles(row.id);
  }

  return { expiredSessionsDeleted: expired.length, completedDirsDeleted: completed.length };
}

export interface UploadSweeperHandle {
  stop: () => void;
}

/**
 * Start the periodic upload sweeper (every 10 minutes, unref'd so it
 * never keeps the process alive). Registration lives in the app entry
 * point (coordinator wiring); the returned handle stops the timer.
 */
export function startUploadSweeper(db: Db): UploadSweeperHandle {
  const timer = setInterval(() => {
    void sweepExpiredUploads(db, new Date()).catch((err: unknown) => {
      console.error(`upload sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, 10 * 60 * 1000);
  timer.unref();
  return {
    stop: () => clearInterval(timer),
  };
}
