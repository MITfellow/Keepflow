/**
 * Local JSONL session store (ADR-0019, CP2 v1).
 *
 * One append-only file per session under `<home>/sessions/<uuid>.jsonl`:
 *   line 1  {kind:"meta", id, title, agentEntry, projectPath, mode,
 *            status:"active", createdAt, updatedAt}
 *   lines   {kind:"message", id, role, body, runId, ts}
 *   lines   {kind:"meta-update", title?, status?, mode?, agentEntry?, ts}
 * Reading folds lines in order (later meta-updates win; every meta-update
 * bumps `updatedAt` to its `ts`). Files are created 0600 (best-effort
 * chmod; only enforced where the platform supports modes).
 *
 * This is the device-local store behind the SessionStore interface; the
 * cloud PostgreSQL threads (ADR-0019 decision 1) are the sync target in a
 * later slice. `node:sqlite` was rejected for v1 (ExperimentalWarning on
 * every load). All I/O is async (fs/promises).
 */
import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { CliError } from "./errors.js";

/** Max characters in one stored message body (appendMessage throws above). */
export const SESSION_BODY_MAX_CHARS = 100_000;
/** List/resume scans at most this many session files (ADR-0019). */
export const SESSION_LIST_SCAN_MAX = 200;
/** Auto-title length: first user message, first 60 chars (ADR-0019). */
export const SESSION_TITLE_MAX_CHARS = 60;

export type SessionStatus = "active" | "archived";
export type SessionRole = "user" | "assistant" | "system";

export interface SessionMeta {
  id: string;
  title: string;
  agentEntry: string;
  projectPath: string;
  mode: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
}

export interface SessionMessage {
  id: string;
  role: SessionRole;
  body: string;
  runId?: string;
  ts: string;
}

export interface SessionWithMessages {
  meta: SessionMeta;
  messages: SessionMessage[];
}

export interface CreateSessionInput {
  title?: string;
  agentEntry: string;
  projectPath: string;
  mode: string;
}

export interface AppendMessageInput {
  role: SessionRole;
  body: string;
  runId?: string;
}

export interface SessionMetaUpdate {
  title?: string;
  status?: SessionStatus;
  mode?: string;
  agentEntry?: string;
}

/** Typed store failure (machine-readable `code`, plain-language message). */
export class SessionStoreError extends CliError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = "SessionStoreError";
  }
}

/**
 * The local-store interface (ADR-0019): the JSONL implementation below is
 * v1; a future encrypted/indexed store swaps behind these operations.
 */
export interface SessionStore {
  create(input: CreateSessionInput): Promise<SessionMeta>;
  appendMessage(id: string, msg: AppendMessageInput): Promise<SessionMessage>;
  list(opts?: { projectPath?: string; limit?: number }): Promise<SessionMeta[]>;
  get(id: string): Promise<SessionWithMessages | null>;
  rename(id: string, title: string): Promise<SessionMeta>;
  archive(id: string): Promise<SessionMeta>;
  updateMeta(id: string, patch: SessionMetaUpdate): Promise<SessionMeta>;
  resumeLatest(projectPath: string): Promise<SessionMeta | null>;
  resolveId(prefix: string): Promise<string | null>;
}

/** Home dir: explicit override, else $AGENTSTORE_HOME, else ~/.agentstore. */
export function resolveSessionHome(
  env: Record<string, string | undefined> = process.env,
  homeDirOverride?: string,
): string {
  if (homeDirOverride !== undefined && homeDirOverride !== "") return homeDirOverride;
  const fromEnv = env["AGENTSTORE_HOME"];
  if (fromEnv !== undefined && fromEnv !== "") return path.resolve(fromEnv);
  return path.join(homedir(), ".agentstore");
}

export function sessionsDir(home: string): string {
  return path.join(home, "sessions");
}

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;

function isSafeSessionId(id: string): boolean {
  return SAFE_ID_RE.test(id) && id !== "." && id !== "..";
}

function sessionFileFor(home: string, id: string): string {
  return path.join(sessionsDir(home), `${id}.jsonl`);
}

function nowIso(): string {
  return new Date().toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function strOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

interface FoldedSession {
  meta: SessionMeta | null;
  messages: SessionMessage[];
}

/** Fold one session file's text in order; corrupt lines are skipped. */
function foldSessionText(text: string): FoldedSession {
  let meta: SessionMeta | null = null;
  const messages: SessionMessage[] = [];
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
      if (meta !== null) continue; // first meta line is the record; updates fold after it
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
    if (meta === null) continue; // message/update before any meta: corrupt file, skip
    if (kind === "message") {
      const role = rec["role"];
      if (role !== "user" && role !== "assistant" && role !== "system") continue;
      const runIdRaw = rec["runId"];
      messages.push({
        id: strOr(rec["id"], ""),
        role,
        body: strOr(rec["body"], ""),
        ...(typeof runIdRaw === "string" && runIdRaw !== "" ? { runId: runIdRaw } : {}),
        ts: strOr(rec["ts"], ""),
      });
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
  return { meta, messages };
}

async function readFolded(home: string, id: string): Promise<FoldedSession | null> {
  if (!isSafeSessionId(id)) return null;
  let text: string;
  try {
    text = await readFile(sessionFileFor(home, id), "utf8");
  } catch {
    return null;
  }
  const folded = foldSessionText(text);
  return folded.meta === null ? null : folded;
}

async function appendLine(home: string, id: string, line: Record<string, unknown>): Promise<void> {
  await appendFile(sessionFileFor(home, id), `${JSON.stringify(line)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

export async function createSession(home: string, input: CreateSessionInput): Promise<SessionMeta> {
  const dir = sessionsDir(home);
  await mkdir(dir, { recursive: true });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const ts = nowIso();
    const meta: SessionMeta = {
      id: randomUUID(),
      title: input.title ?? "",
      agentEntry: input.agentEntry,
      projectPath: input.projectPath,
      mode: input.mode,
      status: "active",
      createdAt: ts,
      updatedAt: ts,
    };
    const file = sessionFileFor(home, meta.id);
    try {
      await writeFile(file, `${JSON.stringify({ kind: "meta", ...meta })}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    await chmod(file, 0o600).catch(() => undefined); // best-effort (Windows ignores modes)
    return meta;
  }
  throw new SessionStoreError("session_create_failed", "could not create a unique session file");
}

export async function appendMessage(
  home: string,
  id: string,
  msg: AppendMessageInput,
): Promise<SessionMessage> {
  if (msg.body.length > SESSION_BODY_MAX_CHARS) {
    throw new SessionStoreError(
      "session_body_too_large",
      `message body exceeds ${SESSION_BODY_MAX_CHARS} characters (got ${msg.body.length})`,
    );
  }
  const folded = await readFolded(home, id);
  if (folded === null || folded.meta === null) {
    throw new SessionStoreError("session_not_found", `no session "${id}"`);
  }
  const ts = nowIso();
  const message: SessionMessage = {
    id: randomUUID(),
    role: msg.role,
    body: msg.body,
    ...(msg.runId !== undefined && msg.runId !== "" ? { runId: msg.runId } : {}),
    ts,
  };
  await appendLine(home, id, {
    kind: "message",
    id: message.id,
    role: message.role,
    body: message.body,
    runId: msg.runId ?? null,
    ts,
  });
  // Every append bumps updatedAt via a meta-update; the first user message
  // in an untitled session also sets the auto-title (ADR-0019 decision 4).
  const update: Record<string, unknown> = { kind: "meta-update", ts };
  if (msg.role === "user" && folded.meta.title === "") {
    update["title"] = msg.body.slice(0, SESSION_TITLE_MAX_CHARS);
  }
  await appendLine(home, id, update);
  return message;
}

export async function updateSessionMeta(
  home: string,
  id: string,
  patch: SessionMetaUpdate,
): Promise<SessionMeta> {
  const folded = await readFolded(home, id);
  if (folded === null || folded.meta === null) {
    throw new SessionStoreError("session_not_found", `no session "${id}"`);
  }
  const ts = nowIso();
  const line: Record<string, unknown> = { kind: "meta-update", ts };
  if (patch.title !== undefined) line["title"] = patch.title;
  if (patch.status !== undefined) line["status"] = patch.status;
  if (patch.mode !== undefined) line["mode"] = patch.mode;
  if (patch.agentEntry !== undefined) line["agentEntry"] = patch.agentEntry;
  await appendLine(home, id, line);
  return { ...folded.meta, ...patch, updatedAt: ts };
}

export async function renameSession(home: string, id: string, title: string): Promise<SessionMeta> {
  return updateSessionMeta(home, id, { title });
}

export async function archiveSession(home: string, id: string): Promise<SessionMeta> {
  return updateSessionMeta(home, id, { status: "archived" });
}

export async function listSessions(
  home: string,
  opts: { projectPath?: string; limit?: number } = {},
): Promise<SessionMeta[]> {
  let names: string[];
  try {
    names = await readdir(sessionsDir(home));
  } catch {
    return [];
  }
  const files = names
    .filter((name) => name.endsWith(".jsonl") && isSafeSessionId(name.slice(0, -".jsonl".length)))
    .sort()
    .slice(0, SESSION_LIST_SCAN_MAX);
  const metas: SessionMeta[] = [];
  for (const name of files) {
    let text: string;
    try {
      text = await readFile(path.join(sessionsDir(home), name), "utf8");
    } catch {
      continue; // unreadable file: skip, never crash the list
    }
    const folded = foldSessionText(text);
    if (folded.meta === null) continue; // corrupt file: skip
    if (opts.projectPath !== undefined && folded.meta.projectPath !== opts.projectPath) continue;
    metas.push(folded.meta);
  }
  metas.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const limit = opts.limit ?? 50;
  return limit <= 0 ? [] : metas.slice(0, limit);
}

export async function getSession(home: string, id: string): Promise<SessionWithMessages | null> {
  const folded = await readFolded(home, id);
  if (folded === null || folded.meta === null) return null;
  return { meta: folded.meta, messages: folded.messages };
}

export async function resumeLatest(home: string, projectPath: string): Promise<SessionMeta | null> {
  const metas = await listSessions(home, { projectPath, limit: SESSION_LIST_SCAN_MAX });
  return metas.find((m) => m.status === "active") ?? null;
}

/** All session ids starting with `prefix` (exact id included when present). */
export async function findSessionIdMatches(home: string, prefix: string): Promise<string[]> {
  if (prefix === "") return [];
  const metas = await listSessions(home, { limit: SESSION_LIST_SCAN_MAX });
  return metas.filter((m) => m.id.startsWith(prefix)).map((m) => m.id);
}

/** Unique-prefix match or null; an exact id always wins over prefix rivals. */
export async function resolveSessionId(home: string, prefix: string): Promise<string | null> {
  if (prefix === "") return null;
  const metas = await listSessions(home, { limit: SESSION_LIST_SCAN_MAX });
  const exact = metas.find((m) => m.id === prefix);
  if (exact !== undefined) return exact.id;
  const matches = metas.filter((m) => m.id.startsWith(prefix));
  return matches.length === 1 ? (matches[0] as SessionMeta).id : null;
}

/** Bind the JSONL store to one home dir behind the SessionStore interface. */
export function createJsonlSessionStore(home: string): SessionStore {
  return {
    create: (input) => createSession(home, input),
    appendMessage: (id, msg) => appendMessage(home, id, msg),
    list: (opts) => listSessions(home, opts),
    get: (id) => getSession(home, id),
    rename: (id, title) => renameSession(home, id, title),
    archive: (id) => archiveSession(home, id),
    updateMeta: (id, patch) => updateSessionMeta(home, id, patch),
    resumeLatest: (projectPath) => resumeLatest(home, projectPath),
    resolveId: (prefix) => resolveSessionId(home, prefix),
  };
}
