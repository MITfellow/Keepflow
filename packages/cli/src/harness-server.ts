/**
 * Harness server protocol (Desktop chat): newline-delimited JSON RPC over
 * stdin/stdout. Stdout carries PROTOCOL events only; all diagnostics go to
 * stderr (the injected `stderr` sink, defaulting to process.stderr).
 *
 * Frozen wire protocol (siblings implement against exactly this):
 *   IN  {"cmd":"start","entry":"...","cwd":"...","mode":"ask","home":"..."}
 *       (home optional; null/absent = no persist, no journal)
 *   IN  {"cmd":"mode","mode":"plan|ask|edit|auto|restricted"}
 *   IN  {"cmd":"agent","entry":"..."}
 *   IN  {"cmd":"task","text":"..."}
 *   IN  {"cmd":"approve","approvalId":"<as emitted>","decision":"once|deny|task|project"}
 *   IN  {"cmd":"stop"} · {"cmd":"undo"} · {"cmd":"shutdown"}
 *       (the discriminator is "cmd"; "type" is accepted as an alias for
 *        interop — see the coordinator note in the delivery report)
 *   OUT {"type":"started","sessionId":<uuid|null>,"entry":"...","mode":"...","cwd":"..."}
 *   OUT {"type":"line","text":"..."}                       (sanitized)
 *   OUT {"type":"approval","approvalId":"...","title":"...","detail":"...",
 *        "risk":<string|null>,"scopes":[...supported decisions...],
 *        "provenance":"agent-supplied"|"host-recorded",
 *        "toolId":"..."?,"argsSha256":"..."?}
 *        (provenance/tool fields added for D-03 labelling; unknown
 *         fields are safe to ignore for older clients)
 *   OUT {"type":"result","status":"...","sessionId":...,"runId":"...",
 *        "steps":n,"journal":{...}|null,"output":...}
 *        (plus "error"/"approvalBlocked"/"stepsExceeded" when present,
 *         mirroring headless JSON; unknown fields are safe to ignore)
 *   OUT {"type":"mode","mode":"..."}   (documented addition; forward-compatible
 *        for clients that treat unknown event types generically)
 *   OUT {"type":"undo","result":{restored,deleted,conflicts,unrestorable,alreadyUndone?}}
 *   OUT {"type":"stopped"}
 *   OUT {"type":"error","code":"...","message":"..."}
 *
 * Error codes: unknown_cmd, busy, not_started, no_journal, no_persist,
 * bad_json, bad_request, unknown_approval, unknown_scope, internal, plus
 * a journal CliError code passed through unchanged on undo failures.
 *
 * Order guarantees: commands are processed in arrival order (a chain), but
 * a task runs in the background, so `approve`, `stop`, `mode` and
 * `shutdown` are still read while a task is busy. On `stop` the server
 * emits {"type":"stopped"} immediately on acceptance (pending approvals
 * are denied fail-closed so the harness can settle); the task's `result`
 * follows when the harness settles. Persistence mirrors the REPL exactly:
 * user message before the run; assistant (completed) or system (failed)
 * after, plus a system denial note when approvals were denied — bodies via
 * the session*Body helpers in harness.ts, runId recorded.
 *
 * Approval mapping mirrors repl.ts y/n/t/p exactly (see handleApprove):
 * once→approved/once, deny→"denied", task→approved/task (remembered in the
 * harness session), project→approved/project persisted in the HOME trust
 * store via repl.writeTrust (downgraded to once, matching the REPL, when
 * the trust file cannot be written). Trust is never read from the project
 * tree (D-04): start loads remembered scopes only from the home record
 * for the project cwd. The server does NOT do the REPL boot trust prompt
 * or restricted-mode forcing: mode is owned by the client start/mode
 * commands (plan/restricted still deny remembered scopes — D-07).
 */
import path from "node:path";
import { createInterface } from "node:readline";

import { CliError } from "./errors.js";
import {
  createHarnessSession,
  isHarnessMode,
  sanitizeTerminal,
  sessionAssistantBody,
  sessionDenialBody,
  sessionSystemBody,
  type ApprovalOutcome,
  type ApprovalRequestView,
  type HarnessMode,
  type HarnessRunResult,
  type HarnessSession,
  type SendTaskHandlers,
  type SessionFactory,
} from "./harness.js";
import { undo as undoJournalRun } from "./journal.js";
import {
  canonicalProjectPath,
  readTrust,
  writeTrust,
  type TrustApproval,
} from "./repl.js";
import {
  appendMessage as appendSessionMessage,
  createSession as createPersistedSession,
  resumeLatest,
  updateSessionMeta,
  type SessionMeta,
} from "./session-store.js";

/** Decisions this server actually supports, in protocol order. */
export const HARNESS_SERVER_APPROVAL_SCOPES = ["once", "deny", "task", "project"] as const;
export type HarnessServerApprovalDecision =
  (typeof HARNESS_SERVER_APPROVAL_SCOPES)[number];

export interface HarnessServerDeps {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  /** Session factory injection (tests); defaults to createHarnessSession. */
  createSessionFn?: SessionFactory;
  /** Alias for createSessionFn (cli deps style); createSessionFn wins. */
  sessionFactory?: SessionFactory;
  /** Log sink (one call per line, no trailing newline required). */
  stderr?: (text: string) => void;
  env?: Record<string, string | undefined>;
  /** Default cwd when a start command omits it. */
  cwd?: string;
}

type AnyRecord = Record<string, unknown>;

function asRecord(value: unknown): AnyRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as AnyRecord)
    : null;
}

function cleanText(value: string): string {
  return sanitizeTerminal(value);
}

function errMessage(err: unknown): string {
  return cleanText(err instanceof Error ? err.message : String(err));
}

/** JSON-safe passthrough for result.output (strings sanitized at top level). */
function safeOutputValue(output: unknown): unknown {
  if (output === undefined) return null;
  if (typeof output === "string") return cleanText(output);
  try {
    JSON.stringify(output);
    return output;
  } catch {
    return cleanText(String(output));
  }
}

interface PendingApproval {
  approval: ApprovalRequestView;
  resolve: (outcome: ApprovalOutcome | "denied") => void;
}

export async function runHarnessServer(deps: HarnessServerDeps): Promise<number> {
  const factory: SessionFactory =
    deps.createSessionFn ?? deps.sessionFactory ?? createHarnessSession;
  const defaultCwd = path.resolve(deps.cwd ?? process.cwd());
  const log = (text: string): void => {
    try {
      if (deps.stderr !== undefined) {
        deps.stderr(text.endsWith("\n") ? text.slice(0, -1) : text);
      } else {
        process.stderr.write(text.endsWith("\n") ? text : `${text}\n`);
      }
    } catch {
      // logging must never crash the protocol loop
    }
  };

  const writeEvent = (event: unknown): void => {
    let line: string;
    try {
      line = JSON.stringify(event);
    } catch {
      line = JSON.stringify({
        type: "error",
        code: "internal",
        message: "could not serialize event",
      });
    }
    try {
      deps.output.write(`${line}\n`);
    } catch {
      // broken pipe etc.: the close/EOF path owns shutdown
    }
  };
  const emitError = (code: string, message: string): void => {
    writeEvent({ type: "error", code, message: cleanText(message) });
  };
  const emitLine = (text: string): void => {
    writeEvent({ type: "line", text: cleanText(text) });
  };

  // --- server state -------------------------------------------------------
  let session: HarnessSession | null = null;
  let currentEntry = "";
  let currentCwd = defaultCwd;
  let currentMode: HarnessMode = "ask";
  let home: string | null = null;
  let persistedMeta: SessionMeta | null = null;
  let projectApprovals: string[] = [];
  let projectTrustApprovals: TrustApproval[] = [];
  let busy = false;
  let taskPromise: Promise<void> | null = null;
  let lastJournalRunId: string | null = null;
  const pendingApprovals = new Map<string, PendingApproval>();

  const sessionIdNow = (): string | null => persistedMeta?.id ?? null;

  const emitStarted = (): void => {
    writeEvent({
      type: "started",
      sessionId: sessionIdNow(),
      entry: currentEntry,
      mode: currentMode,
      cwd: currentCwd,
    });
  };

  const persistAppendTo = async (
    meta: SessionMeta | null,
    appendHome: string | null,
    msg: { role: "user" | "assistant" | "system"; body: string; runId?: string },
  ): Promise<void> => {
    if (meta === null || appendHome === null) return;
    try {
      await appendSessionMessage(appendHome, meta.id, msg);
    } catch (err) {
      log(`warning: could not save session message: ${errMessage(err)}`);
    }
  };

  /** Fail-closed: deny every approval the client has not answered. */
  const denyAllPending = (): void => {
    if (pendingApprovals.size === 0) return;
    const pending = [...pendingApprovals.values()];
    pendingApprovals.clear();
    for (const entry of pending) entry.resolve("denied");
  };

  let shutdownStarted = false;
  let shutdownPromise: Promise<void> | null = null;
  let resolveDone: (code: number) => void = () => undefined;
  const donePromise = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });

  const performShutdown = async (): Promise<void> => {
    denyAllPending();
    const sess = session;
    if (sess !== null) {
      await sess.stop().catch((err: unknown) => log(`warning: session stop failed: ${errMessage(err)}`));
      await sess.close().catch((err: unknown) => log(`warning: session close failed: ${errMessage(err)}`));
      if (session === sess) session = null;
    }
    if (taskPromise !== null) {
      await taskPromise.catch(() => undefined);
    }
  };

  const initiateShutdown = (): Promise<void> => {
    if (shutdownPromise === null) {
      shutdownStarted = true;
      shutdownPromise = performShutdown().then(
        () => resolveDone(0),
        () => resolveDone(0),
      );
    }
    return shutdownPromise;
  };

  // --- task execution (background; result persisted before it is emitted) -
  const runTask = async (
    sess: HarnessSession,
    text: string,
    metaAtStart: SessionMeta | null,
    homeAtStart: string | null,
  ): Promise<void> => {
    const emitResult = (partial: {
      status: string;
      runId: string | null;
      steps: number;
      journal: HarnessRunResult["journal"] | undefined;
      output: unknown;
      error?: { code?: string; message: string };
      approvalBlocked?: boolean;
      stepsExceeded?: boolean;
    }): void => {
      const event: AnyRecord = {
        type: "result",
        status: partial.status,
        sessionId: metaAtStart?.id ?? sessionIdNow(),
        runId: partial.runId,
        steps: partial.steps,
        journal: partial.journal ?? null,
        output: safeOutputValue(partial.output),
      };
      if (partial.error !== undefined) {
        event["error"] = {
          ...(partial.error.code !== undefined ? { code: partial.error.code } : {}),
          message: cleanText(partial.error.message),
        };
      }
      if (partial.approvalBlocked === true) event["approvalBlocked"] = true;
      if (partial.stepsExceeded === true) event["stepsExceeded"] = true;
      writeEvent(event);
    };

    try {
      await persistAppendTo(metaAtStart, homeAtStart, { role: "user", body: text });
      if (shutdownStarted) {
        // EOF/shutdown raced the persist above: do not start a run on a
        // session that performShutdown is already closing.
        emitResult({
          status: "cancelled",
          runId: null,
          steps: 0,
          journal: null,
          output: null,
          error: { message: "server shut down before the task started" },
        });
        return;
      }
      const handlers: SendTaskHandlers = {
        onEvent: (event) => {
          if (event.title !== undefined) emitLine(event.title);
        },
        onNotice: (notice) => emitLine(notice),
        onApproval: (approval: ApprovalRequestView) => {
          // Fail closed if the server is already shutting down.
          if (shutdownStarted) return Promise.resolve("denied" as const);
          const approvalId = String(approval.approvalId);
          const title =
            approval.summary !== ""
              ? approval.summary
              : (approval.detail.split("\n")[0] ?? "approval required");
          // Provenance labelling (D-03): wire detail/risk is agent text;
          // host-recorded taint-gate fields ride along when present so
          // clients can show recorded tool/hash first, agent text second.
          writeEvent({
            type: "approval",
            approvalId,
            title: cleanText(title),
            detail: cleanText(approval.detail),
            risk: approval.risk ?? null,
            scopes: [...HARNESS_SERVER_APPROVAL_SCOPES],
            provenance:
              approval.provenance ?? (approval.kind === "taint_gate" ? "host-recorded" : "agent-supplied"),
            ...(approval.toolId !== undefined ? { toolId: cleanText(approval.toolId) } : {}),
            ...(approval.argsSha256 !== undefined ? { argsSha256: cleanText(approval.argsSha256) } : {}),
          });
          return new Promise<ApprovalOutcome | "denied">((resolve) => {
            // A duplicate id (should not happen from the harness) denies
            // the earlier waiter rather than stranding it.
            const prior = pendingApprovals.get(approvalId);
            if (prior !== undefined) prior.resolve("denied");
            pendingApprovals.set(approvalId, { approval, resolve });
          });
        },
      };
      let result: HarnessRunResult;
      try {
        result = await sess.sendTask(text, handlers);
      } catch (err) {
        const message = errMessage(err);
        await persistAppendTo(metaAtStart, homeAtStart, {
          role: "system",
          body: sessionSystemBody({ message }, "run failed"),
        });
        emitResult({
          status: "failed",
          runId: null,
          steps: 0,
          journal: null,
          output: null,
          error: { message },
        });
        return;
      }
      if (result.journal) {
        lastJournalRunId = result.journal.runId;
      }
      if (result.status === "completed") {
        await persistAppendTo(metaAtStart, homeAtStart, {
          role: "assistant",
          body: sessionAssistantBody(result.output),
          runId: result.runId,
        });
      } else {
        await persistAppendTo(metaAtStart, homeAtStart, {
          role: "system",
          body: sessionSystemBody(result.error, result.status),
          runId: result.runId,
        });
      }
      const deniedIds = result.approvals
        .filter((a) => a.decision === "denied")
        .map((a) => a.approvalId);
      if (deniedIds.length > 0) {
        await persistAppendTo(metaAtStart, homeAtStart, {
          role: "system",
          body: sessionDenialBody(deniedIds),
          runId: result.runId,
        });
      }
      emitResult({
        status: result.status,
        runId: result.runId,
        steps: result.steps,
        journal: result.journal ?? null,
        output: result.output === undefined ? null : result.output,
        ...(result.error !== undefined ? { error: result.error } : {}),
        approvalBlocked: result.approvalBlocked,
        stepsExceeded: result.stepsExceeded,
      });
    } catch (err) {
      // Persistence/emit failures must not strand the client without a result.
      log(`error: task failed unexpectedly: ${errMessage(err)}`);
      emitResult({
        status: "failed",
        runId: null,
        steps: 0,
        journal: null,
        output: null,
        error: { message: errMessage(err) },
      });
    } finally {
      busy = false;
    }
  };

  const openSession = async (
    entryAbs: string,
    cwdAbs: string,
    mode: HarnessMode,
    journalHome: string | null,
  ): Promise<HarnessSession> => {
    const created = await factory({
      entry: entryAbs,
      cwd: cwdAbs,
      ...(deps.env !== undefined ? { env: deps.env } : {}),
      mode,
      rememberedScopes: [...projectApprovals],
      journal: journalHome !== null ? { home: journalHome } : null,
    });
    try {
      created.setMode(mode);
    } catch {
      // factory already received the mode; a throwing setter is ignored
    }
    return created;
  };

  // --- command handlers ---------------------------------------------------
  const handleStart = async (msg: AnyRecord): Promise<void> => {
    if (busy) {
      emitError("busy", "a task is running; stop it before starting a new session");
      return;
    }
    const entryRaw = msg["entry"];
    if (typeof entryRaw !== "string" || entryRaw === "") {
      emitError("bad_request", "start requires a non-empty string \"entry\"");
      return;
    }
    const cwdRaw = msg["cwd"];
    const cwdAbs = path.resolve(
      defaultCwd,
      typeof cwdRaw === "string" && cwdRaw !== "" ? cwdRaw : defaultCwd,
    );
    const modeRaw = msg["mode"];
    const modeStr = typeof modeRaw === "string" ? modeRaw : "ask";
    if (!isHarnessMode(modeStr)) {
      emitError(
        "bad_request",
        `start mode must be one of plan|ask|edit|auto|restricted, got ${JSON.stringify(modeRaw)}`,
      );
      return;
    }
    const entryAbs = path.resolve(cwdAbs, entryRaw);
    const homeRaw = msg["home"];
    const homeAbs =
      typeof homeRaw === "string" && homeRaw.trim() !== ""
        ? path.resolve(cwdAbs, homeRaw)
        : null;

    // Home trust store only (D-04): an in-repo .agentstore/trust.json
    // planted in cwdAbs is never read here.
    projectTrustApprovals = readTrust(cwdAbs, deps.env)?.approvals ?? [];
    projectApprovals = projectTrustApprovals.map((a) => a.scopeKey);
    let created: HarnessSession;
    try {
      created = await openSession(entryAbs, cwdAbs, modeStr, homeAbs);
    } catch (err) {
      log(`error: could not start session for ${entryAbs}: ${errMessage(err)}`);
      emitError("internal", `could not start session: ${errMessage(err)}`);
      return;
    }
    // Swap first, then close the replaced session (failure keeps the old one).
    const previous = session;
    session = created;
    currentEntry = entryAbs;
    currentCwd = cwdAbs;
    currentMode = modeStr;
    home = homeAbs;
    persistedMeta = null;
    lastJournalRunId = null;
    denyAllPending();
    if (previous !== null) {
      await previous.close().catch((err: unknown) =>
        log(`warning: closing replaced session failed: ${errMessage(err)}`),
      );
    }

    if (homeAbs !== null) {
      try {
        let meta = await resumeLatest(homeAbs, cwdAbs);
        if (meta === null) {
          meta = await createPersistedSession(homeAbs, {
            agentEntry: entryAbs,
            projectPath: cwdAbs,
            mode: modeStr,
          });
        } else {
          const patch: { agentEntry?: string; mode?: string } = {};
          if (meta.agentEntry !== entryAbs) patch.agentEntry = entryAbs;
          if (meta.mode !== modeStr) patch.mode = modeStr;
          if (patch.agentEntry !== undefined || patch.mode !== undefined) {
            try {
              meta = await updateSessionMeta(homeAbs, meta.id, patch);
            } catch (err) {
              log(`warning: could not update session meta: ${errMessage(err)}`);
            }
          }
        }
        persistedMeta = meta;
      } catch (err) {
        persistedMeta = null;
        log(`warning: session persistence unavailable: ${errMessage(err)}`);
      }
    }
    emitStarted();
  };

  const handleMode = async (msg: AnyRecord): Promise<void> => {
    if (session === null) {
      emitError("not_started", "no session started; send start first");
      return;
    }
    const modeRaw = msg["mode"];
    if (typeof modeRaw !== "string" || !isHarnessMode(modeRaw)) {
      emitError(
        "bad_request",
        `mode must be one of plan|ask|edit|auto|restricted, got ${JSON.stringify(modeRaw)}`,
      );
      return;
    }
    // Existing HarnessSession setter (repl.ts /mode uses the same one).
    session.setMode(modeRaw);
    currentMode = modeRaw;
    if (home !== null && persistedMeta !== null) {
      try {
        persistedMeta = await updateSessionMeta(home, persistedMeta.id, { mode: modeRaw });
      } catch (err) {
        log(`warning: could not update session mode: ${errMessage(err)}`);
      }
    }
    writeEvent({ type: "mode", mode: modeRaw });
  };

  const handleAgent = async (msg: AnyRecord): Promise<void> => {
    if (session === null) {
      emitError("not_started", "no session started; send start first");
      return;
    }
    if (busy) {
      emitError("busy", "a task is running; stop it before switching agent");
      return;
    }
    const entryRaw = msg["entry"];
    if (typeof entryRaw !== "string" || entryRaw === "") {
      emitError("bad_request", "agent requires a non-empty string \"entry\"");
      return;
    }
    const entryAbs = path.resolve(currentCwd, entryRaw);
    let created: HarnessSession;
    try {
      created = await openSession(entryAbs, currentCwd, currentMode, home);
    } catch (err) {
      log(`error: could not start session for ${entryAbs}: ${errMessage(err)}`);
      emitError("internal", `could not start session: ${errMessage(err)}`);
      return;
    }
    const previous = session;
    session = created;
    currentEntry = entryAbs;
    // lastJournalRunId intentionally retained (repl /agent parity): undo
    // still targets the last journaled run of this server session, via the
    // direct journal.undo call below (not the new session object).
    await previous.close().catch((err: unknown) =>
      log(`warning: closing previous session failed: ${errMessage(err)}`),
    );
    if (home !== null && persistedMeta !== null) {
      try {
        persistedMeta = await updateSessionMeta(home, persistedMeta.id, {
          agentEntry: entryAbs,
        });
      } catch (err) {
        log(`warning: could not update session agent entry: ${errMessage(err)}`);
      }
    }
    emitStarted();
  };

  const handleTask = (msg: AnyRecord): void => {
    if (session === null) {
      emitError("not_started", "no session started; send start first");
      return;
    }
    if (busy) {
      emitError("busy", "a task is already running; send stop before steering to a new task");
      return;
    }
    const text = msg["text"];
    if (typeof text !== "string" || text === "") {
      emitError("bad_request", "task requires a non-empty string \"text\"");
      return;
    }
    busy = true;
    const sess = session;
    taskPromise = runTask(sess, text, persistedMeta, home);
  };

  const handleApprove = (msg: AnyRecord): void => {
    const approvalIdRaw = msg["approvalId"];
    const decisionRaw = msg["decision"];
    if (typeof approvalIdRaw !== "string" || approvalIdRaw === "") {
      emitError("bad_request", "approve requires a non-empty string \"approvalId\"");
      return;
    }
    if (
      typeof decisionRaw !== "string" ||
      !(HARNESS_SERVER_APPROVAL_SCOPES as readonly string[]).includes(decisionRaw)
    ) {
      emitError(
        "unknown_scope",
        `unknown approval decision ${JSON.stringify(decisionRaw)}; supported: ${HARNESS_SERVER_APPROVAL_SCOPES.join(", ")}`,
      );
      return;
    }
    const pending = pendingApprovals.get(approvalIdRaw);
    if (pending === undefined) {
      emitError("unknown_approval", `no pending approval "${approvalIdRaw}"`);
      return;
    }
    pendingApprovals.delete(approvalIdRaw);
    // Exact repl.ts y/n/t/p mapping (approvalHandler):
    //   y → {approved, once} · n → "denied" · t → {approved, task}
    //   p → {approved, project} persisted via trust file, else once.
    const decision = decisionRaw as HarnessServerApprovalDecision;
    if (decision === "deny") {
      pending.resolve("denied");
      return;
    }
    if (decision === "once") {
      pending.resolve({ decision: "approved", scope: "once" });
      return;
    }
    if (decision === "task") {
      pending.resolve({ decision: "approved", scope: "task" });
      return;
    }
    // project (persisted to the home trust store — D-04)
    const scopeKey = pending.approval.scopeKey;
    const grantedAt = new Date().toISOString();
    const nextTrustApprovals = projectTrustApprovals.some((a) => a.scopeKey === scopeKey)
      ? projectTrustApprovals
      : [...projectTrustApprovals, { scopeKey, scope: "project", grantedAt }];
    const persisted = writeTrust(
      currentCwd,
      {
        projectPath: canonicalProjectPath(currentCwd),
        trusted: true,
        updatedAt: grantedAt,
        ts: grantedAt,
        approvals: nextTrustApprovals,
      },
      deps.env,
    );
    if (!persisted) {
      log("warning: could not persist the project approval; approving once only.");
      pending.resolve({ decision: "approved", scope: "once" });
      return;
    }
    projectTrustApprovals = nextTrustApprovals;
    projectApprovals = nextTrustApprovals.map((a) => a.scopeKey);
    pending.resolve({ decision: "approved", scope: "project" });
  };

  const handleStop = async (): Promise<void> => {
    if (session === null) {
      emitError("not_started", "no session started; send start first");
      return;
    }
    // Deny pending approvals fail-closed so a harness parked in onApproval
    // can settle, emit stopped on acceptance, then stop the session. The
    // task's own result follows when the harness settles.
    denyAllPending();
    writeEvent({ type: "stopped" });
    const sess = session;
    await sess.stop().catch((err: unknown) =>
      log(`warning: session stop failed: ${errMessage(err)}`),
    );
  };

  const handleUndo = async (): Promise<void> => {
    if (session === null) {
      emitError("not_started", "no session started; send start first");
      return;
    }
    if (busy) {
      emitError("busy", "a task is running; cannot undo until it settles");
      return;
    }
    if (home === null) {
      emitError("no_persist", "undo requires persistence (start with a home); no journal is kept without one");
      return;
    }
    if (lastJournalRunId === null) {
      emitError("no_journal", "no journaled run in this server session yet");
      return;
    }
    try {
      const result = await undoJournalRun(home, lastJournalRunId, currentCwd);
      writeEvent({
        type: "undo",
        result: {
          restored: result.restored,
          deleted: result.deleted,
          conflicts: result.conflicts,
          unrestorable: result.unrestorable,
          ...(result.alreadyUndone !== undefined ? { alreadyUndone: result.alreadyUndone } : {}),
        },
      });
    } catch (err) {
      const code = err instanceof CliError ? err.code : "internal";
      emitError(code, errMessage(err));
    }
  };

  const dispatch = async (msg: AnyRecord): Promise<void> => {
    // Frozen discriminator is "cmd"; "type" is accepted as an alias.
    const cmd = typeof msg["cmd"] === "string" ? msg["cmd"] : msg["type"];
    switch (cmd) {
      case "start":
        await handleStart(msg);
        return;
      case "mode":
        await handleMode(msg);
        return;
      case "agent":
        await handleAgent(msg);
        return;
      case "task":
        handleTask(msg);
        return;
      case "approve":
        handleApprove(msg);
        return;
      case "stop":
        await handleStop();
        return;
      case "undo":
        await handleUndo();
        return;
      case "shutdown":
        await initiateShutdown();
        return;
      default:
        emitError("unknown_cmd", `unknown cmd ${JSON.stringify(cmd)}`);
    }
  };

  // --- input loop: serialized dispatch chain, tasks run in background -----
  const rl = createInterface({ input: deps.input, terminal: false });
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (work: () => Promise<void>): void => {
    chain = chain
      .then(work)
      .catch((err: unknown) => {
        log(`error: internal: ${errMessage(err)}`);
        if (!shutdownStarted) emitError("internal", errMessage(err));
      });
  };

  rl.on("line", (line: string) => {
    if (line.trim() === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      emitError("bad_json", "malformed JSON line");
      return;
    }
    const msg = asRecord(parsed);
    if (msg === null) {
      emitError("unknown_cmd", "command must be a JSON object with a \"cmd\" field");
      return;
    }
    enqueue(() => dispatch(msg));
  });

  rl.on("close", () => {
    enqueue(async () => {
      await initiateShutdown();
    });
  });

  const code = await donePromise;
  try {
    rl.close();
  } catch {
    // already closed
  }
  return code;
}
