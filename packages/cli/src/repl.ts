/**
 * Harness v1 interactive REPL (`agentstore` with no args on a TTY).
 *
 * Line-based over node:readline with injected stdin/stdout streams, an
 * injected session factory, home dir, cwd, clock and interrupt source,
 * so tests drive it with fake streams (PassThrough) and a fake session.
 * The real session is harness.ts over the local Emulator; a future
 * hostd split swaps the factory without touching this loop.
 *
 * Trust (security review D-04): decisions and project approvals live
 * in the USER store — `<home>/trust/<sha256(canonical project path)
 * slice 32>.json` under $AGENTSTORE_HOME or ~/.agentstore — never in
 * the project tree. An in-repo `.agentstore/trust.json` (plantable by
 * a cloned repo) is ignored entirely and a boot note says so. A first
 * run for a project asks before anything runs; declining (or an
 * untrusted home record) forces restricted mode. Harness v1 loads no
 * hooks/config from the project folder at all — that statement is
 * printed at startup, trusted or not.
 *
 * Approvals are inline and full-line: y=once, n=deny, t=task-scoped,
 * p=project-scoped (persisted in the home trust store after printing
 * the exact scope). Empty line, EOF and Ctrl-C all deny — never
 * default-approve.
 */
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createInterface, type Interface } from "node:readline";

import { formatDoctorReport, runDoctor } from "./doctor.js";
import {
  HARNESS_MODES,
  createHarnessSession,
  isHarnessMode,
  resolveHarnessEntry,
  sanitizeTerminal,
  sessionAssistantBody,
  sessionDenialBody,
  sessionSystemBody,
  type ApprovalOutcome,
  type ApprovalRequestView,
  type HarnessMode,
  type HarnessSession,
  type SendTaskHandlers,
  type SessionFactory,
} from "./harness.js";
import {
  appendMessage as appendSessionMessage,
  createSession as createPersistedSession,
  findSessionIdMatches,
  getSession as getPersistedSession,
  listSessions,
  renameSession,
  resolveSessionHome,
  resolveSessionId,
  resumeLatest,
  updateSessionMeta,
  type SessionMeta,
} from "./session-store.js";
import { probeLocalCore, type LocalCoreStatus } from "./local.js";
import {
  listJournalRuns,
  readJournalRun,
  undo as undoJournalRun,
  type JournalRun,
} from "./journal.js";

const ESC_CHAR = String.fromCharCode(27);

/** One remembered project approval, as stored in the home trust file. */
export interface TrustApproval {
  scopeKey: string;
  /** Approval scope that granted it ("task" is never persisted; "project" here). */
  scope: string;
  /** ISO timestamp the approval was granted ("" for legacy string entries). */
  grantedAt: string;
}

/**
 * Home trust record (D-04): `{projectPath, trusted, approvals, updatedAt}`
 * stored OUTSIDE the project at `<home>/trust/<key>.json`. `ts` is kept
 * as a legacy alias of `updatedAt` for pre-relocation callers/tests.
 */
export interface TrustFile {
  projectPath?: string;
  trusted: boolean;
  approvals: TrustApproval[];
  updatedAt?: string;
  /** Legacy alias of updatedAt (pre-relocation files used `ts`). */
  ts?: string;
}

/**
 * Canonical project path for trust keying: realpath (symlinks resolved),
 * lowercased on win32 so case-only spellings share one trust record.
 * Falls back to the resolved absolute path when the dir does not exist.
 */
export function canonicalProjectPath(projectPath: string): string {
  let resolved: string;
  try {
    resolved = realpathSync.native(projectPath);
  } catch {
    resolved = path.resolve(projectPath);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Trust-file key: first 32 hex chars of sha256(canonical project path). */
export function trustKeyForProject(projectPath: string): string {
  return createHash("sha256")
    .update(canonicalProjectPath(projectPath), "utf8")
    .digest("hex")
    .slice(0, 32);
}

/**
 * Home trust file for a project: `<home>/trust/<key>.json` where home =
 * resolveSessionHome(env, homeDirOverride) ($AGENTSTORE_HOME, else
 * ~/.agentstore). The in-repo `<cwd>/.agentstore/trust.json` is never
 * used (see inRepoTrustFilePath) — a cloned repo cannot plant trust.
 */
export function trustFilePath(
  projectPath: string,
  env: Record<string, string | undefined> = process.env,
  homeDirOverride?: string,
): string {
  const home = resolveSessionHome(env, homeDirOverride);
  return path.join(home, "trust", `${trustKeyForProject(projectPath)}.json`);
}

/** The legacy in-repo location. Existence is only used for the boot note. */
export function inRepoTrustFilePath(cwd: string): string {
  return path.join(path.resolve(cwd), ".agentstore", "trust.json");
}

function normalizeTrustApprovals(value: unknown): TrustApproval[] {
  if (!Array.isArray(value)) return [];
  const out: TrustApproval[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry === "string") {
      // Legacy string entry (pre-relocation shape): scopeKey only.
      if (entry !== "") out.push({ scopeKey: entry, scope: "project", grantedAt: "" });
    } else if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      if (typeof rec["scopeKey"] !== "string" || rec["scopeKey"] === "") continue;
      out.push({
        scopeKey: rec["scopeKey"],
        scope: typeof rec["scope"] === "string" && rec["scope"] !== "" ? rec["scope"] : "project",
        grantedAt: typeof rec["grantedAt"] === "string" ? rec["grantedAt"] : "",
      });
    }
  }
  return out;
}

/**
 * Read the HOME trust record for a project; null when absent or
 * unparseable. The in-repo `.agentstore/trust.json` is never read.
 */
export function readTrust(
  projectPath: string,
  env: Record<string, string | undefined> = process.env,
  homeDirOverride?: string,
): TrustFile | null {
  const file = trustFilePath(projectPath, env, homeDirOverride);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec["trusted"] !== "boolean") return null;
    const updatedAt =
      typeof rec["updatedAt"] === "string" ? rec["updatedAt"]
      : typeof rec["ts"] === "string" ? rec["ts"]
      : "";
    return {
      projectPath:
        typeof rec["projectPath"] === "string" && rec["projectPath"] !== ""
          ? rec["projectPath"]
          : canonicalProjectPath(projectPath),
      trusted: rec["trusted"],
      approvals: normalizeTrustApprovals(rec["approvals"]),
      updatedAt,
      ts: updatedAt,
    };
  } catch {
    return null;
  }
}

/**
 * Persist the trust decision to the home trust store (0600 best-effort;
 * chmod is advisory on Windows). True on success; caller decides how to
 * degrade. The stored projectPath is always the canonical path of
 * `projectPath`, regardless of what the caller put in the record.
 */
export function writeTrust(
  projectPath: string,
  trust: TrustFile,
  env: Record<string, string | undefined> = process.env,
  homeDirOverride?: string,
): boolean {
  try {
    const file = trustFilePath(projectPath, env, homeDirOverride);
    mkdirSync(path.dirname(file), { recursive: true });
    const updatedAt = trust.updatedAt ?? trust.ts ?? new Date().toISOString();
    const record = {
      projectPath: canonicalProjectPath(projectPath),
      trusted: trust.trusted === true,
      approvals: normalizeTrustApprovals(trust.approvals as unknown),
      updatedAt,
    };
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      // best-effort: mode is not enforceable everywhere (e.g. Windows ACLs)
    }
    return true;
  } catch {
    return false;
  }
}

/** Data dir for history: $AGENTSTORE_HOME or ~/.agentstore (session-store resolver). */
export function resolveAgentstoreHome(
  env: Record<string, string | undefined>,
  homeDirOverride?: string,
): string {
  return resolveSessionHome(env, homeDirOverride);
}

export interface InterruptSource {
  on(event: "SIGINT", listener: () => void): unknown;
}

export interface ReplDeps {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  isTTY: boolean;
  cwd?: string;
  /** --agent value (entry path). */
  entry?: string;
  /** --mode value. */
  mode?: HarnessMode;
  sessionFactory?: SessionFactory;
  env?: Record<string, string | undefined>;
  /** Explicit data dir; else $AGENTSTORE_HOME or ~/.agentstore. */
  homeDir?: string;
  /**
   * Session persistence (ADR-0019): on by default. `persist:false` (the
   * CLI maps --no-persist / AGENTSTORE_NO_PERSIST=1 here) prints the
   * boot notice once and skips every store call. `sessionHome`
   * overrides the store dir (defaults to `homeDir` resolution above).
   */
  persist?: boolean;
  sessionHome?: string;
  /** Boot by resuming the persisted session with this unique id prefix. */
  resume?: string;
  /** Extra Ctrl-C source (tests); production passes process. */
  interruptEmitter?: InterruptSource;
  /** /doctor text; default runs the existing doctor checks. */
  doctorText?: () => Promise<string>;
  /**
   * ADR-0020: best-effort Local Core status probe for the boot policy
   * notice; default probes the loopback core (`LOCAL_CORE_URL` ?? the
   * ADR-0017 default). Display only — errors are swallowed and never
   * block or fail the REPL.
   */
  localCorePolicyProbe?: () => Promise<LocalCoreStatus | null>;
  /** Clock for trust timestamps (tests). */
  nowIso?: () => string;
}

const NOT_IN_V1 = new Set([
  "diff", "compact", "rewind", "fork", "export",
  "model", "config", "mcp", "memory", "review", "share", "login",
  "logout", "plugin", "plugins", "commit", "branch", "init",
]);

const REPL_HELP = [
  "harness v1 commands:",
  "  <task text>            run a task (end a line with \\ to continue)",
  "  /help                  this help",
  "  /new                   fresh session (new run context; new saved session)",
  "  /threads               list saved sessions (newest first; * = current)",
  "  /resume <id-prefix>    continue a saved session (see /threads)",
  "  /rename <title>        rename the current saved session",
  "  /clear                 clear the screen (TTY only)",
  "  /agent                 list flagship agent candidates",
  "  /agent <entry>         use <entry> for the next task (keeps the same",
  "                         saved session; its agent entry is updated)",
  "  /mode [plan|ask|edit|auto|restricted]   show or set approval mode (CLI policy v1)",
  "  /cost                  session totals from run records",
  "  /changes               file changes from the last journaled run",
  "  /undo                  undo the last journaled run (your later edits are kept)",
  "  /doctor                environment checks",
  "  /verbose [on|off]      print full event JSON lines instead of compact titles",
  "  /steer <task>          stop the current run, then start <task> (v1: no in-place steering)",
  "  /quit, /exit           leave (Ctrl-C at the prompt also leaves; Ctrl-C during a run stops it)",
  "approvals: y once, n deny, t remember for this task session, p remember for this project;",
  "empty line, EOF and Ctrl-C deny. Modes are CLI-side policy v1 (plan denies, ask prompts,",
  "edit prompts unless low/none-risk, auto prompts — risk labels are agent-supplied and",
  "never auto-approve — restricted denies all; plan/restricted ignore remembered scopes).",
  "trust is stored in your home folder ($AGENTSTORE_HOME/trust), never in the project.",
  "file journal: each run snapshots the project before/after under the session home;",
  "--no-persist disables the journal (nothing is captured). Protected files (.env, keys)",
  "are never copied. /undo is hash-guarded: files you edited after the run are kept.",
].join("\n");

type Phase = "idle" | "run" | "approval";

class LineReader {
  private readonly rl: Interface;
  private readonly output: NodeJS.WritableStream;
  private queue: string[] = [];
  private waiter: ((line: string | null) => void) | null = null;
  private closedFlag = false;

  constructor(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, terminal: boolean) {
    this.output = output;
    this.rl = createInterface({ input, output, terminal, historySize: 0 });
    this.rl.on("line", (line: string) => {
      if (this.waiter !== null) {
        const w = this.waiter;
        this.waiter = null;
        w(line);
      } else {
        this.queue.push(line);
      }
    });
    this.rl.on("close", () => {
      this.closedFlag = true;
      if (this.waiter !== null) {
        const w = this.waiter;
        this.waiter = null;
        w(null);
      }
    });
  }

  onSigint(listener: () => void): void {
    this.rl.on("SIGINT", listener);
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  async ask(prompt: string): Promise<string | null> {
    if (this.closedFlag) return null;
    const queued = this.queue.shift();
    if (queued !== undefined) return queued;
    try {
      this.rl.setPrompt(prompt);
      this.rl.prompt();
    } catch {
      this.write(prompt);
    }
    return new Promise<string | null>((resolve) => {
      this.waiter = resolve;
    });
  }

  /** Abort a pending ask without closing (approval Ctrl-C = deny). */
  abortPending(): void {
    if (this.waiter !== null) {
      const w = this.waiter;
      this.waiter = null;
      w(null);
    }
  }

  /** Drop typed-ahead lines (spec: clear pending input before approvals). */
  discardQueued(): void {
    this.queue = [];
  }

  write(text: string): void {
    this.output.write(text.endsWith("\n") ? text : `${text}\n`);
  }

  rawWrite(text: string): void {
    this.output.write(text);
  }

  close(): void {
    try {
      this.rl.close();
    } catch {
      // already closed
    }
  }
}

function appendHistoryBestEffort(homeDir: string, line: string): void {
  try {
    mkdirSync(homeDir, { recursive: true });
    appendFileSync(path.join(homeDir, "history"), `${line.replace(/\r?\n/g, " ")}\n`, "utf8");
  } catch {
    // history is best-effort; never crash the REPL on IO errors
  }
}

export async function runRepl(deps: ReplDeps): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const nowIso = deps.nowIso ?? ((): string => new Date().toISOString());
  const reader = new LineReader(deps.stdin, deps.stdout, deps.isTTY);
  const print = (text: string): void => reader.write(sanitizeTerminal(text));

  let phase: Phase = "idle";
  let exitRequested = false;
  let session: HarnessSession | null = null;
  let lastInterruptAt = 0;
  const dispatchInterrupt = (): void => {
    const now = Date.now();
    if (now - lastInterruptAt < 250) return;
    lastInterruptAt = now;
    if (phase === "approval") {
      reader.abortPending();
    } else if (phase === "run" && session !== null) {
      print("Ctrl-C: stopping run (steer = stop + new task in v1)…");
      void session.stop().catch(() => undefined);
    } else {
      exitRequested = true;
      reader.close();
    }
  };
  reader.onSigint(dispatchInterrupt);
  deps.interruptEmitter?.on("SIGINT", dispatchInterrupt);

  const resolution = resolveHarnessEntry(deps.entry, cwd);
  if (resolution.chosen === null) {
    if (deps.entry !== undefined && deps.entry !== "") {
      print(`error: entry not found: ${deps.entry}`);
    } else {
      print(`error: no agent entry found (looked under agents/flagship in ${cwd} and parents, plus agent.ts-style entries in ${cwd}).`);
      print("found: none");
      if (resolution.candidates.length > 0) {
        for (const c of resolution.candidates) print(`  candidate: ${c}`);
      }
      print("pass --agent <entry> to pick an agent, or run from the repo root.");
    }
    reader.close();
    return 2;
  }
  let currentEntry = resolution.chosen;
  const candidates = resolution.candidates;

  // --- Trust (D-04: home store only. First run for this project asks;
  // declining forces restricted. An in-repo .agentstore/trust.json is
  // ignored entirely — it is plantable by a cloned repo.) ---
  const homeDir = resolveAgentstoreHome(env, deps.homeDir);
  if (existsSync(inRepoTrustFilePath(cwd))) {
    print(
      "Note: in-repo .agentstore/trust.json ignored (security) — trust is stored in your home folder; answer the prompt to trust this project.",
    );
  }
  let mode: HarnessMode = deps.mode ?? "ask";
  let trust = readTrust(cwd, env, deps.homeDir);
  let projectTrustApprovals: TrustApproval[] = trust?.approvals ?? [];
  let projectApprovals: string[] = projectTrustApprovals.map((a) => a.scopeKey);
  if (trust === null) {
    print("Trust this project? Agents here can read files in this folder [y/N]");
    print("harness v1 loads no hooks/config from this folder.");
    const answer = await reader.ask("Trust this project? Agents here can read files in this folder [y/N] ");
    const yes = answer !== null && /^(y|yes)$/i.test(answer.trim());
    trust = {
      projectPath: canonicalProjectPath(cwd),
      trusted: yes,
      approvals: [],
      updatedAt: nowIso(),
      ts: nowIso(),
    };
    const persisted = writeTrust(cwd, trust, env, deps.homeDir);
    if (!persisted) {
      print("warning: could not persist the trust decision; continuing restricted-mode safeguards.");
      trust = { trusted: false, approvals: [], updatedAt: nowIso(), ts: nowIso() };
    }
    projectTrustApprovals = [];
    projectApprovals = [];
  }
  if (!trust.trusted) {
    mode = "restricted";
    print("not trusted — restricted mode (CLI policy v1): approvals will be denied; untrusted project safeguards on.");
    print("harness v1 loads no hooks/config from this folder.");
  } else {
    print("harness v1 loads no hooks/config from this folder.");
  }
  try {
    mkdirSync(homeDir, { recursive: true });
  } catch {
    // history stays best-effort
  }

  // --- Session persistence (ADR-0019): JSONL store, on by default ---
  const persistRequested =
    deps.persist !== undefined ? deps.persist : env["AGENTSTORE_NO_PERSIST"] !== "1";
  let persistEnabled = persistRequested;
  const sessionHome = deps.sessionHome ?? homeDir;
  let persistedMeta: SessionMeta | null = null;
  let persistWarned = false;
  const quotedTitle = (m: SessionMeta): string => (m.title === "" ? '"(untitled)"' : `"${m.title}"`);
  const persistAppend = async (msg: {
    role: "user" | "assistant" | "system";
    body: string;
    runId?: string;
  }): Promise<void> => {
    if (!persistEnabled || persistedMeta === null) return;
    try {
      await appendSessionMessage(sessionHome, persistedMeta.id, msg);
    } catch (err) {
      // Fail soft like history: warn once, then stop saving (never crash a task).
      persistEnabled = false;
      if (!persistWarned) {
        persistWarned = true;
        print(
          `warning: session persistence failed (${err instanceof Error ? err.message : String(err)}); continuing without saving messages`,
        );
      }
    }
  };
  const persistMetaUpdate = async (patch: {
    title?: string;
    mode?: string;
    agentEntry?: string;
  }): Promise<void> => {
    if (!persistEnabled || persistedMeta === null) return;
    try {
      persistedMeta = await updateSessionMeta(sessionHome, persistedMeta.id, patch);
    } catch {
      // best-effort bookkeeping; the run itself is unaffected
    }
  };

  let lastJournalRunId: string | null = null;
  let lastJournalSession: HarnessSession | null = null;
  const getLastJournalSession = (): HarnessSession | null => lastJournalSession;
  const factory: SessionFactory = deps.sessionFactory ?? createHarnessSession;
  const openSession = async (entry: string): Promise<HarnessSession> => {
    const created = await factory({
      entry,
      cwd,
      env,
      mode,
      rememberedScopes: projectApprovals,
      // File journal lives at the session home; --no-persist disables it.
      journal: persistRequested ? { home: sessionHome } : null,
    });
    created.setMode(mode);
    return created;
  };

  try {
    session = await openSession(currentEntry);
  } catch (err) {
    print(`error: could not start session for ${currentEntry}: ${err instanceof Error ? err.message : String(err)}`);
    reader.close();
    return 1;
  }

  let verbose = false;
  let pendingEntry: string | null = null;

  print(`agentstore harness v1 — agent: ${currentEntry}`);
  print(`mode: ${mode} (CLI-side policy v1; /mode to change, /help for commands)`);

  // Boot persistence: resume the latest session for this project (or the
  // --resume target), else create a fresh one. Printed exactly once.
  if (!persistRequested) {
    print("Persistence off (--no-persist): this session will not be saved.");
  } else {
    try {
      if (deps.resume !== undefined && deps.resume !== "") {
        const resolved = await resolveSessionId(sessionHome, deps.resume);
        const loaded = resolved !== null ? await getPersistedSession(sessionHome, resolved) : null;
        if (loaded !== null) {
          persistedMeta = loaded.meta;
        } else {
          print(`error: session "${deps.resume}" not found — starting a new session (see /threads)`);
        }
      } else {
        persistedMeta = await resumeLatest(sessionHome, cwd);
      }
      if (persistedMeta === null) {
        persistedMeta = await createPersistedSession(sessionHome, {
          agentEntry: currentEntry,
          projectPath: cwd,
          mode,
        });
        print(`New session ${persistedMeta.id.slice(0, 8)} — type a task, /help for commands`);
      } else {
        if (persistedMeta.agentEntry !== currentEntry) {
          await persistMetaUpdate({ agentEntry: currentEntry });
        }
        print(
          `Session ${persistedMeta.id.slice(0, 8)} ${quotedTitle(persistedMeta)} — /threads to list, /new for a fresh session`,
        );
      }
    } catch (err) {
      persistEnabled = false;
      persistedMeta = null;
      print(
        `warning: session persistence unavailable (${err instanceof Error ? err.message : String(err)}); continuing without saving`,
      );
    }
  }

  // ADR-0020 boot notice (display only — enforcement lives in the
  // Local Core): best-effort policy probe after the session boot
  // line. Any failure is swallowed; the REPL boots exactly as before.
  try {
    const probePolicy =
      deps.localCorePolicyProbe ??
      (async (): Promise<LocalCoreStatus | null> => {
        const probe = await probeLocalCore(env);
        return probe.kind === "running" ? probe.status : null;
      });
    const coreStatus = await probePolicy();
    const policyState = coreStatus?.policy?.state;
    if (policyState === "kill_switch" || policyState === "expired") {
      print(
        "Notice: workspace kill switch is ON / device policy expired — Local Core will refuse pairing and agent lists until resolved.",
      );
    }
  } catch {
    // best-effort display only; never block or fail the REPL
  }

  const approvalHandler = async (approval: ApprovalRequestView): Promise<ApprovalOutcome | "denied"> => {
    reader.discardQueued();
    phase = "approval";
    // Provenance labelling (D-03): wire approval detail/risk is text the
    // agent process supplied — label it before showing it verbatim.
    // Host-recorded (taint-gate) fields are shown first, as recorded.
    if (approval.kind === "taint_gate") {
      print(`approval required: ${approval.summary}`);
      if (approval.toolId !== undefined || approval.argsSha256 !== undefined) {
        print(`Recorded: ${approval.toolId ?? "?"} args_sha256:${approval.argsSha256 ?? "(not recorded)"}`);
      }
      for (const line of approval.detail.split("\n")) print(line);
    } else {
      print("Requested by agent process:");
      print("[agent-supplied detail — verify before approving]");
      print(`approval required: ${approval.summary}`);
      for (const line of approval.detail.split("\n")) print(line);
      if (approval.toolId !== undefined || approval.argsSha256 !== undefined) {
        print(`Recorded: ${approval.toolId ?? "?"} args_sha256:${approval.argsSha256 ?? "(not recorded)"}`);
      }
    }
    if (approval.risk !== undefined) print(`risk: ${approval.risk}`);
    print("answer: y approve once, n deny, t approve + remember for this task, p approve + remember for this project (Enter = deny)");
    const answer = await reader.ask("approve? [y/n/t/p] ");
    phase = "run";
    if (answer === null) {
      print("approval denied (EOF/Ctrl-C — fail closed)");
      return "denied";
    }
    const choice = answer.trim().toLowerCase();
    if (choice === "y") {
      print("approved once");
      return { decision: "approved", scope: "once" };
    }
    if (choice === "t") {
      print(`approved for this task session (scope: ${approval.scopeKey})`);
      return { decision: "approved", scope: "task" };
    }
    if (choice === "p") {
      print(`project scope (exact): ${approval.scopeKey}`);
      const grantedAt = nowIso();
      if (!projectTrustApprovals.some((a) => a.scopeKey === approval.scopeKey)) {
        projectTrustApprovals = [
          ...projectTrustApprovals,
          { scopeKey: approval.scopeKey, scope: "project", grantedAt },
        ];
      }
      const next: TrustFile = {
        projectPath: canonicalProjectPath(cwd),
        trusted: true,
        approvals: projectTrustApprovals,
        updatedAt: grantedAt,
        ts: grantedAt,
      };
      if (!writeTrust(cwd, next, env, deps.homeDir)) {
        print("warning: could not persist the project approval; approving once only.");
        return { decision: "approved", scope: "once" };
      }
      projectApprovals = projectTrustApprovals.map((a) => a.scopeKey);
      print("approved for this project (saved in your home trust store)");
      return { decision: "approved", scope: "project" };
    }
    if (choice === "n") {
      print("denied");
      return "denied";
    }
    if (choice === "") {
      print("denied (empty answer — Enter never approves)");
      return "denied";
    }
    print(`unrecognised answer ${JSON.stringify(answer)} — denied (fail closed)`);
    return "denied";
  };

  const runTask = async (taskText: string, viaSteer: boolean): Promise<void> => {
    if (session === null) return;
    if (pendingEntry !== null) {
      const nextEntry = pendingEntry;
      pendingEntry = null;
      await session.close().catch(() => undefined);
      try {
        session = await openSession(nextEntry);
        currentEntry = nextEntry;
        print(`agent switched to ${nextEntry} (new session)`);
        // Same saved session continues; only its agent entry changes.
        await persistMetaUpdate({ agentEntry: nextEntry });
      } catch (err) {
        print(`error: could not start session for ${nextEntry}: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }
    appendHistoryBestEffort(homeDir, taskText);
    await persistAppend({ role: "user", body: taskText });
    phase = "run";
    const handlers: SendTaskHandlers = {
      onEvent: (event) => {
        if (verbose) {
          print(JSON.stringify(event.raw ?? event));
        } else if (event.title !== undefined) {
          print(event.title);
        }
      },
      onNotice: (text) => print(text),
      onApproval: approvalHandler,
    };
    try {
      const result = viaSteer
        ? await session.steer(taskText, handlers)
        : await session.sendTask(taskText, handlers);
      if (result.journal) {
        lastJournalRunId = result.journal.runId;
        lastJournalSession = session;
      }
      if (result.status === "completed") {
        await persistAppend({
          role: "assistant",
          body: sessionAssistantBody(result.output),
          runId: result.runId,
        });
      } else {
        await persistAppend({
          role: "system",
          body: sessionSystemBody(result.error, result.status),
          runId: result.runId,
        });
      }
      const deniedIds = result.approvals.filter((a) => a.decision === "denied").map((a) => a.approvalId);
      if (deniedIds.length > 0) {
        await persistAppend({
          role: "system",
          body: sessionDenialBody(deniedIds),
          runId: result.runId,
        });
      }
      if (result.status === "completed" && result.output !== undefined) {
        const text = typeof result.output === "string" ? result.output : JSON.stringify(result.output, null, 2);
        print(text);
      } else if (result.error !== undefined) {
        print(`run ${result.status}: ${result.error.message}`);
      } else {
        print(`run ${result.status}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await persistAppend({ role: "system", body: sessionSystemBody({ message }, "run failed") });
      print(`error: run failed to start/complete: ${message}`);
    } finally {
      phase = "idle";
    }
  };

  const readTaskLine = async (): Promise<string | null> => {
    let line = await reader.ask("> ");
    if (line === null) return null;
    while (line.endsWith("\\")) {
      const next = await reader.ask("... ");
      if (next === null) return null;
      line = `${line.slice(0, -1)}\n${next}`;
    }
    return line;
  };

  try {
    while (!exitRequested) {
      phase = "idle";
      const raw = await readTaskLine();
      if (raw === null) break; // EOF or Ctrl-C at the prompt
      const line = raw.trim();
      if (line === "") continue;
      if (!line.startsWith("/")) {
        await runTask(line, false);
        continue;
      }
      const spaceIdx = line.indexOf(" ");
      const cmd = (spaceIdx === -1 ? line.slice(1) : line.slice(1, spaceIdx)).toLowerCase();
      const rest = spaceIdx === -1 ? "" : line.slice(spaceIdx + 1).trim();
      if (cmd === "quit" || cmd === "exit") {
        print("bye");
        break;
      }
      if (cmd === "help") {
        print(REPL_HELP);
        continue;
      }
      if (cmd === "new") {
        if (session !== null) await session.close().catch(() => undefined);
        try {
          session = await openSession(currentEntry);
          print("new session (fresh run context; project approvals kept)");
          if (persistRequested) {
            try {
              persistedMeta = await createPersistedSession(sessionHome, {
                agentEntry: currentEntry,
                projectPath: cwd,
                mode,
              });
              persistEnabled = true;
              print(`New session ${persistedMeta.id.slice(0, 8)} — type a task, /help for commands`);
            } catch (err) {
              persistedMeta = null;
              print(
                `warning: could not create a saved session (${err instanceof Error ? err.message : String(err)}); continuing without saving`,
              );
            }
          }
        } catch (err) {
          print(`error: could not start a fresh session: ${err instanceof Error ? err.message : String(err)}`);
          session = null;
        }
        continue;
      }
      if (cmd === "clear") {
        if (deps.isTTY) reader.rawWrite(`${ESC_CHAR}[2J${ESC_CHAR}[H`);
        continue;
      }
      if (cmd === "agent") {
        if (rest === "") {
          print("agent candidates:");
          const all = new Set<string>(candidates);
          all.add(currentEntry);
          for (const c of [...all].sort()) {
            print(`  ${c === currentEntry ? "* " : "  "}${c}`);
          }
          print("switch with: /agent <entry>");
          continue;
        }
        const target = path.resolve(cwd, rest);
        if (!existsSync(target)) {
          print(`error: entry not found: ${rest}`);
          continue;
        }
        pendingEntry = target;
        print(`will use ${target} for the next task (session restarts then)`);
        continue;
      }
      if (cmd === "mode") {
        if (rest === "") {
          print(`mode: ${mode} (plan|ask|edit|auto|restricted; CLI policy v1)`);
          continue;
        }
        if (!isHarnessMode(rest)) {
          print(`error: unknown mode ${JSON.stringify(rest)} — use plan|ask|edit|auto|restricted`);
          continue;
        }
        mode = rest;
        session?.setMode(mode);
        await persistMetaUpdate({ mode });
        print(`mode: ${mode} (CLI-side policy v1, switchable)`);
        continue;
      }
      if (cmd === "cost") {
        const totals = session?.totals();
        if (totals === undefined || totals.costMinor === undefined) {
          print(`cost: not measured in v1 (runs: ${totals?.runs ?? 0}, events: ${totals?.steps ?? 0})`);
        } else {
          print(`cost: ${totals.costMinor} minor units over ${totals.runs} run(s), ${totals.steps} events (from run records)`);
        }
        continue;
      }
      if (cmd === "doctor") {
        const text = deps.doctorText !== undefined
          ? await deps.doctorText()
          : formatDoctorReport(await runDoctor({ env, cwd }));
        print(text);
        continue;
      }
      if (cmd === "verbose") {
        if (rest === "on") verbose = true;
        else if (rest === "off") verbose = false;
        else if (rest === "") verbose = !verbose;
        else {
          print(`error: /verbose takes on|off (got ${JSON.stringify(rest)})`);
          continue;
        }
        print(`verbose: ${verbose ? "on (full event JSON lines)" : "off"}`);
        continue;
      }
      if (cmd === "steer") {
        if (rest === "") {
          print("usage: /steer <task>  (stops the current run, then starts the new task — v1 has no in-place steering)");
          continue;
        }
        print("steer = stop current run + start new task (harness v1; no in-place steering)");
        await runTask(rest, true);
        continue;
      }
      if (cmd === "threads") {
        if (!persistRequested) {
          print("sessions: persistence off (--no-persist); no sessions are being saved");
          continue;
        }
        try {
          const metas = await listSessions(sessionHome, { limit: 50 });
          if (metas.length === 0) {
            print("sessions: (none)");
          } else {
            print("sessions (newest first; * current):");
            for (const m of metas) {
              const marker = persistedMeta !== null && m.id === persistedMeta.id ? " *" : "";
              const arch = m.status === "archived" ? " [archived]" : "";
              const title = m.title === "" ? "(untitled)" : m.title;
              print(`  ${m.id.slice(0, 8)}  ${title}  ${m.updatedAt}${arch}${marker}`);
            }
          }
        } catch (err) {
          print(`error: could not list sessions: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      if (cmd === "resume") {
        if (!persistRequested) {
          print("sessions: persistence off (--no-persist); /resume unavailable");
          continue;
        }
        if (rest === "") {
          print("usage: /resume <id-prefix>  (see /threads)");
          continue;
        }
        const resolved = await resolveSessionId(sessionHome, rest).catch(() => null);
        if (resolved === null) {
          const matches = await findSessionIdMatches(sessionHome, rest).catch(() => [] as string[]);
          if (matches.length > 1) {
            print(`error: session prefix "${rest}" is ambiguous (${matches.length} matches) — be more specific (see /threads)`);
          } else {
            print(`error: no session matches "${rest}" — see /threads`);
          }
          continue;
        }
        const loaded = await getPersistedSession(sessionHome, resolved).catch(() => null);
        if (loaded === null) {
          print(`error: session "${rest}" could not be loaded`);
          continue;
        }
        persistedMeta = loaded.meta;
        persistEnabled = true;
        if (persistedMeta.agentEntry !== currentEntry) {
          await persistMetaUpdate({ agentEntry: currentEntry });
        }
        print(`Session ${persistedMeta.id.slice(0, 8)} ${quotedTitle(persistedMeta)} — resumed`);
        continue;
      }
      if (cmd === "rename") {
        if (!persistRequested) {
          print("sessions: persistence off (--no-persist); nothing is being saved");
          continue;
        }
        if (rest === "") {
          print("usage: /rename <title>  (sets the current session's title)");
          continue;
        }
        if (persistedMeta === null) {
          print("error: no active saved session to rename");
          continue;
        }
        try {
          persistedMeta = await renameSession(sessionHome, persistedMeta.id, rest);
          print(`session ${persistedMeta.id.slice(0, 8)} renamed to "${rest}"`);
        } catch (err) {
          print(`error: could not rename session: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      if (cmd === "changes") {
        if (!persistRequested) {
          print("journal: --no-persist disables the file journal; no changes are captured");
          continue;
        }
        try {
          let run: JournalRun | null = null;
          if (lastJournalRunId !== null) {
            run = await readJournalRun(sessionHome, lastJournalRunId);
          }
          if (run === null) {
            const runs = await listJournalRuns(sessionHome);
            const first = runs[0];
            if (first !== undefined) run = await readJournalRun(sessionHome, first.runId);
          }
          if (run === null) {
            print("No journaled changes yet — journal captures run automatically when persistence is on.");
          } else {
            const protectedNote = run.protectedTouched === 0
              ? "protected files untouched: 0"
              : `protected files touched: ${run.protectedTouched} (content never copied)`;
            print(`Journal ${run.runId.slice(0, 8)} — ${run.changes.length} changes (${protectedNote})`);
            for (const change of run.changes) {
              if (change.kind === "added") {
                print(`added ${change.path}`);
              } else if (change.kind === "deleted") {
                print(`deleted ${change.path}`);
              } else if (change.beforeSize !== undefined && change.afterSize !== undefined) {
                print(`modified ${change.path} (${change.beforeSize} -> ${change.afterSize} bytes)`);
              } else {
                print(`modified ${change.path}`);
              }
            }
          }
        } catch (err) {
          print(`error: could not read the journal: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      if (cmd === "undo") {
        if (!persistRequested) {
          print("journal: --no-persist disables the file journal; nothing to undo");
          continue;
        }
        let targetRunId: string | null = lastJournalRunId;
        try {
          if (targetRunId === null) {
            const runs = await listJournalRuns(sessionHome);
            targetRunId = runs[0]?.runId ?? null;
          }
          if (targetRunId === null) {
            print("No journaled changes to undo yet — journal captures each run automatically when persistence is on.");
            continue;
          }
          const journalSession = getLastJournalSession();
          const result = session !== null && session === journalSession && session.undoLastJournal !== undefined
            ? await session.undoLastJournal()
            : await undoJournalRun(sessionHome, targetRunId, cwd);
          if (result.alreadyUndone === true) {
            print(`undo: journal run ${result.runId.slice(0, 8)} already undone — nothing changed`);
            continue;
          }
          print(
            `undo ${result.runId.slice(0, 8)}: restored ${result.restored.length}, deleted ${result.deleted.length}, ` +
              `conflicts ${result.conflicts.length}, unrestorable ${result.unrestorable.length}`,
          );
          for (const conflict of result.conflicts) {
            print(`conflict ${conflict.path}: ${conflict.reason}`);
          }
          for (const pathKey of result.unrestorable) {
            print(`unrestorable ${pathKey}: before content was not copied (too large or missing blob)`);
          }
        } catch (err) {
          print(`error: undo unavailable: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      if (NOT_IN_V1.has(cmd)) {
        print(`/${cmd} is not in harness v1 — see docs/clients/FEATURE-MATRIX.md`);
        continue;
      }
      print(`unknown command /${cmd} — type /help`);
    }
  } finally {
    if (session !== null) await session.close().catch(() => undefined);
    reader.close();
  }
  return 0;
}

export { REPL_HELP };
export { HARNESS_MODES };
