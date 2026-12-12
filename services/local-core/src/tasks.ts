/**
 * Local task spawning for Local Core: runs the agentstore CLI harness
 * headlessly on this device (`node <cliDist> -p "<task>" --output
 * stream-json …`) as a child process and exposes task records plus a
 * replayable/live event stream over the HTTP server in server.ts.
 *
 * Trust boundaries (mirrors the rest of Local Core):
 * - The child gets a scrubbed environment only (see `scrubbedEnv`):
 *   cloud tokens and other secrets from the daemon's environment are
 *   never inherited by the CLI/agent subprocess tree.
 * - At most 4 tasks run concurrently; completed records are kept in a
 *   bounded in-memory ring (last 20). Nothing is persisted here — the
 *   CLI's own session store (`AGENTSTORE_HOME/sessions`) remains the
 *   durable record, read by the Threads view.
 * - Headless approval semantics belong to the CLI: approvals are
 *   denied unless low-risk in Auto mode (CLI policy v1). Exit code 3
 *   from the CLI maps to status `approval_blocked`.
 *
 * The spawn function is injectable for tests (a fake emitting
 * stream-json lines). The default spawner is `node:child_process`
 * with `process.execPath` — zero new dependencies.
 *
 * CLI discovery is honest, never silently falling back to tsx: the
 * resolved dist path must exist or task creation fails with
 * `cli_unavailable`. Resolution order: `$AGENTSTORE_CLI_DIST`, else
 * repo-relative `packages/cli/dist/cli.js` from this module's
 * directory (`src/` under vitest and `dist/` in builds sit at the
 * same depth below `services/local-core/`, three levels below the
 * repo root).
 *
 * Stream-json final event (packages/cli/src/harness.ts `runHeadless`):
 * the last stdout line is `{"type":"result","status":…,"steps":…,
 * "runId":…,"journal":{runId,changed,protectedTouched}|null,…}`.
 * Note the current harness does NOT include `sessionId` in
 * stream-json results (only `--output json` does); when a final line
 * carries `sessionId` it is recorded, otherwise the record simply
 * omits it and the session is visible via `/v1/sessions`.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

export const TASK_MODES = ["plan", "ask", "edit", "auto", "restricted"] as const;
export type TaskMode = (typeof TASK_MODES)[number];

export const MAX_RUNNING_TASKS = 4;
export const MAX_RETAINED_COMPLETED_TASKS = 20;
export const MAX_TASK_EVENTS_PER_TASK = 500;
export const MAX_TASK_TEXT_LENGTH = 10_000;
export const MAX_AGENT_ENTRY_LENGTH = 500;
export const TASK_TEXT_RECORD_LENGTH = 200;
export const DEFAULT_TASK_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_KILL_GRACE_MS = 2000;

export type TaskStatus =
  | "running"
  | "completed"
  | "failed"
  | "approval_blocked"
  | "error"
  | "stopped";

export interface TaskRecord {
  id: string;
  status: TaskStatus;
  exitCode: number | null;
  startedAt: string;
  endedAt: string | null;
  /** Task text truncated to 200 chars for display. */
  task: string;
  agentEntry: string | null;
  mode: TaskMode;
  sessionId?: string;
  journalChanged?: number;
  /** True when stdout lines were dropped past the per-task cap. */
  eventsTruncated: boolean;
}

export interface CreateTaskInput {
  task: string;
  agentEntry?: string;
  mode?: TaskMode;
}

/** Validated shape returned by `validateCreateTaskInput`. */
export interface ValidatedCreateTaskInput {
  task: string;
  agentEntry?: string;
  mode: TaskMode;
}

export class TaskValidationError extends Error {
  readonly code = "validation_error";
  constructor(message: string) {
    super(message);
    this.name = "TaskValidationError";
  }
}

export class TaskLimitError extends Error {
  readonly code = "task_limit";
  constructor(message = "Too many tasks are already running on this device. Wait for one to finish and try again.") {
    super(message);
    this.name = "TaskLimitError";
  }
}

export class CliUnavailableError extends Error {
  readonly code = "cli_unavailable";
  constructor(message = "The agentstore CLI is not available on this machine. Build the CLI (packages/cli/dist) and try again.") {
    super(message);
    this.name = "CliUnavailableError";
  }
}

export class TaskNotFoundError extends Error {
  readonly code = "task_not_found";
  constructor(message = "No task with that id on this device.") {
    super(message);
    this.name = "TaskNotFoundError";
  }
}

/* ------------------------------ env scrub ------------------------------ */

const SCRUB_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "path",
  "systemroot",
  "windir",
  "home",
  "userprofile",
  "agentstore_home",
  "localappdata",
]);

/**
 * Environment passed to a spawned CLI child: only PATH,
 * SystemRoot/windir (Windows), HOME/USERPROFILE, AGENTSTORE_HOME
 * (when configured/non-empty), and LOCALAPPDATA survive. Everything
 * else — notably AGENTSTORE_TOKEN and any other cloud credentials —
 * is dropped so the agent subprocess tree can never inherit them.
 */
export function scrubbedEnv(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) {
    const lower = key.toLowerCase();
    if (!SCRUB_ALLOWED_KEYS.has(lower)) continue;
    if (value === undefined) continue;
    if (lower === "agentstore_home" && value.trim() === "") continue;
    out[key] = value;
  }
  return out;
}

/* --------------------------- CLI dist resolution --------------------------- */

/**
 * Resolve the CLI dist entrypoint, or null when it does not exist.
 * `$AGENTSTORE_CLI_DIST` wins when set; otherwise the repo-relative
 * `packages/cli/dist/cli.js` three levels up from this module's
 * directory. No tsx fallback: a missing dist is `cli_unavailable`.
 */
export function resolveCliDistPath(
  env: NodeJS.ProcessEnv = process.env,
  moduleDir: string = path.dirname(fileURLToPath(import.meta.url)),
): string | null {
  const override = env["AGENTSTORE_CLI_DIST"]?.trim();
  const candidate =
    override !== undefined && override !== ""
      ? path.resolve(override)
      : path.join(moduleDir, "..", "..", "..", "packages", "cli", "dist", "cli.js");
  try {
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/* ------------------------------ spawn seam ------------------------------ */

export interface SpawnOptions {
  cwd: string;
  env: Record<string, string | undefined>;
}

export interface ChildProcessLike {
  stdout: AsyncIterable<string | Buffer | Uint8Array> | null;
  stderr?: AsyncIterable<string | Buffer | Uint8Array> | null;
  kill(signal?: string): unknown;
  exit: Promise<{ code: number | null }>;
}

export type SpawnFn = (argv: readonly string[], opts: SpawnOptions) => ChildProcessLike;

/** Default spawner: `node:child_process` spawn of the current Node. */
export function defaultSpawnFn(argv: readonly string[], opts: SpawnOptions): ChildProcessLike {
  const child = spawn(process.execPath, [...argv], {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let resolveExit!: (value: { code: number | null }) => void;
  const exit = new Promise<{ code: number | null }>((resolve) => {
    resolveExit = resolve;
  });
  child.once("error", () => resolveExit({ code: null }));
  child.once("close", (code: number | null) => resolveExit({ code }));
  return {
    stdout: (child.stdout ?? null) as ChildProcessLike["stdout"],
    stderr: (child.stderr ?? null) as ChildProcessLike["stderr"],
    kill: (signal?: string): boolean => {
      try {
        return child.kill(signal as NodeJS.Signals | undefined);
      } catch {
        return false;
      }
    },
    exit,
  };
}

/* ------------------------------ validation ------------------------------ */

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Validate raw create-task input. Throws TaskValidationError. */
export function validateCreateTaskInput(input: unknown): ValidatedCreateTaskInput {
  const record = asRecord(input);
  if (record === null) {
    throw new TaskValidationError("Request body must be a JSON object with a task.");
  }
  const taskRaw = record["task"];
  if (
    typeof taskRaw !== "string" ||
    taskRaw.length < 1 ||
    taskRaw.length > MAX_TASK_TEXT_LENGTH ||
    taskRaw.trim().length === 0
  ) {
    throw new TaskValidationError(
      `task must be a non-empty string of at most ${MAX_TASK_TEXT_LENGTH} characters.`,
    );
  }
  const modeRaw = record["mode"];
  let mode: TaskMode = "ask";
  if (modeRaw !== undefined) {
    if (
      typeof modeRaw !== "string" ||
      !(TASK_MODES as readonly string[]).includes(modeRaw)
    ) {
      throw new TaskValidationError(`mode must be one of ${TASK_MODES.join("|")}.`);
    }
    mode = modeRaw as TaskMode;
  }
  const agentRaw = record["agentEntry"];
  let agentEntry: string | undefined;
  if (agentRaw !== undefined && agentRaw !== null) {
    if (typeof agentRaw !== "string" || agentRaw.length > MAX_AGENT_ENTRY_LENGTH) {
      throw new TaskValidationError(
        `agentEntry must be a string of at most ${MAX_AGENT_ENTRY_LENGTH} characters.`,
      );
    }
    const trimmed = agentRaw.trim();
    if (trimmed !== "") agentEntry = trimmed;
  }
  return {
    task: taskRaw,
    ...(agentEntry !== undefined ? { agentEntry } : {}),
    mode,
  };
}

/* --------------------------- stream-json parsing --------------------------- */

interface FinalLineCandidate {
  status: string;
  sessionId?: string;
  journalChanged?: number;
}

/**
 * Parse one stdout line as a stream-json final candidate: the last
 * parseable JSON object line carrying a string `status` field wins.
 * Extracts `sessionId` when present and the journal change count
 * (`journal.changed`, or a direct numeric `journalChanged`).
 */
export function parseFinalLineCandidate(line: string): FinalLineCandidate | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (record === null) return null;
  const status = record["status"];
  if (typeof status !== "string" || status === "") return null;
  const candidate: FinalLineCandidate = { status };
  const sessionId = record["sessionId"];
  if (typeof sessionId === "string" && sessionId !== "") candidate.sessionId = sessionId;
  const directChanged = record["journalChanged"];
  if (typeof directChanged === "number" && Number.isFinite(directChanged)) {
    candidate.journalChanged = directChanged;
  } else {
    const journal = asRecord(record["journal"]);
    const changed = journal?.["changed"];
    if (typeof changed === "number" && Number.isFinite(changed)) {
      candidate.journalChanged = changed;
    } else if (typeof record["journal"] === "number" && Number.isFinite(record["journal"])) {
      candidate.journalChanged = record["journal"] as number;
    }
  }
  return candidate;
}

/* ------------------------------ TaskRunner ------------------------------ */

export interface TaskRunnerOptions {
  /** Injectable spawn seam (tests). Defaults to node:child_process. */
  spawnFn?: SpawnFn;
  /** Injectable CLI dist resolver returning a path or null. */
  resolveCliDist?: () => string | null;
  /** Environment source for scrubbing, CLI dist, and task cwd. */
  env?: NodeJS.ProcessEnv;
  /** Explicit task cwd; wins over $LOCAL_CORE_TASK_CWD and process.cwd(). */
  cwd?: string;
  timeoutMs?: number;
  killGraceMs?: number;
  maxRunning?: number;
}

interface Subscriber {
  onLine: (line: string) => void;
  onEnd?: () => void;
}

interface TaskEntry {
  record: TaskRecord;
  child: ChildProcessLike | null;
  lines: string[];
  truncated: boolean;
  subscribers: Set<Subscriber>;
  stopRequested: boolean;
  timedOut: boolean;
  finalized: boolean;
  finalCandidate: FinalLineCandidate | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  killTimer: ReturnType<typeof setTimeout> | null;
  done: Promise<void>;
  resolveDone: () => void;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed !== "" ? trimmed : undefined;
}

function copyRecord(record: TaskRecord): TaskRecord {
  return { ...record };
}

export class TaskRunner {
  private readonly spawnFn: SpawnFn;
  private readonly isDefaultSpawn: boolean;
  private readonly resolveCliDistFn: () => string | null;
  private readonly env: NodeJS.ProcessEnv;
  private readonly explicitCwd: string | undefined;
  private readonly timeoutMs: number;
  private readonly killGraceMs: number;
  private readonly maxRunning: number;
  private readonly entries = new Map<string, TaskEntry>();

  constructor(opts: TaskRunnerOptions = {}) {
    this.env = opts.env ?? process.env;
    this.isDefaultSpawn = opts.spawnFn === undefined;
    this.spawnFn = opts.spawnFn ?? defaultSpawnFn;
    this.resolveCliDistFn = opts.resolveCliDist ?? ((): string | null => resolveCliDistPath(this.env));
    this.explicitCwd = opts.cwd;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
    this.killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.maxRunning = opts.maxRunning ?? MAX_RUNNING_TASKS;
  }

  runningCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (!entry.finalized) count += 1;
    }
    return count;
  }

  /** Retained records, newest first (ring of last 20 completed + running). */
  listTasks(): TaskRecord[] {
    return [...this.entries.values()].reverse().map((entry) => copyRecord(entry.record));
  }

  getTask(id: string): TaskRecord | undefined {
    const entry = this.entries.get(id);
    return entry === undefined ? undefined : copyRecord(entry.record);
  }

  getEvents(id: string): { lines: string[]; truncated: boolean } | undefined {
    const entry = this.entries.get(id);
    if (entry === undefined) return undefined;
    return { lines: [...entry.lines], truncated: entry.truncated };
  }

  /**
   * Validate, gate on the concurrency cap, resolve the CLI dist, and
   * spawn. Throws TaskValidationError (400), TaskLimitError (429), or
   * CliUnavailableError (503); the HTTP layer maps codes.
   */
  createTask(input: unknown): TaskRecord {
    const validated = validateCreateTaskInput(input);
    if (this.runningCount() >= this.maxRunning) {
      throw new TaskLimitError();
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
    const cwd = this.explicitCwd ?? nonEmpty(this.env["LOCAL_CORE_TASK_CWD"]) ?? process.cwd();
    const argv: string[] = [
      cliDist,
      "-p",
      validated.task,
      "--output",
      "stream-json",
      ...(validated.agentEntry !== undefined ? ["--agent", validated.agentEntry] : []),
      "--mode",
      validated.mode,
    ];
    let child: ChildProcessLike;
    try {
      child = this.spawnFn(argv, { cwd, env: scrubbedEnv(this.env) });
    } catch {
      throw new CliUnavailableError();
    }
    if (child === null || typeof child !== "object" || child.exit === undefined) {
      throw new CliUnavailableError();
    }

    const id = randomUUID();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const record: TaskRecord = {
      id,
      status: "running",
      exitCode: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      task: validated.task.slice(0, TASK_TEXT_RECORD_LENGTH),
      agentEntry: validated.agentEntry ?? null,
      mode: validated.mode,
      eventsTruncated: false,
    };
    const entry: TaskEntry = {
      record,
      child,
      lines: [],
      truncated: false,
      subscribers: new Set(),
      stopRequested: false,
      timedOut: false,
      finalized: false,
      finalCandidate: null,
      timeoutTimer: null,
      killTimer: null,
      done,
      resolveDone,
    };
    this.entries.set(id, entry);
    entry.timeoutTimer = setTimeout(() => {
      if (entry.finalized) return;
      entry.timedOut = true;
      this.killChild(entry);
    }, this.timeoutMs);
    entry.timeoutTimer.unref?.();
    void this.run(entry, child).catch(() => undefined);
    this.pruneCompleted();
    return copyRecord(record);
  }

  /**
   * Subscribe to a task's stdout lines: replays the buffered lines
   * first (synchronously), then delivers live lines. `onEnd` fires
   * once at finalization — or immediately after replay when the task
   * already ended. Returns the unsubscribe function.
   */
  subscribe(id: string, onLine: (line: string) => void, onEnd?: () => void): () => void {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      throw new TaskNotFoundError();
    }
    for (const line of [...entry.lines]) {
      onLine(line);
    }
    if (entry.finalized) {
      onEnd?.();
      return () => undefined;
    }
    const subscriber: Subscriber = onEnd !== undefined ? { onLine, onEnd } : { onLine };
    entry.subscribers.add(subscriber);
    return () => {
      entry.subscribers.delete(subscriber);
    };
  }

  /**
   * Stop a running task (SIGTERM, then SIGKILL after the grace
   * window). Already-ended tasks return their record unchanged.
   */
  async stopTask(id: string): Promise<TaskRecord> {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      throw new TaskNotFoundError();
    }
    if (entry.finalized) {
      return copyRecord(entry.record);
    }
    entry.stopRequested = true;
    entry.record.status = "stopped";
    this.killChild(entry);
    // Bounded wait so the returned record is final in the common case
    // (child exits on SIGTERM/SIGKILL) without hanging on a child
    // that ignores both signals.
    await Promise.race([
      entry.done,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.killGraceMs + 500);
        timer.unref?.();
      }),
    ]);
    return copyRecord(entry.record);
  }

  /** Kill every running task (server shutdown). */
  dispose(): void {
    for (const entry of this.entries.values()) {
      if (!entry.finalized) {
        entry.stopRequested = true;
        this.killChild(entry);
      }
    }
  }

  /* ------------------------------ internals ------------------------------ */

  private killChild(entry: TaskEntry): void {
    if (entry.finalized || entry.child === null) return;
    try {
      entry.child.kill("SIGTERM");
    } catch {
      // Child already gone; the exit promise settles finalization.
    }
    if (entry.killTimer !== null) clearTimeout(entry.killTimer);
    entry.killTimer = setTimeout(() => {
      if (entry.finalized || entry.child === null) return;
      try {
        entry.child.kill("SIGKILL");
      } catch {
        // As above.
      }
    }, this.killGraceMs);
    entry.killTimer.unref?.();
  }

  private emitLine(entry: TaskEntry, line: string): void {
    entry.lines.push(line);
    if (entry.lines.length > MAX_TASK_EVENTS_PER_TASK) {
      entry.lines.splice(0, entry.lines.length - MAX_TASK_EVENTS_PER_TASK);
      entry.truncated = true;
      entry.record.eventsTruncated = true;
    }
    for (const subscriber of [...entry.subscribers]) {
      try {
        subscriber.onLine(line);
      } catch {
        // A broken subscriber (e.g. closed SSE socket) must not fail the task.
      }
    }
  }

  private processLine(entry: TaskEntry, rawLine: string): void {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") return;
    const candidate = parseFinalLineCandidate(line);
    if (candidate !== null) {
      entry.finalCandidate = candidate;
    }
    this.emitLine(entry, line);
  }

  private async consumeStdout(
    entry: TaskEntry,
    stream: AsyncIterable<string | Buffer | Uint8Array>,
  ): Promise<void> {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    try {
      for await (const chunk of stream) {
        const text =
          typeof chunk === "string" ? chunk : decoder.write(Buffer.from(chunk));
        buffer += text;
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex >= 0) {
          this.processLine(entry, buffer.slice(0, newlineIndex));
          buffer = buffer.slice(newlineIndex + 1);
          newlineIndex = buffer.indexOf("\n");
        }
      }
    } catch {
      // A broken stdout stream ends line collection; exit settles status.
    }
    buffer += decoder.end();
    if (buffer !== "") {
      // Flush a final unterminated line (split on any embedded \n too).
      for (const part of buffer.split("\n")) {
        this.processLine(entry, part);
      }
    }
  }

  private async drainStderr(
    stream: AsyncIterable<string | Buffer | Uint8Array>,
  ): Promise<void> {
    try {
      for await (const _chunk of stream) {
        // Discarded: stream-json carries events on stdout; draining
        // stderr only prevents a full pipe from blocking the child.
      }
    } catch {
      // Stream teardown races child exit; nothing to surface.
    }
  }

  private async run(entry: TaskEntry, child: ChildProcessLike): Promise<void> {
    const stdoutDone =
      child.stdout !== null
        ? this.consumeStdout(entry, child.stdout).catch(() => undefined)
        : Promise.resolve();
    if (child.stderr !== undefined && child.stderr !== null) {
      void this.drainStderr(child.stderr).catch(() => undefined);
    }
    let code: number | null = null;
    try {
      const result = await child.exit;
      code = result !== null && typeof result === "object" ? (result.code ?? null) : null;
    } catch {
      code = null;
    }
    await stdoutDone;
    this.finalize(entry, code);
  }

  private finalize(entry: TaskEntry, exitCode: number | null): void {
    if (entry.finalized) return;
    entry.finalized = true;
    if (entry.timeoutTimer !== null) clearTimeout(entry.timeoutTimer);
    if (entry.killTimer !== null) clearTimeout(entry.killTimer);
    entry.timeoutTimer = null;
    entry.killTimer = null;

    const candidate = entry.finalCandidate;
    if (candidate !== null) {
      if (candidate.sessionId !== undefined) entry.record.sessionId = candidate.sessionId;
      if (candidate.journalChanged !== undefined) {
        entry.record.journalChanged = candidate.journalChanged;
      }
    }
    entry.record.exitCode = exitCode;
    entry.record.endedAt = new Date().toISOString();

    let status: TaskStatus;
    if (entry.stopRequested) {
      status = "stopped";
    } else if (entry.timedOut) {
      status = "error";
    } else if (exitCode === 0) {
      status = "completed";
    } else if (exitCode === 3) {
      status = "approval_blocked";
    } else if (exitCode === 4 || exitCode === 1) {
      status = "failed";
    } else if (candidate?.status === "completed") {
      status = "completed";
    } else if (candidate?.status === "error") {
      status = "error";
    } else {
      status = "error";
    }
    entry.record.status = status;

    const subscribers = [...entry.subscribers];
    entry.subscribers.clear();
    for (const subscriber of subscribers) {
      try {
        subscriber.onEnd?.();
      } catch {
        // Subscriber teardown must not fail finalization of other tasks.
      }
    }
    this.pruneCompleted();
    entry.resolveDone();
  }

  private pruneCompleted(): void {
    const ended: TaskEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.finalized) ended.push(entry);
    }
    while (ended.length > MAX_RETAINED_COMPLETED_TASKS) {
      const oldest = ended.shift();
      if (oldest === undefined) break;
      this.entries.delete(oldest.record.id);
    }
  }
}
