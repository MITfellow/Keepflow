/**
 * Harness v1 session engine: an in-process interactive session over the
 * existing local Emulator (packages/cli/src/emulator.ts).
 *
 * This module is deliberately shaped as a narrow session interface
 * (`HarnessSession`): start a session for an entry, send tasks, stream
 * compact events, surface approvals, stop/steer, report totals. A future
 * host daemon split (hostd) reuses this exact interface over a socket;
 * nothing here depends on TTY rendering, so the split stays mechanical.
 *
 * Approval mechanism (the same one the Dev Console uses, see
 * src/console/app.js `pendingApprovals` + POST /api/runs/:id/approve):
 * history events mark approvals pending (`approval.request.completed`,
 * plus host taint-gate `taint_gate.completed` with
 * decision=approval_requested) and `Emulator.approve(runId, approvalId,
 * decision)` (emulator.ts) resolves them. The harness polls
 * `Emulator.getEvents`/`getWire` in-process (the console polls the HTTP
 * equivalents) — no Emulator changes were needed: approval delivery was
 * already exposed, only detection had to be replicated. Exact action
 * text for agent approvals comes from the captured wire params
 * (prompt/title/preview/risk/affected_resources/scopes); history itself
 * stores only the approval_id, so wire order is matched to history
 * order. For taint-gate approvals the recorded fields (tool, risk,
 * labels, args hash) are shown exactly; the coordinator does not record
 * raw tool args in history, and that limit is stated in the detail.
 *
 * Security review D-03 hardening: wire views are labelled
 * provenance="agent-supplied" (their risk/prompt/scopes are agent text
 * and are never trusted for auto-approval); taint-gate views are
 * "host-recorded". FIFO wire matching now binds by approval_id when
 * the wire params carry one, and a provable mismatch (wire approval_id
 * or tool hint != the history record) denies fail-closed instead of
 * prompting on a decoy preview. Residual: when wire params carry no
 * approval_id/tool hint (the current SDK default), matching is still
 * order-based — binding then depends on wire/history order integrity.
 *
 * Modes are CLI-side policy v1 (labelled as such in every notice):
 * plan|ask|edit|auto|restricted. They affect only this harness's
 * approval prompts; the coordinator/kernel policy is unchanged.
 * All agent/tool-derived text is passed through sanitizeTerminal()
 * before it can be printed.
 */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";

import { Emulator, type RunHandle, type RunResult } from "./emulator.js";
import {
  JournalError,
  captureBefore as captureJournalBefore,
  diffAfter as diffJournalAfter,
  finalize as finalizeJournalRun,
  undo as undoJournalRun,
  type JournalBefore,
  type JournalUndoResult,
} from "./journal.js";
import { CliError } from "./errors.js";
import type { StoredHistoryEvent } from "./host-types.js";
import {
  appendMessage as appendSessionMessage,
  createSession as createPersistedSession,
  getSession as getPersistedSession,
  resolveSessionHome,
  resolveSessionId,
  type SessionMeta,
} from "./session-store.js";

export type HarnessMode = "plan" | "ask" | "edit" | "auto" | "restricted";

export const HARNESS_MODES: readonly HarnessMode[] = [
  "plan", "ask", "edit", "auto", "restricted",
];

export function isHarnessMode(value: string): value is HarnessMode {
  return (HARNESS_MODES as readonly string[]).includes(value);
}

/**
 * Strip terminal escape/control injection from agent/tool-derived text:
 * CSI, OSC (incl. OSC 52), DCS/PM/APC/SOS string sequences, other ESC
 * sequences, C0 controls except \n and \t, DEL and C1 controls, and
 * Unicode bidi controls. Printable text is otherwise untouched.
 */
const ESC = "\u001B";
const ANSI_RE = new RegExp(
  ESC +
    "(?:\\[[0-?]*[ -/]*[@-~]" +
    "|\\][^\u0007\u001B]*(?:\u0007|\u001B\\\\)?" +
    "|[PX^_][^\u001B]*(?:\u001B\\\\)?" +
    "|[@-Z\\\\-_]|[ -/]*[@-~])",
  "g",
);
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
export function sanitizeTerminal(text: string): string {
  return text.replace(ANSI_RE, "").replace(CONTROL_RE, "");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * Persisted assistant body (ADR-0019 decision 5): sanitized run output,
 * stringified when not already text, capped at 4000 chars with a
 * truncation note. The full run record stays in the engine history.
 */
export function sessionAssistantBody(output: unknown): string {
  let text: string;
  if (typeof output === "string") {
    text = output;
  } else if (output === undefined) {
    text = "";
  } else {
    try {
      text = JSON.stringify(output) ?? "";
    } catch {
      text = String(output);
    }
  }
  const clean = sanitizeTerminal(text);
  return clean.length > 4000 ? `${clean.slice(0, 4000)}…[truncated]` : clean;
}

function capSystemBody(clean: string): string {
  return clean.length > 500 ? `${clean.slice(0, 499)}…` : clean;
}

/** Persisted system body for a failed run: sanitized code/message, capped 500. */
export function sessionSystemBody(
  error: { code?: string; message: string } | undefined,
  fallback: string,
): string {
  const raw =
    error !== undefined
      ? `${error.code !== undefined && error.code !== "" ? `${error.code}: ` : ""}${error.message}`
      : fallback;
  return capSystemBody(sanitizeTerminal(raw));
}

/** Persisted system body recording approval denials for a run. */
export function sessionDenialBody(deniedApprovalIds: readonly string[]): string {
  return capSystemBody(sanitizeTerminal(`approval denied: ${deniedApprovalIds.join(", ")}`));
}

export interface ApprovalRequestView {
  approvalId: string;
  kind: "approval.request" | "taint_gate";
  /** One-line summary (truncated); `detail` always carries the full text. */
  summary: string;
  /** Exact recorded action text (printable text unsummarised). */
  detail: string;
  /** Engine risk label when the record carries one; otherwise undefined. */
  risk?: string;
  toolId?: string;
  stepPath?: string;
  scopes?: string[];
  /** Stable key used for task/project-scope remembering. */
  scopeKey: string;
  /**
   * Provenance of summary/detail/risk (security review D-03): wire
   * `approval.request` params are agent-authored text, so they are
   * labelled "agent-supplied" and must never be treated as host facts.
   * Taint-gate views are built from the coordinator's history record
   * (tool/risk/labels/args hash) and are "host-recorded".
   */
  provenance?: "agent-supplied" | "host-recorded";
  /** Host-recorded tool-args hash (taint-gate views only, when recorded). */
  argsSha256?: string;
  /**
   * True when the FIFO-matched wire params provably belong to a different
   * approval (wire `approval_id` present and != the history approval_id,
   * or a tool hint on both sides disagrees). Such approvals are denied
   * fail-closed: never prompted, never remembered-approved (D-03).
   */
  bindingMismatch?: boolean;
}

export type ApprovalDecision = "approved" | "denied";
export type ApprovalScope = "once" | "task" | "project";

export interface ApprovalOutcome {
  decision: ApprovalDecision;
  scope: ApprovalScope;
}

export interface HarnessEvent {
  kind: string;
  stepPath: string;
  /** Compact one-line title (already sanitized by the real session). */
  title?: string;
  payload?: unknown;
  raw?: unknown;
}

/** File Journal config (Brief F §4.8): snapshot home for this session/task. */
export interface JournalConfig {
  home: string;
}

export interface SendTaskHandlers {
  onEvent?: (event: HarnessEvent) => void;
  onNotice?: (text: string) => void;
  /** Per-task journal override; `null` disables the journal for this task. */
  journal?: JournalConfig | null;
  /**
   * Interactive approval prompt. Return a decision, or an outcome with
   * scope "task"/"project" to remember this scopeKey. Rejecting or
   * returning nothing is treated as denied (fail closed).
   */
  onApproval?: (
    approval: ApprovalRequestView,
  ) => Promise<ApprovalOutcome | ApprovalDecision | void>;
  /** Max recorded events before the run is stopped (headless --max-steps). */
  maxSteps?: number;
  /**
   * Headless policy: deny every approval at the policy level (remembered
   * scopes in ask/edit/auto still apply — see resolvePending). Risk is
   * never trusted for auto-approval: on the wire path it is agent text.
   */
  headless?: boolean;
}

export interface ApprovalAuditEntry {
  approvalId: string;
  decision: ApprovalDecision;
  basis: string;
}

export interface HarnessRunResult {
  runId: string;
  status: RunResult["status"];
  output?: unknown;
  error?: { code?: string; message: string };
  /** Recorded history events seen for this run (labelled "events"). */
  steps: number;
  costMinor?: number;
  /** True when a policy denial stopped the run from completing. */
  approvalBlocked: boolean;
  stepsExceeded: boolean;
  approvals: ApprovalAuditEntry[];
  /**
   * File Journal summary for this run (Brief F §4.8): runId + change and
   * protected-touch counts. `null` when no journal was configured, or
   * when capture was aborted (see journalNote) — the run itself is
   * never blocked by the journal.
   */
  journal?: { runId: string; changed: number; protectedTouched: number } | null;
  /** Honest journal failure note (budget abort, finalize failure, ...). */
  journalNote?: string;
}

export interface SessionTotals {
  runs: number;
  steps: number;
  /** Sum of run-record costs; undefined until a run reports a cost. */
  costMinor?: number;
}

export interface HarnessSession {
  readonly entry: string;
  readonly cwd: string;
  getMode(): HarnessMode;
  setMode(mode: HarnessMode): void;
  sendTask(text: string, handlers?: SendTaskHandlers): Promise<HarnessRunResult>;
  /** Stop + new task. v1 has no in-place steering; labelled honestly. */
  steer(text: string, handlers?: SendTaskHandlers): Promise<HarnessRunResult>;
  /**
   * Undo the last journaled run in this session (hash-guarded; see
   * journal.ts). Optional on the interface because injected fake
   * sessions predate the journal — the REPL falls back to calling
   * journal.undo directly when a session does not provide it. The real
   * emulator session always provides it.
   */
  undoLastJournal?: () => Promise<JournalUndoResult>;
  stop(): Promise<void>;
  close(): Promise<void>;
  totals(): SessionTotals;
}

export interface SessionStartOpts {
  entry: string;
  cwd: string;
  env?: Record<string, string | undefined>;
  mode?: HarnessMode;
  /** Pre-remembered approval scopes (e.g. project approvals from trust). */
  rememberedScopes?: readonly string[];
  /**
   * File Journal (Brief F §4.8): when set, every sendTask snapshots the
   * session cwd before the run and diffs after it under `home/journal`.
   * The REPL passes the session home; headless passes it when
   * persistence is on. `null`/absent disables the journal (this is what
   * --no-persist maps to).
   */
  journal?: JournalConfig | null;
  runTimeoutMs?: number;
  pollIntervalMs?: number;
}

export type SessionFactory = (
  opts: SessionStartOpts,
) => Promise<HarnessSession> | HarnessSession;

function isLowRisk(approval: ApprovalRequestView): boolean {
  if (approval.risk === undefined) return false;
  const r = approval.risk.trim().toLowerCase();
  return r === "low" || r === "none";
}

export type PolicyAction = "approve" | "deny" | "prompt";

export interface PolicyDecision {
  action: PolicyAction;
  reason: string;
}

/**
 * CLI-side approval policy v1 (display + permission state only; the
 * coordinator/kernel is untouched).
 *
 * Security hardening (review D-03/D-07):
 * - plan/restricted deny ALWAYS. The caller (resolvePending) applies
 *   this deny before consulting remembered scopes, so a remembered
 *   scope can never override plan/restricted.
 * - auto NEVER auto-approves from the request's risk label: on the
 *   `approval.request` wire path `risk` is agent-authored text, so
 *   trusting it (the old `risk === "low"` headless branch and the old
 *   non-high-risk interactive branch) let an agent approve itself by
 *   labelling a request "low". Interactive auto prompts; headless
 *   auto denies. The only auto-approval left is a remembered scope
 *   (ask/edit/auto only, applied by the caller after plan/restricted).
 * - edit keeps its pre-existing low/none-risk auto-approve (the policy
 *   v1 contract pin; on taint-gate views that risk is host-recorded).
 * - headless denies everything at this level; remembered scopes are
 *   the caller's separate pre-check for ask/edit/auto.
 */
export function decideApprovalPolicy(
  mode: HarnessMode,
  approval: ApprovalRequestView,
  opts: { interactive: boolean; headless?: boolean },
): PolicyDecision {
  const promptOrDeny: PolicyDecision = opts.interactive
    ? { action: "prompt", reason: "approval required (mode policy)" }
    : { action: "deny", reason: "no interactive approval handler; denied fail-closed (CLI policy v1)" };
  if (opts.headless === true) {
    return {
      action: "deny",
      reason:
        "headless: approval denied fail-closed (CLI policy v1; only a remembered scope in ask/edit/auto may pass, checked by the caller)",
    };
  }
  switch (mode) {
    case "restricted":
      return { action: "deny", reason: "restricted mode (untrusted project): approval denied (CLI policy v1)" };
    case "plan":
      return { action: "deny", reason: "plan mode: read-only intent, approval denied (CLI policy v1)" };
    case "ask":
      return promptOrDeny;
    case "edit":
      if (isLowRisk(approval)) {
        return { action: "approve", reason: "edit mode: low/none-risk approval auto-approved (CLI policy v1)" };
      }
      return promptOrDeny;
    case "auto":
      // Never auto-approve from (agent-supplied) risk — prompt instead.
      // Remembered scopes are applied by the caller before this prompt.
      return promptOrDeny;
  }
}

/** Build the run input for a task text: JSON object wins, else task keys. */
export function buildRunInput(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (asRecord(parsed) !== null) return parsed;
    } catch {
      // fall through to the task-key shape below
    }
  }
  return {
    task: text,
    prompt: text,
    question: text,
    request: text,
    text: text,
    input: text,
  };
}

const ENTRY_CANDIDATES_TS = [
  "agent.ts", "src/agent.ts", "main.ts", "src/main.ts",
  "index.ts", "src/index.ts", "agent.js", "src/agent.js", "main.js", "index.js",
] as const;
const ENTRY_CANDIDATES_PY = ["agent.py", "main.py"] as const;

export interface EntryResolution {
  chosen: string | null;
  /** All flagship entries found by the bounded scan (sorted). */
  candidates: string[];
}

/**
 * Resolve the harness entry: explicit path wins; else the first flagship
 * entry under agents/flagship (bounded scan: cwd upward at most 5
 * levels, subdirectories sorted; emulator-runnable TS/JS entries first,
 * then Python entries, then a cwd entry via the usual candidates).
 */
export function resolveHarnessEntry(
  explicit: string | undefined,
  cwd: string,
): EntryResolution {
  if (explicit !== undefined && explicit !== "") {
    const resolved = path.resolve(cwd, explicit);
    return existsSync(resolved)
      ? { chosen: resolved, candidates: [resolved] }
      : { chosen: null, candidates: [] };
  }
  const found: string[] = [];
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
            const p = path.join(flagship, sub, cand);
            if (existsSync(p) && !found.includes(p)) found.push(p);
          }
        }
      }
      if (found.length > 0) return { chosen: found[0] as string, candidates: found };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const cand of ENTRY_CANDIDATES_TS) {
    const p = path.join(cwd, cand);
    if (existsSync(p)) return { chosen: p, candidates: [p] };
  }
  return { chosen: null, candidates: found };
}

function formatStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string");
}

function buildApprovalDetail(params: Record<string, unknown>): string {
  const lines: string[] = [];
  const put = (label: string, value: unknown): void => {
    if (typeof value === "string" && value !== "") lines.push(`${label}: ${value}`);
  };
  put("prompt", params["prompt"]);
  put("title", params["title"]);
  put("preview", params["preview"]);
  put("description", params["description"]);
  put("risk", params["risk"]);
  const affected = formatStringList(params["affected_resources"]);
  if (affected.length > 0) lines.push(`affected_resources: ${affected.join(", ")}`);
  const scopes = formatStringList(params["scopes"]);
  if (scopes.length > 0) lines.push(`scopes: ${scopes.join(", ")}`);
  return lines.join("\n");
}

function approvalViewFromWire(
  approvalId: string,
  stepPath: string,
  params: Record<string, unknown>,
): ApprovalRequestView {
  const scopes = formatStringList(params["scopes"]);
  const prompt = typeof params["prompt"] === "string" ? params["prompt"] : "";
  const title = typeof params["title"] === "string" ? params["title"] : "";
  const summarySource = prompt !== "" ? prompt : title;
  const scopeKey = scopes.length > 0
    ? `scopes:${scopes.join(" ")}`
    : `prompt:${summarySource.split("\n")[0] ?? ""}`;
  const risk = typeof params["risk"] === "string" ? params["risk"] : undefined;
  // Optional tool hint some agents put on the wire request. The SDK does
  // not send one today; when present it is still agent-supplied text and
  // is only used for the FIFO binding assertion (see flushEvents), never
  // as a host-recorded fact.
  const toolHint =
    typeof params["tool_id"] === "string" ? params["tool_id"]
    : typeof params["toolId"] === "string" ? params["toolId"]
    : typeof params["tool"] === "string" ? params["tool"]
    : undefined;
  return {
    approvalId,
    kind: "approval.request",
    summary: truncate(summarySource.replace(/\s+/g, " ").trim(), 160),
    detail: sanitizeTerminal(buildApprovalDetail(params)),
    ...(risk !== undefined ? { risk } : {}),
    ...(toolHint !== undefined && toolHint !== "" ? { toolId: toolHint } : {}),
    stepPath,
    ...(scopes.length > 0 ? { scopes } : {}),
    scopeKey,
    provenance: "agent-supplied",
  };
}

function approvalViewFromTaintGate(
  approvalId: string,
  stepPath: string,
  payload: Record<string, unknown>,
): ApprovalRequestView {
  const toolId = typeof payload["tool_id"] === "string" ? payload["tool_id"] : "unknown tool";
  const risk = typeof payload["risk"] === "string" ? payload["risk"] : undefined;
  const labels = formatStringList(payload["labels"]);
  const hash = typeof payload["args_sha256"] === "string" ? payload["args_sha256"] : "(not recorded)";
  const lines = [
    `tool: ${toolId}`,
    `step: ${stepPath}`,
    `risk: ${risk ?? "(no risk field recorded)"}`,
    `labels: ${labels.length > 0 ? labels.join(", ") : "(none recorded)"}`,
    `args_sha256: ${hash}`,
    "note: the coordinator hash-binds the exact tool args to this approval (ADR-0015) but does not record the raw args in history; only the fields above are shown.",
  ];
  return {
    approvalId,
    kind: "taint_gate",
    summary: truncate(`tool ${toolId} (${risk ?? "risk unknown"})`, 160),
    detail: sanitizeTerminal(lines.join("\n")),
    ...(risk !== undefined ? { risk } : {}),
    toolId,
    stepPath,
    scopeKey: `tool:${toolId}`,
    provenance: "host-recorded",
    ...(typeof payload["args_sha256"] === "string" ? { argsSha256: payload["args_sha256"] } : {}),
  };
}

/** Compact one-line rendering of a history event (step titles where present). */
export function formatEventTitle(
  event: Pick<StoredHistoryEvent, "kind" | "step_path" | "payload">,
  toolArgsSummary?: string,
): string {
  const payload = asRecord(event.payload);
  const step = event.step_path;
  switch (event.kind) {
    case "step.begin.completed": {
      const name = typeof payload?.["name"] === "string" ? payload["name"] : step;
      return step !== "" && step !== name ? `${step}: ${name}` : `step ${name}`;
    }
    case "tool.call.completed": {
      const toolId = typeof payload?.["tool_id"] === "string" ? payload["tool_id"] : "tool";
      const args = toolArgsSummary !== undefined ? ` ${toolArgsSummary}` : "";
      return `tool ${toolId}${args}`;
    }
    case "tool.call.failed": {
      const toolId = typeof payload?.["tool_id"] === "string" ? payload["tool_id"] : "tool";
      return `tool ${toolId} failed`;
    }
    case "model.generate.completed":
      return `model${step !== "" ? ` ${step}` : ""}`;
    case "model.generate.failed":
      return `model failed${step !== "" ? ` ${step}` : ""}`;
    case "approval.request.completed": {
      const id = typeof payload?.["approval_id"] === "string" ? payload["approval_id"] : "";
      return `approval requested${id !== "" ? ` (${id})` : ""}${step !== "" ? ` ${step}` : ""}`;
    }
    case "approval.resolved.completed": {
      const decision = typeof payload?.["decision"] === "string" ? payload["decision"] : "";
      return `approval ${decision}`.trim();
    }
    case "run.completed":
      return "run completed";
    case "run.failed": {
      const message = typeof payload?.["message"] === "string" ? payload["message"] : "";
      return `run failed${message !== "" ? `: ${message}` : ""}`;
    }
    default:
      return step !== "" ? `${event.kind} ${step}` : event.kind;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class EmulatorSession implements HarnessSession {
  readonly entry: string;
  readonly cwd: string;
  private mode: HarnessMode;
  private readonly emulator: Emulator;
  private readonly remembered: Set<string>;
  private readonly pollIntervalMs: number;
  private readonly journalHome: string | null;
  private lastJournalRunId: string | null = null;
  private activeHandle: RunHandle | null = null;
  private stopRequested = false;
  private closedFlag = false;
  private totalRuns = 0;
  private totalSteps = 0;
  private totalCostMinor: number | undefined;

  constructor(opts: SessionStartOpts) {
    this.entry = opts.entry;
    this.cwd = opts.cwd;
    this.mode = opts.mode ?? "ask";
    this.remembered = new Set(opts.rememberedScopes ?? []);
    this.pollIntervalMs = opts.pollIntervalMs ?? 100;
    this.journalHome = opts.journal?.home ?? null;
    this.emulator = new Emulator({
      entry: opts.entry,
      runsDir: path.join(opts.cwd, ".agentstore", "runs"),
      loadExisting: false,
      env: opts.env,
      defaultTimeoutMs: opts.runTimeoutMs ?? 300_000,
    });
  }

  static async create(opts: SessionStartOpts): Promise<EmulatorSession> {
    const session = new EmulatorSession(opts);
    await session.emulator.start();
    return session;
  }

  getMode(): HarnessMode {
    return this.mode;
  }

  setMode(mode: HarnessMode): void {
    this.mode = mode;
  }

  totals(): SessionTotals {
    return {
      runs: this.totalRuns,
      steps: this.totalSteps,
      ...(this.totalCostMinor !== undefined ? { costMinor: this.totalCostMinor } : {}),
    };
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    const handle = this.activeHandle;
    if (handle === null) return;
    await this.emulator.cancel(handle.runId).catch(() => undefined);
    await this.emulator.stopRun(handle.runId).catch(() => undefined);
  }

  async steer(text: string, handlers?: SendTaskHandlers): Promise<HarnessRunResult> {
    const wasActive = this.activeHandle !== null;
    if (wasActive) {
      handlers?.onNotice?.("steer: stopping the current run, then starting the new task (harness v1 has no in-place steering)");
      await this.stop();
    }
    return this.sendTask(text, handlers);
  }

  async undoLastJournal(): Promise<JournalUndoResult> {
    if (this.journalHome === null || this.lastJournalRunId === null) {
      throw new JournalError("journal_not_found", "no journaled run in this session to undo");
    }
    return undoJournalRun(this.journalHome, this.lastJournalRunId, this.cwd);
  }

  async close(): Promise<void> {
    if (this.closedFlag) return;
    this.closedFlag = true;
    await this.stop().catch(() => undefined);
    await this.emulator.stop().catch(() => undefined);
  }

  async sendTask(text: string, handlers: SendTaskHandlers = {}): Promise<HarnessRunResult> {
    if (this.activeHandle !== null) {
      throw new CliError("run_active", "a run is already active in this session; stop it (or steer) before sending another task");
    }
    this.stopRequested = false;
    const input = buildRunInput(text);
    // --- File Journal (Brief F §4.8): snapshot BEFORE the run starts.
    // A capture failure (e.g. budget exceeded) never blocks the run: it
    // surfaces as journalNote on the result plus one sanitized notice.
    const journalHome: string | null =
      handlers.journal !== undefined ? (handlers.journal?.home ?? null) : this.journalHome;
    let journalBefore: JournalBefore | null = null;
    let journalNote: string | undefined;
    let journalSummary: HarnessRunResult["journal"] = null;
    const emitEarlyNotice = (notice: string): void => {
      const clean = sanitizeTerminal(notice);
      if (handlers.onNotice !== undefined) {
        handlers.onNotice(clean);
      } else {
        handlers.onEvent?.({ kind: "harness.notice", stepPath: "", title: clean });
      }
    };
    if (journalHome !== null && journalHome !== "") {
      try {
        journalBefore = await captureJournalBefore(journalHome, this.cwd, randomUUID());
      } catch (err) {
        const code = err instanceof JournalError ? err.code : "journal_capture_failed";
        const message = err instanceof Error ? err.message : String(err);
        journalNote = `journal capture failed (${code}): ${message}; run continues without a journal`;
        emitEarlyNotice(journalNote);
        journalBefore = null;
        journalSummary = null;
      }
    }
    const finalizeJournal = async (): Promise<void> => {
      if (journalBefore === null || journalHome === null) return;
      try {
        const diff = await diffJournalAfter(journalBefore, this.cwd);
        const run = await finalizeJournalRun(journalHome, journalBefore, diff);
        journalSummary = {
          runId: run.runId,
          changed: run.changes.length,
          protectedTouched: run.protectedTouched,
        };
        this.lastJournalRunId = run.runId;
      } catch (err) {
        const code = err instanceof JournalError ? err.code : "journal_finalize_failed";
        const message = err instanceof Error ? err.message : String(err);
        journalNote = `journal finalize failed (${code}): ${message}; file changes from this run are not journaled`;
        emitEarlyNotice(journalNote);
        journalSummary = null;
      }
    };
    let handle: RunHandle;
    try {
      handle = await this.emulator.startSubprocess(this.entry, input);
    } catch (startErr) {
      // Failed runs are journaled too (their partial changes are exactly
      // what undo is for); only an aborted capture skips finalize.
      await finalizeJournal();
      throw startErr;
    }
    this.activeHandle = handle;
    const runId = handle.runId;
    let settled = false;
    void handle.done.then(() => { settled = true; }, () => { settled = true; });

    let lastEventId = -1;
    let steps = 0;
    let stepsExceeded = false;
    let approvalBlocked = false;
    const approvals: ApprovalAuditEntry[] = [];
    const resolved = new Set<string>();
    const handled = new Set<string>();
    const pending: ApprovalRequestView[] = [];
    const wireApprovalParams: Record<string, unknown>[] = [];
    const wireToolArgs = new Map<string, string[]>();
    let wireSeen = 0;

    const emitNotice = (notice: string): void => {
      const clean = sanitizeTerminal(notice);
      if (handlers.onNotice !== undefined) {
        handlers.onNotice(clean);
      } else {
        handlers.onEvent?.({ kind: "harness.notice", stepPath: "", title: clean });
      }
    };

    const flushWire = async (): Promise<void> => {
      const wire = await this.emulator.getWire(runId).catch(() => []);
      for (; wireSeen < wire.length; wireSeen += 1) {
        const msg = wire[wireSeen] as Record<string, unknown>;
        const method = typeof msg["method"] === "string" ? msg["method"] : "";
        const params = asRecord(msg["params"]) ?? {};
        if (method === "approval.request") {
          wireApprovalParams.push(params);
        } else if (method === "tool.call") {
          const toolId = typeof params["tool_id"] === "string" ? params["tool_id"] : "tool";
          const args = params["args"];
          const summary = args === undefined ? "" : truncate(JSON.stringify(args) ?? "", 120);
          const queue = wireToolArgs.get(toolId) ?? [];
          queue.push(summary);
          wireToolArgs.set(toolId, queue);
        }
      }
    };

    const flushEvents = async (): Promise<void> => {
      const events = await this.emulator.getEvents(runId).catch(() => [] as StoredHistoryEvent[]);
      for (const event of events) {
        if (event.event_id <= lastEventId) continue;
        lastEventId = event.event_id;
        steps += 1;
        const payload = asRecord(event.payload);
        if (event.kind === "approval.resolved.completed" && typeof payload?.["approval_id"] === "string") {
          resolved.add(payload["approval_id"]);
        }
        if (event.kind === "taint_gate.completed" && typeof payload?.["approval_id"] === "string") {
          const d = payload["decision"];
          if (d === "approval_granted" || d === "denied" || d === "approval_mismatch") {
            resolved.add(payload["approval_id"]);
          }
        }
        if (event.kind === "approval.request.completed" && typeof payload?.["approval_id"] === "string") {
          const approvalId = payload["approval_id"];
          if (!handled.has(approvalId) && !resolved.has(approvalId)) {
            handled.add(approvalId);
            // FIFO wire->history binding, hardened (D-03): when wire
            // params carry an approval_id, bind by id (search the small
            // queue) instead of blindly taking the head. If the head
            // claims a different approval_id and no queued params match
            // this history id, the head params provably belong to
            // another approval: bind them anyway for display but flag
            // bindingMismatch so resolvePending denies fail-closed and
            // never prompts on the decoy preview. When no wire params
            // carry ids (current SDK default), matching stays FIFO.
            let bindingMismatch = false;
            let params: Record<string, unknown> = {};
            const byIdIdx = wireApprovalParams.findIndex(
              (p) => typeof p["approval_id"] === "string" && p["approval_id"] === approvalId,
            );
            if (byIdIdx >= 0) {
              params = wireApprovalParams.splice(byIdIdx, 1)[0] ?? {};
            } else {
              const head = wireApprovalParams.shift();
              if (head !== undefined) {
                params = head;
                const headId = typeof head["approval_id"] === "string" ? head["approval_id"] : undefined;
                if (headId !== undefined && headId !== approvalId) bindingMismatch = true;
              }
            }
            const view = approvalViewFromWire(approvalId, event.step_path, params);
            // Tool-name assertion when both sides carry a tool: history
            // approval.request payloads record none today, so this only
            // fires for hosts that record one alongside approval_id.
            const historyTool =
              typeof payload["tool_id"] === "string" ? payload["tool_id"]
              : typeof payload["toolId"] === "string" ? payload["toolId"]
              : undefined;
            if (
              historyTool !== undefined &&
              view.toolId !== undefined &&
              historyTool !== view.toolId
            ) {
              bindingMismatch = true;
            }
            if (bindingMismatch) view.bindingMismatch = true;
            pending.push(view);
          }
        }
        if (
          event.kind === "taint_gate.completed" &&
          payload?.["decision"] === "approval_requested" &&
          typeof payload["approval_id"] === "string"
        ) {
          const approvalId = payload["approval_id"];
          if (!handled.has(approvalId) && !resolved.has(approvalId)) {
            handled.add(approvalId);
            pending.push(approvalViewFromTaintGate(approvalId, event.step_path, payload));
          }
        }
        let title: string | undefined;
        if (event.kind === "tool.call.completed") {
          const toolId = typeof payload?.["tool_id"] === "string" ? payload["tool_id"] : undefined;
          const queue = toolId !== undefined ? wireToolArgs.get(toolId) : undefined;
          title = formatEventTitle(event, queue?.shift());
        } else {
          title = formatEventTitle(event);
        }
        handlers.onEvent?.({
          kind: event.kind,
          stepPath: event.step_path,
          title: sanitizeTerminal(title),
          ...(event.payload !== undefined ? { payload: event.payload } : {}),
          raw: event,
        });
        if (handlers.maxSteps !== undefined && steps >= handlers.maxSteps && !settled && !stepsExceeded) {
          stepsExceeded = true;
          emitNotice(`step budget reached (${handlers.maxSteps} events); stopping run`);
          await this.stop().catch(() => undefined);
        }
      }
    };

    const resolvePending = async (): Promise<void> => {
      while (pending.length > 0) {
        const approval = pending.shift() as ApprovalRequestView;
        if (resolved.has(approval.approvalId)) continue;
        const applyDecision = async (decision: ApprovalDecision, basis: string): Promise<void> => {
          await this.emulator.approve(runId, approval.approvalId, decision).catch(() => undefined);
          resolved.add(approval.approvalId);
          approvals.push({ approvalId: approval.approvalId, decision, basis });
          if (decision === "denied") {
            approvalBlocked = true;
          }
        };
        // D-03 binding: wire params provably for a different approval
        // must never be prompted on, remembered-approved, or shown as
        // the preview for this approval_id — deny fail-closed.
        if (approval.bindingMismatch === true) {
          const reason =
            "approval binding mismatch: wire params did not match the history approval id/tool; denied fail-closed (CLI policy v1)";
          emitNotice(`approval denied: ${reason}`);
          await applyDecision("denied", reason);
          continue;
        }
        const policy = decideApprovalPolicy(this.mode, approval, {
          interactive: handlers.onApproval !== undefined,
          headless: handlers.headless === true,
        });
        // D-07 ordering: plan/restricted deny BEFORE remembered scopes,
        // so a remembered scope can never override those modes (or a
        // trust downgrade to restricted). The policy action is "deny"
        // for both modes here, headless or interactive.
        if (this.mode === "plan" || this.mode === "restricted") {
          emitNotice(`approval denied: ${policy.reason}`);
          await applyDecision("denied", policy.reason);
          continue;
        }
        if (this.remembered.has(approval.scopeKey)) {
          emitNotice(`approval auto-approved (remembered scope: ${approval.scopeKey})`);
          await applyDecision("approved", "remembered scope");
          continue;
        }
        if (policy.action === "approve") {
          emitNotice(`approval auto-approved: ${policy.reason}`);
          await applyDecision("approved", policy.reason);
          continue;
        }
        if (policy.action === "deny") {
          emitNotice(`approval denied: ${policy.reason}`);
          await applyDecision("denied", policy.reason);
          continue;
        }
        let outcome: ApprovalOutcome | ApprovalDecision | void;
        try {
          outcome = handlers.onApproval !== undefined && !this.stopRequested
            ? await handlers.onApproval(approval)
            : undefined;
        } catch {
          outcome = undefined;
        }
        let decision: ApprovalDecision = "denied";
        let basis = "interactive deny";
        if (typeof outcome === "string") {
          decision = outcome;
        } else if (outcome !== undefined && outcome !== null && typeof outcome === "object") {
          decision = outcome.decision;
          basis = outcome.scope === "once" ? "interactive approve once" : `interactive approve (${outcome.scope})`;
          if (outcome.decision === "approved" && outcome.scope !== "once") {
            this.remembered.add(approval.scopeKey);
          }
        }
        await applyDecision(decision, basis);
      }
    };

    try {
      while (!settled) {
        if (this.stopRequested) break;
        await flushWire();
        await flushEvents();
        await resolvePending();
        if (settled) break;
        await sleep(this.pollIntervalMs);
      }
      await flushWire();
      await flushEvents();
      await resolvePending().catch(() => undefined);
    } finally {
      this.activeHandle = null;
    }

    const graceMs = 3000;
    const result: RunResult = await Promise.race([
      handle.done,
      sleep(graceMs).then((): RunResult => ({
        runId,
        status: this.stopRequested ? "cancelled" : "timeout",
        state: "cancelled",
        ...(stepsExceeded
          ? { error: { message: `step budget exceeded (${handlers.maxSteps ?? "?"} events); run stopped by harness` } }
          : this.stopRequested
            ? { error: { message: "run stopped by user (harness stop)" } }
            : { error: { message: "run did not settle within grace period after stop" } }),
        events: [],
        toolCalls: [],
        costMinor: 0,
      })),
    ]);

    const finalStatus: RunResult["status"] = stepsExceeded
      ? "cancelled"
      : result.status;
    const blocked = approvalBlocked && finalStatus !== "completed";
    this.totalRuns += 1;
    this.totalSteps += steps;
    if (typeof result.costMinor === "number" && Number.isFinite(result.costMinor)) {
      this.totalCostMinor = (this.totalCostMinor ?? 0) + result.costMinor;
    }
    // Journal the finished run (completed or failed alike) before returning.
    await finalizeJournal();
    return {
      runId,
      status: stepsExceeded ? "cancelled" : result.status,
      ...(result.output !== undefined ? { output: result.output } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
      steps,
      ...(typeof result.costMinor === "number" ? { costMinor: result.costMinor } : {}),
      approvalBlocked: blocked,
      stepsExceeded,
      approvals,
      journal: journalSummary,
      ...(journalNote !== undefined ? { journalNote } : {}),
    };
  }
}

/** Create the real in-process harness session over the Emulator. */
export async function createHarnessSession(opts: SessionStartOpts): Promise<HarnessSession> {
  return EmulatorSession.create(opts);
}

export type HeadlessOutputMode = "text" | "json" | "stream-json";

export interface HeadlessIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface HeadlessOptions {
  task: string;
  entry: string;
  cwd: string;
  mode?: HarnessMode;
  output?: HeadlessOutputMode;
  maxSteps?: number;
  sessionFactory?: SessionFactory;
  env?: Record<string, string | undefined>;
  io: HeadlessIO;
  /**
   * Session persistence (ADR-0019): on by default. `persist:false` (the
   * CLI maps --no-persist / AGENTSTORE_NO_PERSIST=1 here) skips every
   * store call and reports sessionId null. `sessionHome` defaults to
   * $AGENTSTORE_HOME or ~/.agentstore (resolveSessionHome over `env`).
   */
  persist?: boolean;
  sessionHome?: string;
  /**
   * File Journal override: `{home}` forces a journal home, `null`
   * disables it. Default: journal on at `sessionHome` when persistence
   * is on (--no-persist disables the journal too).
   */
  journal?: JournalConfig | null;
  /** Resume the persisted session with this unique id prefix (exit 2 if none). */
  resume?: string;
}

/**
 * One-shot headless task. Exit codes: 0 completed, 1 run failed,
 * 2 usage / persisted session not found for --resume (no run started),
 * 3 approval-required-blocked, 4 step budget exceeded (run stopped).
 *
 * Persistence (ADR-0019): by default the task is appended to a JSONL
 * session under the session home before the run, and the sanitized
 * outcome after it; --output json gains `sessionId` (null when
 * persistence is off). Store failures warn on stderr and never block
 * the run itself.
 */
export async function runHeadless(opts: HeadlessOptions): Promise<number> {
  const outputMode = opts.output ?? "text";
  const mode = opts.mode ?? "ask";
  const env = opts.env ?? process.env;
  const persistEnabled =
    opts.persist !== undefined ? opts.persist : env["AGENTSTORE_NO_PERSIST"] !== "1";
  const sessionHome = opts.sessionHome ?? resolveSessionHome(env);
  let persistedMeta: SessionMeta | null = null;
  if (persistEnabled) {
    try {
      if (opts.resume !== undefined && opts.resume !== "") {
        const resolved = await resolveSessionId(sessionHome, opts.resume);
        const loaded = resolved !== null ? await getPersistedSession(sessionHome, resolved) : null;
        if (loaded === null) {
          const message = `session "${opts.resume}" not found (no unique match)`;
          if (outputMode === "json") {
            opts.io.stdout(
              JSON.stringify({ status: "error", steps: 0, sessionId: null, error: { code: "session_not_found", message } }),
            );
          } else {
            opts.io.stderr(`error[session_not_found]: ${message}`);
          }
          return 2;
        }
        persistedMeta = loaded.meta;
      } else {
        persistedMeta = await createPersistedSession(sessionHome, {
          agentEntry: opts.entry,
          projectPath: opts.cwd,
          mode,
        });
      }
    } catch (err) {
      opts.io.stderr(
        `warning: session persistence unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
      persistedMeta = null;
    }
  }
  const sessionId = persistedMeta?.id ?? null;
  const persistAppend = async (msg: {
    role: "user" | "assistant" | "system";
    body: string;
    runId?: string;
  }): Promise<void> => {
    if (persistedMeta === null) return;
    try {
      await appendSessionMessage(sessionHome, persistedMeta.id, msg);
    } catch (err) {
      opts.io.stderr(
        `warning: could not save session message: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
  const journalHome: string | null =
    opts.journal !== undefined
      ? (opts.journal?.home ?? null)
      : persistEnabled
        ? sessionHome
        : null;
  let session: HarnessSession;
  try {
    session = opts.sessionFactory !== undefined
      ? await opts.sessionFactory({
          entry: opts.entry,
          cwd: opts.cwd,
          env,
          mode,
          journal: journalHome !== null ? { home: journalHome } : null,
        })
      : await createHarnessSession({
          entry: opts.entry,
          cwd: opts.cwd,
          env,
          mode,
          journal: journalHome !== null ? { home: journalHome } : null,
        });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (outputMode === "json") {
      opts.io.stdout(JSON.stringify({ status: "error", steps: 0, sessionId, error: { message } }));
    } else {
      opts.io.stderr(`error: could not start session: ${message}`);
    }
    return 1;
  }
  try {
    const handlers: SendTaskHandlers = {
      headless: true,
      ...(opts.maxSteps !== undefined ? { maxSteps: opts.maxSteps } : {}),
      onEvent: (event) => {
        if (outputMode === "json") return;
        if (outputMode === "stream-json") {
          opts.io.stdout(JSON.stringify({
            type: "event",
            kind: event.kind,
            stepPath: event.stepPath,
            ...(event.title !== undefined ? { title: sanitizeTerminal(event.title) } : {}),
          }));
          return;
        }
        if (event.title !== undefined) opts.io.stdout(sanitizeTerminal(event.title));
      },
      onNotice: (text) => {
        if (outputMode === "json") {
          opts.io.stderr(sanitizeTerminal(text));
        } else if (outputMode === "stream-json") {
          opts.io.stdout(JSON.stringify({ type: "notice", text: sanitizeTerminal(text) }));
        } else {
          opts.io.stdout(sanitizeTerminal(text));
        }
      },
    };
    await persistAppend({ role: "user", body: opts.task });
    let result: HarnessRunResult | null = null;
    let runErrorMessage: string | undefined;
    try {
      result = await session.sendTask(opts.task, handlers);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      runErrorMessage = error.message;
      if (outputMode === "json") {
        opts.io.stdout(JSON.stringify({ status: "error", steps: 0, sessionId, error: { message: error.message } }));
      } else {
        opts.io.stderr(`error: ${error.message}`);
      }
    }
    if (result === null) {
      if (runErrorMessage !== undefined) {
        await persistAppend({
          role: "system",
          body: sessionSystemBody({ message: runErrorMessage }, "run failed"),
        });
      }
      return 1;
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
      await persistAppend({ role: "system", body: sessionDenialBody(deniedIds), runId: result.runId });
    }

    if (outputMode === "json") {
      const body: Record<string, unknown> = {
        status: result.status,
        steps: result.steps,
        runId: result.runId,
        sessionId,
      };
      if (result.costMinor !== undefined) body["costMinor"] = result.costMinor;
      if (result.output !== undefined) body["output"] = result.output;
      if (result.error !== undefined) body["error"] = result.error;
      if (result.approvalBlocked) body["approvalBlocked"] = true;
      if (result.stepsExceeded) body["stepsExceeded"] = true;
      body["journal"] = result.journal ?? null;
      if (result.journalNote !== undefined) body["journalNote"] = sanitizeTerminal(result.journalNote);
      opts.io.stdout(JSON.stringify(body));
    } else if (outputMode === "stream-json") {
      const body: Record<string, unknown> = {
        type: "result",
        status: result.status,
        steps: result.steps,
        runId: result.runId,
        sessionId,
      };
      if (result.costMinor !== undefined) body["costMinor"] = result.costMinor;
      if (result.output !== undefined) body["output"] = result.output;
      if (result.error !== undefined) body["error"] = result.error;
      if (result.approvalBlocked) body["approvalBlocked"] = true;
      if (result.stepsExceeded) body["stepsExceeded"] = true;
      body["journal"] = result.journal ?? null;
      if (result.journalNote !== undefined) body["journalNote"] = sanitizeTerminal(result.journalNote);
      opts.io.stdout(JSON.stringify(body));
    } else {
      if (result.status === "completed" && result.output !== undefined) {
        const text = typeof result.output === "string"
          ? result.output
          : JSON.stringify(result.output, null, 2);
        opts.io.stdout(sanitizeTerminal(text));
      }
      if (result.error !== undefined) {
        opts.io.stderr(`error: ${result.error.message}`);
      }
    }

    if (result.stepsExceeded) return 4;
    if (result.approvalBlocked) return 3;
    return result.status === "completed" ? 0 : 1;
  } finally {
    await session.close().catch(() => undefined);
  }
}
