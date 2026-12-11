/**
 * Read-only view over the CLI's local JSONL session store (ADR-0019).
 *
 * The CLI (`packages/cli/src/session-store.ts`, read-only reference for
 * this module) owns the format: one append-only file per session at
 * `<home>/sessions/<uuid>.jsonl` where line 1 is
 * `{kind:"meta", id, title, agentEntry, projectPath, mode, status,
 * createdAt, updatedAt}`, followed by `{kind:"message", ...}` lines and
 * `{kind:"meta-update", title?, status?, mode?, agentEntry?, ts}` lines.
 * Reading folds lines in order — later meta-updates win and every
 * meta-update bumps `updatedAt` to its `ts` — exactly as the CLI folds.
 *
 * This module never writes. List scans at most 200 files and reads at
 * most 5 MiB per file; corrupt/unreadable/over-cap files are skipped
 * and counted, never thrown. Detail reads are bounded to the first 200
 * messages with each body capped at 4000 chars. The sessions directory
 * itself comes from `resolveSessionsDir` in config.ts
 * (`$AGENTSTORE_HOME/sessions`, else `~/.agentstore/sessions`), the same
 * home resolution the CLI uses.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import { resolveSessionsDir } from "./config.js";

export { resolveSessionsDir };

/** Max session files scanned by one list call (mirrors the CLI scan cap). */
export const SESSION_LIST_SCAN_MAX = 200;
/** Max bytes read from one session file; larger files are skipped (list) / not found (detail). */
export const SESSION_FILE_CAP_BYTES = 5 * 1024 * 1024;
/** Max messages returned by one detail read. */
export const SESSION_MESSAGES_CAP = 200;
/** Max chars kept per message body in a detail read. */
export const SESSION_BODY_CAP_CHARS = 4000;

export type LocalSessionStatus = "active" | "archived";
export type LocalSessionRole = "user" | "assistant" | "system";

export interface LocalSessionSummary {
  id: string;
  title: string;
  agentEntry: string;
  projectPath: string;
  mode: string;
  status: LocalSessionStatus;
  updatedAt: string;
  messageCount: number;
}

export interface LocalSessionListResult {
  sessions: LocalSessionSummary[];
  /** Valid folded sessions found (before `limit` slicing). */
  total: number;
  /** `.jsonl` files skipped as corrupt, unreadable, or over the read cap. */
  skipped: number;
}

export interface LocalSessionMessage {
  id: string;
  role: LocalSessionRole;
  body: string;
  /** True when `body` was cut at SESSION_BODY_CAP_CHARS. */
  truncated: boolean;
  runId?: string;
  ts: string;
}

export interface LocalSessionDetail {
  id: string;
  title: string;
  agentEntry: string;
  projectPath: string;
  mode: string;
  status: LocalSessionStatus;
  createdAt: string;
  updatedAt: string;
  messages: LocalSessionMessage[];
  /** True when messages past the cap exist or any returned body was cut. */
  truncated: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface FoldedSession {
  meta: Omit<LocalSessionDetail, "messages" | "truncated"> | null;
  messages: LocalSessionMessage[];
  messageCount: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function strOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

/**
 * Fold one session file's text in order (mirrors the CLI fold): the
 * first meta line is the record, messages count only after a meta line
 * with a valid user/assistant/system role, and meta-updates overwrite
 * fields and bump `updatedAt`. Corrupt lines are skipped. With
 * `collect=false` message bodies are counted but never retained.
 */
function foldSessionText(text: string, collect: boolean): FoldedSession {
  let meta: FoldedSession["meta"] = null;
  const messages: LocalSessionMessage[] = [];
  let messageCount = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    const rec = asRecord(parsed);
    if (rec === null) continue;
    const kind = rec["kind"];
    if (kind === "meta") {
      if (meta !== null) continue; // first valid meta line is the record
      const id = rec["id"];
      if (typeof id !== "string" || id === "") continue;
      meta = {
        id,
        title: strOr(rec["title"], ""),
        agentEntry: strOr(rec["agentEntry"], ""),
        projectPath: strOr(rec["projectPath"], ""),
        mode: strOr(rec["mode"], ""),
        status: rec["status"] === "archived" ? "archived" : "active",
        createdAt: strOr(rec["createdAt"], ""),
        updatedAt: strOr(rec["updatedAt"], strOr(rec["createdAt"], "")),
      };
      continue;
    }
    if (meta === null) continue; // message/update before any meta: corrupt file
    if (kind === "message") {
      const role = rec["role"];
      if (role !== "user" && role !== "assistant" && role !== "system") continue;
      messageCount += 1;
      if (collect && messages.length < SESSION_MESSAGES_CAP) {
        const body = strOr(rec["body"], "");
        const runIdRaw = rec["runId"];
        messages.push({
          id: strOr(rec["id"], ""),
          role,
          body: body.length > SESSION_BODY_CAP_CHARS ? body.slice(0, SESSION_BODY_CAP_CHARS) : body,
          truncated: body.length > SESSION_BODY_CAP_CHARS,
          ...(typeof runIdRaw === "string" && runIdRaw !== "" ? { runId: runIdRaw } : {}),
          ts: strOr(rec["ts"], ""),
        });
      }
      continue;
    }
    if (kind === "meta-update") {
      if (typeof rec["title"] === "string") meta.title = rec["title"];
      if (rec["status"] === "active" || rec["status"] === "archived") meta.status = rec["status"];
      if (typeof rec["mode"] === "string") meta.mode = rec["mode"];
      if (typeof rec["agentEntry"] === "string") meta.agentEntry = rec["agentEntry"];
      if (typeof rec["ts"] === "string") meta.updatedAt = rec["ts"];
    }
  }
  return { meta, messages, messageCount };
}

/** Read one session file within the byte cap; null when missing/unreadable/over cap/not a file. */
async function readBoundedSessionFile(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > SESSION_FILE_CAP_BYTES) return null;
    const text = await readFile(filePath, "utf8");
    // The stat above is the cap; this guards a file that grew mid-read.
    return Buffer.byteLength(text, "utf8") > SESSION_FILE_CAP_BYTES ? null : text;
  } catch {
    return null;
  }
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 50;
  const n = Math.floor(limit);
  if (n <= 0) return 0;
  return Math.min(n, SESSION_LIST_SCAN_MAX);
}

/**
 * List local sessions newest-first (`updatedAt` descending, id breaks
 * ties). Scans at most SESSION_LIST_SCAN_MAX `.jsonl` files in `dir`;
 * corrupt/unreadable/over-cap files are counted in `skipped`, never
 * thrown. A missing/unreadable directory is an empty list, not an error.
 */
export async function listLocalSessions(
  dir: string,
  opts: { limit?: number } = {},
): Promise<LocalSessionListResult> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { sessions: [], total: 0, skipped: 0 };
  }
  const files = names
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .slice(0, SESSION_LIST_SCAN_MAX);
  const summaries: LocalSessionSummary[] = [];
  let skipped = 0;
  for (const name of files) {
    const text = await readBoundedSessionFile(path.join(dir, name));
    if (text === null) {
      skipped += 1;
      continue;
    }
    const folded = foldSessionText(text, false);
    if (folded.meta === null) {
      skipped += 1;
      continue;
    }
    summaries.push({
      id: folded.meta.id,
      title: folded.meta.title,
      agentEntry: folded.meta.agentEntry,
      projectPath: folded.meta.projectPath,
      mode: folded.meta.mode,
      status: folded.meta.status,
      updatedAt: folded.meta.updatedAt,
      messageCount: folded.messageCount,
    });
  }
  summaries.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return {
    sessions: summaries.slice(0, normalizeLimit(opts.limit)),
    total: summaries.length,
    skipped,
  };
}

/**
 * Read one session by id. The id must be UUID-shaped — anything else
 * (including traversal attempts) returns null by construction, and the
 * file path is only ever `path.join(dir, "<uuid>.jsonl")`. Missing,
 * corrupt, or over-cap files also return null. Messages are capped at
 * SESSION_MESSAGES_CAP with bodies capped at SESSION_BODY_CAP_CHARS.
 */
export async function getLocalSession(
  dir: string,
  id: string,
): Promise<LocalSessionDetail | null> {
  if (!UUID_RE.test(id)) return null;
  const text = await readBoundedSessionFile(path.join(dir, `${path.basename(id)}.jsonl`));
  if (text === null) return null;
  const folded = foldSessionText(text, true);
  if (folded.meta === null) return null;
  return {
    ...folded.meta,
    messages: folded.messages,
    truncated:
      folded.messageCount > SESSION_MESSAGES_CAP ||
      folded.messages.some((message) => message.truncated),
  };
}

/**
 * Cheap session-file count for `/v1/status`: directory entries only,
 * no file reads. A corrupt `.jsonl` file still counts as a file.
 * Missing/unreadable directory counts as 0.
 */
export async function countLocalSessionFiles(dir: string): Promise<number> {
  try {
    const names = await readdir(dir);
    return names.filter((name) => name.endsWith(".jsonl")).length;
  } catch {
    return 0;
  }
}
