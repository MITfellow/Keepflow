/**
 * Local chat sessions for Local Core: long-lived harness-server child
 * processes (`node <cliDist> harness-server`) speaking newline-delimited
 * JSON on stdin/stdout (frozen protocol below), exposed as chat records
 * plus a replayable/live event stream over the HTTP server in server.ts.
 *
 * Protocol (frozen; implemented by the CLI sibling):
 *   IN  {cmd:"start", type:"start", entry, cwd, mode, home?}
 *       {cmd:"mode", type:"mode", mode}           {cmd:"agent", type:"agent", entry}
 *       {cmd:"task", type:"task", text}           {cmd:"approve", type:"approve", approvalId, decision}
 *       {cmd:"stop", type:"stop"}                 {cmd:"undo", type:"undo"}
 *       {cmd:"shutdown", type:"shutdown"}
 * The frozen IN discriminator is `cmd`; `type` is sent as the same
 * value too (the sibling accepts `type` as an alias), so either
 * reading of the shorthand spec works.
 *   OUT {type:"started", sessionId, entry, mode, cwd}
 *       {type:"line", text}
 *       {type:"approval", approvalId, title, detail, risk, scopes[]}
 *       {type:"result", status, sessionId, runId, steps, journal, output}
 *       {type:"undo", result} {type:"stopped"} {type:"mode", mode}
 *       {type:"error", code, message}
 * Approval decisions are "once" | "deny" | "task" | "project"; whatever
 * the user clicked is sent verbatim (the harness may answer an
 * `unknown_scope` error, which is surfaced to the user as an event).
 *
 * Trust/correctness boundaries (mirror tasks.ts):
 * - The child gets a scrubbed environment only (see `scrubbedEnv`):
 *   cloud tokens are never inherited. `AGENTSTORE_HOME` is set to the
 *   sessions home (the parent of the configured sessions dir) so the
 *   harness persists threads exactly where the Threads view reads them.
 * - CLI discovery is honest: `$AGENTSTORE_CLI_DIST`, else repo-relative
 *   `packages/cli/dist/cli.js` from this module's directory (same depth
 *   in `src/` and `dist/` builds, via the tasks.ts resolver). A missing
 *   dist fails creation with `cli_unavailable` — never a silent fallback.
 * - At most 3 chat records are retained at once. Records survive a
 *   harness exit as status "error" (with a synthesized `harness_exited`
 *   event) until explicitly closed, and hold their slot until then.
 * - The spawn function is injectable for tests (a fake harness child);
 *   the default spawner is `node:child_process` with `process.execPath`
 *   and piped stdin/stdout/stderr — zero new dependencies.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { randomUUID } from "node:crypto";

import {
  AgentEntryNotAllowedError,
  CliUnavailableError,
  TASK_MODES,
  MAX_AGENT_ENTRY_LENGTH,
  MAX_STDOUT_LINE_BYTES,
  STDOUT_LINE_TRUNCATED_NOTE,
  assertAgentEntryAllowed,
  defaultKillTree,
  resolveCliDistPath,
  scrubbedEnv,
  truncateLineToBytes,
  type SpawnOptions,
  type TaskMode,
  type TreeKillFn,
} from "./tasks.js";

export { AgentEntryNotAllowedError, CliUnavailableError } from "./tasks.js";
export type { TreeKillFn } from "./tasks.js";

export type ChatMode = TaskMode;
export const CHAT_MODES = TASK_MODES;

export const MAX_LIVE_CHATS = 3;
export const MAX_CHAT_EVENTS_PER_CHAT = 1000;
export const MAX_CHAT_MESSAGE_LENGTH = 10_000;
export const MAX_CHAT_CWD_LENGTH = 1024;
export const MAX_APPROVAL_ID_LENGTH = 500;
export const DEFAULT_CHAT_KILL_GRACE_MS = 2000;
/** Cap for a synthesized `{type:"line"}` event built from a malformed stdout line. */
export const MAX_SYNTH_LINE_LENGTH = 4000;
/** Chars of sanitized stderr tail kept for error surfacing. */
export const MAX_STDERR_TAIL_LENGTH = 500;

export const APPROVAL_DECISIONS = ["once", "deny", "task", "project"] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

export type ChatStatus = "starting" | "ready" | "running" | "error";

export interface ChatRecord {
  id: string;
  status: ChatStatus;
  agentEntry: string;
  cwd: string;
  mode: ChatMode;
  sessionId: string | null;
  createdAt: string;
  lastEventAt: string;
}

/** A parsed harness stdout event (plus synthesized line/error/closed events). */
export type ChatEvent = Record<string, unknown>;

export interface ValidatedCreateChatInput {
  agentEntry: string;
  cwd?: string;
  mode: ChatMode;
}

export class ChatValidationError extends Error {
  readonly code = "validation_error";
  constructor(message: string) {
    super(message);
    this.name = "ChatValidationError";
  }
}

export class ChatLimitError extends Error {
  readonly code = "chat_limit";
  constructor(
    message = "Too many chats are already open on this device. Close one and try again.",
  ) {
    super(message);
    this.name = "ChatLimitError";
  }
}

export class ChatNotFoundError extends Error {
  readonly code = "chat_not_found";
  constructor(message = "No chat with that id on this device.") {
    super(message);
    this.name = "ChatNotFoundError";
  }
}

export class ChatBusyError extends Error {
  readonly code = "busy";
  constructor(
    message = "This chat is still working on the previous message. Stop the run, steer with a new message, or queue it.",
  ) {
    super(message);
    this.name = "ChatBusyError";
  }
}

/* ------------------------------ spawn seam ------------------------------ */

export interface ChatChildLike {
  /** Newline-JSON command sink. Writes are fire-and-forget strings. */
  stdin: { write(chunk: string): unknown } | null;
  stdout: AsyncIterable<string | Buffer | Uint8Array> | null;
  stderr?: AsyncIterable<string | Buffer | Uint8Array> | null;
  kill(signal?: string): unknown;
  exit: Promise<{ code: number | null }>;
  /** OS pid when spawned for real; absent/null for injected fakes. */
  pid?: number | null;
}

export type ChatSpawnFn = (argv: readonly string[], opts: SpawnOptions) => ChatChildLike;

/** Default spawner: `node:child_process` spawn of the current Node with piped stdio. */
export function defaultChatSpawnFn(argv: readonly string[], opts: SpawnOptions): ChatChildLike {
  const child = spawn(process.execPath, [...argv], {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["pipe", "pipe", "pipe"],
    // POSIX: own process group for tree-kill; Windows uses taskkill /T
    // (detached there would open a new console window).
    detached: process.platform !== "win32",
  });
  let resolveExit!: (value: { code: number | null }) => void;
  const exit = new Promise<{ code: number | null }>((resolve) => {
    resolveExit = resolve;
  });
  child.once("error", () => resolveExit({ code: null }));
  child.once("close", (code: number | null) => resolveExit({ code }));
  return {
    stdin: child.stdin,
    stdout: (child.stdout ?? null) as ChatChildLike["stdout"],
    stderr: (child.stderr ?? null) as ChatChildLike["stderr"],
    kill: (signal?: string): boolean => {
      try {
        return child.kill(signal as NodeJS.Signals | undefined);
      } catch {
        return false;
      }
    },
    exit,
    pid: child.pid ?? null,
  };
}

/* ------------------------------ validation ------------------------------ */

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed !== "" ? trimmed : undefined;
}

/** Validate raw create-chat input. Throws ChatValidationError. */
export function validateCreateChatInput(input: unknown): ValidatedCreateChatInput {
  const record = asRecord(input);
  if (record === null) {
    throw new ChatValidationError("Request body must be a JSON object.");
  }
  const agentRaw = record["agentEntry"];
  let agentEntry = "";
  if (agentRaw !== undefined && agentRaw !== null) {
    if (typeof agentRaw !== "string" || agentRaw.length > MAX_AGENT_ENTRY_LENGTH) {
      throw new ChatValidationError(
        `agentEntry must be a string of at most ${MAX_AGENT_ENTRY_LENGTH} characters.`,
      );
    }
    agentEntry = agentRaw.trim();
  }
  const cwdRaw = record["cwd"];
  let cwd: string | undefined;
  if (cwdRaw !== undefined && cwdRaw !== null) {
    if (typeof cwdRaw !== "string" || cwdRaw.trim() === "" || cwdRaw.length > MAX_CHAT_CWD_LENGTH) {
      throw new ChatValidationError(
        `cwd must be a non-empty string of at most ${MAX_CHAT_CWD_LENGTH} characters.`,
      );
    }
    cwd = cwdRaw.trim();
  }
  const modeRaw = record["mode"];
  let mode: ChatMode = "ask";
  if (modeRaw !== undefined) {
    if (typeof modeRaw !== "string" || !(TASK_MODES as readonly string[]).includes(modeRaw)) {
      throw new ChatValidationError(`mode must be one of ${TASK_MODES.join("|")}.`);
    }
    mode = modeRaw as ChatMode;
  }
  return {
    agentEntry,
    ...(cwd !== undefined ? { cwd } : {}),
    mode,
  };
}

function validateMessageText(text: unknown): string {
  if (typeof text !== "string" || text.length > MAX_CHAT_MESSAGE_LENGTH || text.trim().length === 0) {
    throw new ChatValidationError(
      `text must be a non-empty string of at most ${MAX_CHAT_MESSAGE_LENGTH} characters.`,
    );
  }
  return text;
}

function validateApproveInput(payload: unknown): { approvalId: string; decision: ApprovalDecision } {
  const record = asRecord(payload);
  if (record === null) {
    throw new ChatValidationError("Request body must be a JSON object with approvalId and decision.");
  }
  const approvalIdRaw = record["approvalId"];
  if (
    typeof approvalIdRaw !== "string" ||
    approvalIdRaw.trim() === "" ||
    approvalIdRaw.length > MAX_APPROVAL_ID_LENGTH
  ) {
    throw new ChatValidationError(
      `approvalId must be a non-empty string of at most ${MAX_APPROVAL_ID_LENGTH} characters.`,
    );
  }
  const decisionRaw = record["decision"];
  if (
    typeof decisionRaw !== "string" ||
    !(APPROVAL_DECISIONS as readonly string[]).includes(decisionRaw)
  ) {
    throw new ChatValidationError(`decision must be one of ${APPROVAL_DECISIONS.join("|")}.`);
  }
  return { approvalId: approvalIdRaw.trim(), decision: decisionRaw as ApprovalDecision };
}

/* --------------------------- entry resolution --------------------------- */

const ENTRY_CANDIDATES_TS = [
  "agent.ts", "src/agent.ts", "main.ts", "src/main.ts",
  "index.ts", "src/index.ts", "agent.js", "src/agent.js", "main.js", "index.js",
] as const;
const ENTRY_CANDIDATES_PY = ["agent.py", "main.py"] as const;

/**
 * Resolve the entry sent in the `start` command. A non-empty entry is
 * passed through unchanged (the harness resolves it against cwd). A
 * blank entry mirrors the CLI's `resolveHarnessEntry` flagship scan
 * (`packages/cli/src/harness.ts`): first entry under `agents/flagship`
 * (cwd upward at most 5 levels, subdirectories sorted; TS/JS
 * candidates before Python), then the cwd entry candidates. When
 * nothing is found the blank entry is sent as-is and the harness
 * answers a `bad_request` error event, which surfaces in the chat —
 * creation never silently invents an agent.
 */
export function resolveChatEntry(entry: string, cwd: string): string {
  if (entry !== "") return entry;
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < 5; depth += 1) {
    const flagship = path.join(dir, "agents", "flagship");
    if (existsSync(flagship)) {
      let subdirs: string[] = [];
      try {
        subdirs = readdirSync(flagship, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name)
          .sort();
      } catch {
        subdirs = [];
      }
      for (const pass of [ENTRY_CANDIDATES_TS, ENTRY_CANDIDATES_PY] as const) {
        for (const sub of subdirs) {
          for (const cand of pass) {
            const candidate = path.join(flagship, sub, cand);
            if (existsSync(candidate)) return candidate;
          }
        }
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const cand of ENTRY_CANDIDATES_TS) {
    const candidate = path.join(path.resolve(cwd), cand);
    if (existsSync(candidate)) return candidate;
  }
  return "";
}

/* ------------------------------ sanitizing ------------------------------ */

/** Strip ANSI escapes and control chars (tab/newline kept), then cap length. */
export function sanitizeChatText(value: string, maxLength: number): string {
  const stripped = value
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  return stripped.length > maxLength ? stripped.slice(0, maxLength) : stripped;
}

/* ------------------------------ ChatRunner ------------------------------ */

export interface ChatRunnerOptions {
  /** Injectable spawn seam (tests). Defaults to node:child_process. */
  spawnFn?: ChatSpawnFn;
  /** Injectable CLI dist resolver returning a path or null. */
  resolveCliDist?: () => string | null;
  /** Injectable whole-tree kill seam (tests). Defaults to defaultKillTree. */
  killTreeFn?: TreeKillFn;
  /** Environment source for scrubbing, CLI dist, and default cwd. */
  env?: NodeJS.ProcessEnv;
  /** Explicit default cwd; wins over $LOCAL_CORE_TASK_CWD and process.cwd(). */
  cwd?: string;
  /**
   * Configured sessions dir (`<AGENTSTORE_HOME>/sessions`); its parent is
   * passed to the child as AGENTSTORE_HOME so harness threads land where
   * the Threads view reads them.
   */
  sessionsDir?: string;
  killGraceMs?: number;
  maxChats?: number;
}

interface Subscriber {
  onEvent: (event: ChatEvent) => void;
  onEnd?: () => void;
}

interface ChatEntry {
  record: ChatRecord;
  child: ChatChildLike | null;
  events: ChatEvent[];
  truncated: boolean;
  subscribers: Set<Subscriber>;
  busy: boolean;
  closed: boolean;
  exited: boolean;
  lineNoteEmitted: boolean;
  stderrBuffer: string;
  killTimer: ReturnType<typeof setTimeout> | null;
}

function copyRecord(record: ChatRecord): ChatRecord {
  return { ...record };
}

export class ChatRunner {
  private readonly spawnFn: ChatSpawnFn;
  private readonly isDefaultSpawn: boolean;
  private readonly resolveCliDistFn: () => string | null;
  private readonly killTreeFn: TreeKillFn;
  private readonly env: NodeJS.ProcessEnv;
  private readonly explicitCwd: string | undefined;
  private readonly sessionsDir: string | undefined;
  private readonly killGraceMs: number;
  private readonly maxChats: number;
  private readonly entries = new Map<string, ChatEntry>();

  constructor(opts: ChatRunnerOptions = {}) {
    this.env = opts.env ?? process.env;
    this.isDefaultSpawn = opts.spawnFn === undefined;
    this.spawnFn = opts.spawnFn ?? defaultChatSpawnFn;
    this.resolveCliDistFn = opts.resolveCliDist ?? ((): string | null => resolveCliDistPath(this.env));
    this.killTreeFn = opts.killTreeFn ?? defaultKillTree;
    this.explicitCwd = opts.cwd !== undefined ? nonEmpty(opts.cwd) : undefined;
    this.sessionsDir = opts.sessionsDir !== undefined ? nonEmpty(opts.sessionsDir) : undefined;
    this.killGraceMs = opts.killGraceMs ?? DEFAULT_CHAT_KILL_GRACE_MS;
    this.maxChats = opts.maxChats ?? MAX_LIVE_CHATS;
  }

  /** Retained chat records (live + errored-but-not-closed), newest first. */
  activeCount(): number {
    return this.entries.size;
  }

  listChats(): ChatRecord[] {
    return [...this.entries.values()].reverse().map((entry) => copyRecord(entry.record));
  }

  getChat(id: string): ChatRecord | undefined {
    const entry = this.entries.get(id);
    return entry === undefined ? undefined : copyRecord(entry.record);
  }

  getEvents(id: string): { events: ChatEvent[]; truncated: boolean } | undefined {
    const entry = this.entries.get(id);
    if (entry === undefined) return undefined;
    return { events: [...entry.events], truncated: entry.truncated };
  }

  /**
   * Validate, gate on the chat cap, resolve the CLI dist, spawn the
   * harness-server, and write the `start` command. Throws
   * ChatValidationError (400), ChatLimitError (429 chat_limit), or
   * CliUnavailableError (503); the HTTP layer maps codes. The policy
   * gate itself lives in server.ts (it needs the cloud token), exactly
   * like task creation.
   */
  createChat(input: unknown): ChatRecord {
    const validated = validateCreateChatInput(input);
    if (this.entries.size >= this.maxChats) {
      throw new ChatLimitError();
    }
    let cliDist: string | null;
    try {
      cliDist = this.resolveCliDistFn();
    } catch {
      throw new CliUnavailableError();
    }
    if (cliDist === null || cliDist === "") {
      throw new CliUnavailableError();
    }
    // With the real spawner a nonexistent dist must fail honestly at
    // creation (node would only exit 1 later). An injected fake
    // spawner needs no real file, so this check is skipped for it.
    if (this.isDefaultSpawn && !existsSync(cliDist)) {
      throw new CliUnavailableError();
    }
    const cwd =
      validated.cwd ?? this.explicitCwd ?? nonEmpty(this.env["LOCAL_CORE_TASK_CWD"]) ?? process.cwd();
    // D-01: an explicit entry must be an existing file under an allowed
    // root (blank = flagship default resolved below, always allowed).
    // Throws AgentEntryNotAllowedError -> HTTP 400 entry_not_allowed.
    if (validated.agentEntry !== "") {
      assertAgentEntryAllowed(validated.agentEntry, {
        cwd,
        cliDist,
        env: this.env,
        ...(this.sessionsDir !== undefined ? { sessionsDir: this.sessionsDir } : {}),
      });
    }
    const argv: string[] = [cliDist, "harness-server"];
    let child: ChatChildLike;
    try {
      child = this.spawnFn(argv, { cwd, env: this.chatEnv() });
    } catch {
      throw new CliUnavailableError();
    }
    if (
      child === null ||
      typeof child !== "object" ||
      child.exit === undefined ||
      child.stdin === null ||
      child.stdin === undefined
    ) {
      this.killTreeOrChild(child, "SIGKILL");
      throw new CliUnavailableError();
    }

    const now = new Date().toISOString();
    const record: ChatRecord = {
      id: randomUUID(),
      status: "starting",
      agentEntry: validated.agentEntry,
      cwd,
      mode: validated.mode,
      sessionId: null,
      createdAt: now,
      lastEventAt: now,
    };
    const entry: ChatEntry = {
      record,
      child,
      events: [],
      truncated: false,
      subscribers: new Set(),
      busy: false,
      closed: false,
      exited: false,
      lineNoteEmitted: false,
      stderrBuffer: "",
      killTimer: null,
    };
    this.entries.set(record.id, entry);
    try {
      const home = this.sessionHome();
      this.writeCommand(entry, {
        cmd: "start",
        type: "start",
        entry: resolveChatEntry(validated.agentEntry, cwd),
        cwd,
        mode: validated.mode,
        // Persistence is opt-in on the harness side: without `home` the
        // server keeps no session/journal and reports a null sessionId.
        // Send the sessions home so chats land in the Threads store.
        ...(home !== undefined ? { home } : {}),
      });
    } catch {
      this.entries.delete(record.id);
      this.killTreeOrChild(child, "SIGKILL");
      throw new CliUnavailableError();
    }
    void this.run(entry, child).catch(() => undefined);
    return copyRecord(record);
  }

  /**
   * Send a chat message (`{type:"task"}`) to a harness-server. Throws
   * ChatNotFoundError (404), ChatValidationError (400), ChatBusyError
   * (409) when a task is already in flight, or CliUnavailableError (503)
   * when the harness has exited.
   */
  sendMessage(id: string, text: unknown): ChatRecord {
    const entry = this.requireEntry(id);
    const message = validateMessageText(text);
    this.requireWritable(entry);
    if (entry.busy) {
      throw new ChatBusyError();
    }
    this.writeCommand(entry, { cmd: "task", type: "task", text: message });
    entry.busy = true;
    entry.record.status = "running";
    return copyRecord(entry.record);
  }

  /** Forward an approval decision verbatim (`{type:"approve",…}`). */
  approve(id: string, payload: unknown): ChatRecord {
    const entry = this.requireEntry(id);
    const { approvalId, decision } = validateApproveInput(payload);
    this.requireWritable(entry);
    this.writeCommand(entry, { cmd: "approve", type: "approve", approvalId, decision });
    return copyRecord(entry.record);
  }

  /**
   * Stop the current run; the chat itself stays alive. Busy clears
   * immediately (the harness confirms with a `stopped` event, then a
   * `result` when it settles) so a steer — stop + send — is not
   * spuriously refused as busy while the confirmation is in flight.
   */
  stopChat(id: string): ChatRecord {
    const entry = this.requireEntry(id);
    this.requireWritable(entry);
    this.writeCommand(entry, { cmd: "stop", type: "stop" });
    entry.busy = false;
    return copyRecord(entry.record);
  }

  /** Ask the harness to undo its last journaled run. */
  undoChat(id: string): ChatRecord {
    const entry = this.requireEntry(id);
    this.requireWritable(entry);
    this.writeCommand(entry, { cmd: "undo", type: "undo" });
    return copyRecord(entry.record);
  }

  /**
   * Close a chat: write `shutdown`, deliver a final `{type:"closed"}`
   * event and end subscribers, remove the record, and SIGKILL the child
   * if it has not exited within the grace window.
   */
  closeChat(id: string): void {
    const entry = this.requireEntry(id);
    entry.closed = true;
    try {
      this.writeCommand(entry, { cmd: "shutdown", type: "shutdown" });
    } catch {
      // The kill fallback below still guarantees teardown.
    }
    this.emit(entry, { type: "closed" });
    this.endSubscribers(entry);
    this.entries.delete(id);
    if (entry.killTimer !== null) clearTimeout(entry.killTimer);
    entry.killTimer = setTimeout(() => {
      this.killTreeOrChild(entry.child, "SIGKILL");
    }, this.killGraceMs);
    entry.killTimer.unref?.();
  }

  /** Close every chat (server shutdown). */
  dispose(): void {
    for (const entry of [...this.entries.values()]) {
      const child = entry.child;
      try {
        this.closeChat(entry.record.id);
      } catch {
        // Already closed by a racing caller; nothing left to do.
      }
      // SIGKILL fallback from closeChat still applies.
      this.killTreeOrChild(child, "SIGTERM");
    }
  }

  /**
   * Subscribe to a chat's events: replays the buffered events first
   * (synchronously), then delivers live events. `onEnd` fires once when
   * the chat closes or the harness exits — or immediately after replay
   * when the chat already errored. Returns the unsubscribe function.
   */
  subscribe(id: string, onEvent: (event: ChatEvent) => void, onEnd?: () => void): () => void {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      throw new ChatNotFoundError();
    }
    for (const event of [...entry.events]) {
      onEvent(event);
    }
    if (entry.exited || entry.closed) {
      onEnd?.();
      return () => undefined;
    }
    const subscriber: Subscriber = onEnd !== undefined ? { onEvent, onEnd } : { onEvent };
    entry.subscribers.add(subscriber);
    return () => {
      entry.subscribers.delete(subscriber);
    };
  }

  /* ------------------------------ internals ------------------------------ */

  /**
   * Sessions home for the child: parent of the configured sessions dir,
   * else `$AGENTSTORE_HOME` from the core env, else undefined (the
   * harness then persists nothing, exactly like a start without home).
   */
  private sessionHome(): string | undefined {
    if (this.sessionsDir !== undefined) {
      return path.dirname(path.resolve(this.sessionsDir));
    }
    const fromEnv = nonEmpty(this.env["AGENTSTORE_HOME"]);
    return fromEnv !== undefined ? path.resolve(fromEnv) : undefined;
  }

  private chatEnv(): Record<string, string | undefined> {
    const env = scrubbedEnv(this.env);
    // The harness persists threads under AGENTSTORE_HOME; point it at the
    // sessions home (parent of the configured sessions dir) so chats land
    // in the same store the Threads view reads. When neither a sessions
    // dir nor AGENTSTORE_HOME is configured, scrubbedEnv simply carries
    // through whatever was set (nothing).
    const home = this.sessionHome();
    if (home !== undefined) {
      env["AGENTSTORE_HOME"] = home;
    }
    return env;
  }

  /**
   * Kill the whole process tree (D-08), falling back to the direct
   * child when no pid is known (injected fakes) or the tree kill is
   * refused. Windows: `taskkill /T /F`; POSIX: group signal.
   */
  private killTreeOrChild(child: ChatChildLike | null | undefined, signal: string): void {
    if (child === null || child === undefined) return;
    const pid = child.pid;
    if (typeof pid === "number" && pid > 0) {
      let delivered = false;
      try {
        delivered = this.killTreeFn(pid, signal);
      } catch {
        delivered = false;
      }
      if (delivered) return;
    }
    try {
      child.kill(signal);
    } catch {
      // Child already gone.
    }
  }

  private requireEntry(id: string): ChatEntry {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      throw new ChatNotFoundError();
    }
    return entry;
  }

  private requireWritable(entry: ChatEntry): void {
    if (entry.closed || entry.exited) {
      throw new CliUnavailableError("The agent harness for this chat has exited. Close this chat and start a new one.");
    }
  }

  private writeCommand(entry: ChatEntry, command: Record<string, unknown>): void {
    const stdin = entry.child?.stdin;
    if (stdin === null || stdin === undefined) {
      throw new CliUnavailableError();
    }
    stdin.write(`${JSON.stringify(command)}\n`);
  }

  private emit(entry: ChatEntry, event: ChatEvent): void {
    entry.record.lastEventAt = new Date().toISOString();
    entry.events.push(event);
    if (entry.events.length > MAX_CHAT_EVENTS_PER_CHAT) {
      entry.events.splice(0, entry.events.length - MAX_CHAT_EVENTS_PER_CHAT);
      entry.truncated = true;
    }
    for (const subscriber of [...entry.subscribers]) {
      try {
        subscriber.onEvent(event);
      } catch {
        // A broken subscriber (e.g. closed SSE socket) must not fail the chat.
      }
    }
  }

  private endSubscribers(entry: ChatEntry): void {
    const subscribers = [...entry.subscribers];
    entry.subscribers.clear();
    for (const subscriber of subscribers) {
      try {
        subscriber.onEnd?.();
      } catch {
        // Subscriber teardown must not fail other chats.
      }
    }
  }

  private processLine(entry: ChatEntry, rawLine: string): void {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      this.emit(entry, { type: "line", text: sanitizeChatText(line, MAX_SYNTH_LINE_LENGTH) });
      return;
    }
    const event = asRecord(parsed);
    if (event === null) {
      this.emit(entry, { type: "line", text: sanitizeChatText(line, MAX_SYNTH_LINE_LENGTH) });
      return;
    }
    this.applyEventSideEffects(entry, event);
    this.emit(entry, event);
  }

  private applyEventSideEffects(entry: ChatEntry, event: ChatEvent): void {
    if (entry.closed || entry.exited) return;
    const type = event["type"];
    if (type === "started") {
      if (entry.record.status === "starting" || entry.record.status === "running") {
        entry.record.status = "ready";
      }
      const sessionId = event["sessionId"];
      if (typeof sessionId === "string" && sessionId !== "") entry.record.sessionId = sessionId;
      const entryValue = event["entry"];
      if (typeof entryValue === "string") entry.record.agentEntry = entryValue;
      const mode = event["mode"];
      if (typeof mode === "string" && (TASK_MODES as readonly string[]).includes(mode)) {
        entry.record.mode = mode as ChatMode;
      }
      const cwd = event["cwd"];
      if (typeof cwd === "string" && cwd !== "") entry.record.cwd = cwd;
      return;
    }
    if (type === "result") {
      entry.busy = false;
      if (entry.record.status === "starting" || entry.record.status === "running") {
        entry.record.status = "ready";
      }
      const sessionId = event["sessionId"];
      if (typeof sessionId === "string" && sessionId !== "") entry.record.sessionId = sessionId;
      return;
    }
    if (type === "stopped") {
      entry.busy = false;
      if (entry.record.status === "starting" || entry.record.status === "running") {
        entry.record.status = "ready";
      }
      return;
    }
    if (type === "mode") {
      const mode = event["mode"];
      if (typeof mode === "string" && (TASK_MODES as readonly string[]).includes(mode)) {
        entry.record.mode = mode as ChatMode;
      }
    }
    // "line" | "approval" | "undo" | "error" | unknown future types pass
    // through unchanged. An "error" event deliberately does not clear
    // busy: e.g. an approval refused as unknown_scope leaves the run
    // (and its pending approval) still in flight.
  }

  private emitLineCapNote(entry: ChatEntry): void {
    if (entry.lineNoteEmitted) return;
    entry.lineNoteEmitted = true;
    this.emit(entry, { type: "line", text: STDOUT_LINE_TRUNCATED_NOTE });
  }

  /** Process one complete line, truncating past the 64 KiB cap (+ one synth note). */
  private processCappedLine(entry: ChatEntry, rawLine: string): void {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (Buffer.byteLength(line, "utf8") > MAX_STDOUT_LINE_BYTES) {
      this.processLine(entry, truncateLineToBytes(line));
      this.emitLineCapNote(entry);
      return;
    }
    this.processLine(entry, line);
  }

  private async consumeStdout(
    entry: ChatEntry,
    stream: AsyncIterable<string | Buffer | Uint8Array>,
  ): Promise<void> {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    // D-08: once an unterminated line passes the cap, hold only its
    // first cap bytes and discard to its newline (bounded memory).
    let discarding = false;
    try {
      for await (const chunk of stream) {
        let text =
          typeof chunk === "string" ? chunk : decoder.write(Buffer.from(chunk as Uint8Array));
        if (discarding) {
          const newlineIndex = text.indexOf("\n");
          if (newlineIndex < 0) continue;
          this.processLine(entry, buffer);
          this.emitLineCapNote(entry);
          buffer = "";
          discarding = false;
          text = text.slice(newlineIndex + 1);
        }
        buffer += text;
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex >= 0) {
          this.processCappedLine(entry, buffer.slice(0, newlineIndex));
          buffer = buffer.slice(newlineIndex + 1);
          newlineIndex = buffer.indexOf("\n");
        }
        if (Buffer.byteLength(buffer, "utf8") > MAX_STDOUT_LINE_BYTES) {
          buffer = truncateLineToBytes(buffer);
          discarding = true;
        }
      }
    } catch {
      // A broken stdout stream ends line collection; exit settles status.
    }
    buffer += decoder.end();
    if (discarding) {
      this.processLine(entry, buffer);
      this.emitLineCapNote(entry);
    } else if (buffer !== "") {
      for (const part of buffer.split("\n")) {
        this.processCappedLine(entry, part);
      }
    }
  }

  private async drainStderr(
    entry: ChatEntry,
    stream: AsyncIterable<string | Buffer | Uint8Array>,
  ): Promise<void> {
    const decoder = new StringDecoder("utf8");
    try {
      for await (const chunk of stream) {
        const text = typeof chunk === "string" ? chunk : decoder.write(Buffer.from(chunk as Uint8Array));
        entry.stderrBuffer += text;
        if (entry.stderrBuffer.length > 4000) {
          entry.stderrBuffer = entry.stderrBuffer.slice(-4000);
        }
      }
    } catch {
      // Stream teardown races child exit; the tail collected so far stands.
    }
    entry.stderrBuffer += decoder.end();
  }

  private async run(entry: ChatEntry, child: ChatChildLike): Promise<void> {
    const stdoutDone =
      child.stdout !== null
        ? this.consumeStdout(entry, child.stdout).catch(() => undefined)
        : Promise.resolve();
    const stderrDone =
      child.stderr !== undefined && child.stderr !== null
        ? this.drainStderr(entry, child.stderr).catch(() => undefined)
        : Promise.resolve();
    let code: number | null = null;
    try {
      const result = await child.exit;
      code = result !== null && typeof result === "object" ? (result.code ?? null) : null;
    } catch {
      code = null;
    }
    await stdoutDone;
    await stderrDone;
    this.handleExit(entry, code);
  }

  private handleExit(entry: ChatEntry, exitCode: number | null): void {
    if (entry.killTimer !== null) {
      clearTimeout(entry.killTimer);
      entry.killTimer = null;
    }
    if (entry.closed || entry.exited) return;
    entry.exited = true;
    entry.busy = false;
    if (
      entry.record.status === "starting" ||
      entry.record.status === "ready" ||
      entry.record.status === "running"
    ) {
      entry.record.status = "error";
    }
    const tail = this.stderrTailOf(entry);
    const message =
      tail !== "" ? tail : `harness process exited (code ${exitCode === null ? "unknown" : exitCode})`;
    this.emit(entry, { type: "error", code: "harness_exited", message });
    this.endSubscribers(entry);
  }

  private stderrTailOf(entry: ChatEntry): string {
    const lines = entry.stderrBuffer.split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const candidate = sanitizeChatText(lines[i] ?? "", MAX_STDERR_TAIL_LENGTH).trim();
      if (candidate !== "") return candidate;
    }
    return "";
  }
}
