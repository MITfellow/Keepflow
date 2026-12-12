/**
 * Harness server protocol tests: fake streams + fake session factory for
 * the wire mapping, plus real subprocess integration (server spawned via
 * tsx from src/cli.ts; agent fixtures run as emulator subprocesses).
 * Two spawned server sessions max (hello+approval, then plan).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  HARNESS_SERVER_APPROVAL_SCOPES,
  runHarnessServer,
} from "../src/harness-server.js";
import {
  decideApprovalPolicy,
  type ApprovalDecision,
  type ApprovalOutcome,
  type ApprovalRequestView,
  type HarnessMode,
  type HarnessRunResult,
  type HarnessSession,
  type SendTaskHandlers,
  type SessionFactory,
  type SessionStartOpts,
  type SessionTotals,
} from "../src/harness.js";
import { resolveTsxCli } from "../src/load-agent.js";
import { readTrust } from "../src/repl.js";
import { getSession } from "../src/session-store.js";

const ESC = String.fromCharCode(27);
const here = path.dirname(fileURLToPath(import.meta.url));
const helloEntry = path.join(here, "fixtures", "hello-entry.ts");
const approvalEntry = path.join(here, "fixtures", "approval-entry.ts");
const cliTs = path.join(here, "..", "src", "cli.ts");
const tsxCli = resolveTsxCli([path.join(here, "fixtures"), process.cwd()]);
const canRunServer =
  tsxCli !== null &&
  existsSync(helloEntry) &&
  existsSync(approvalEntry) &&
  existsSync(cliTs);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

type AnyRecord = Record<string, unknown>;

function parseLines(text: string): AnyRecord[] {
  const events: AnyRecord[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        events.push(parsed as AnyRecord);
      }
    } catch {
      // partial line still in flight
    }
  }
  return events;
}

async function waitForEvent(
  getEvents: () => AnyRecord[],
  pred: (event: AnyRecord) => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<AnyRecord> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = getEvents().find(pred);
    if (found !== undefined) return found;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(
    `timed out waiting for ${label}; events: ${JSON.stringify(getEvents()).slice(-1200)}`,
  );
}

async function waitForEventCount(
  getEvents: () => AnyRecord[],
  pred: (event: AnyRecord) => boolean,
  count: number,
  label: string,
  timeoutMs = 10_000,
): Promise<AnyRecord> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const matches = getEvents().filter(pred);
    const found = matches[count - 1];
    if (found !== undefined) return found;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(
    `timed out waiting for ${label} (#${count}); events: ${JSON.stringify(getEvents()).slice(-1200)}`,
  );
}

/* ------------------------------- fake rig ------------------------------- */

interface FakeBehaviour {
  approval?: boolean;
  hang?: boolean;
}

class FakeSession implements HarnessSession {
  readonly entry: string;
  readonly cwd: string;
  private mode: HarnessMode;
  tasks: string[] = [];
  outcomes: Array<ApprovalOutcome | ApprovalDecision | void> = [];
  approvalCalls = 0;
  stopped = false;
  closed = false;
  private runs = 0;
  private steps = 0;

  constructor(
    opts: SessionStartOpts,
    private readonly behaviour: FakeBehaviour,
  ) {
    this.entry = opts.entry;
    this.cwd = opts.cwd;
    this.mode = opts.mode ?? "ask";
  }

  getMode(): HarnessMode {
    return this.mode;
  }

  setMode(mode: HarnessMode): void {
    this.mode = mode;
  }

  totals(): SessionTotals {
    return { runs: this.runs, steps: this.steps };
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopped = true;
  }

  async steer(text: string, handlers?: SendTaskHandlers): Promise<HarnessRunResult> {
    return this.sendTask(text, handlers);
  }

  async sendTask(text: string, handlers: SendTaskHandlers = {}): Promise<HarnessRunResult> {
    this.stopped = false;
    this.tasks.push(text);
    handlers.onEvent?.({
      kind: "step.begin.completed",
      stepPath: "greet",
      title: `greet ${ESC}[31mnow${ESC}[0m`,
      payload: { name: "greet" },
      raw: { kind: "step.begin.completed", step_path: "greet", payload: { name: "greet" } },
    });
    handlers.onNotice?.("fake notice");
    if (this.behaviour.hang === true) {
      while (!this.stopped) {
        await new Promise((r) => setTimeout(r, 10));
      }
      this.runs += 1;
      this.steps += 1;
      return {
        runId: "fake-hang",
        status: "cancelled",
        error: { message: "run stopped" },
        steps: 1,
        approvalBlocked: false,
        stepsExceeded: false,
        approvals: [],
      };
    }
    if (this.behaviour.approval === true) {
      const approval: ApprovalRequestView = {
        approvalId: "ap-42",
        kind: "approval.request",
        summary: "Send message",
        detail: "prompt: Send message\npreview: hello body",
        risk: "medium",
        stepPath: "send",
        scopes: ["approve", "deny"],
        scopeKey: "prompt:Send message",
      };
      const policy = decideApprovalPolicy(this.mode, approval, {
        interactive: handlers.onApproval !== undefined,
        headless: handlers.headless === true,
      });
      let decision: ApprovalDecision = "denied";
      if (policy.action === "approve") {
        decision = "approved";
        handlers.onNotice?.(`approval auto-approved: ${policy.reason}`);
      } else if (policy.action === "deny") {
        decision = "denied";
        handlers.onNotice?.(`approval denied: ${policy.reason}`);
      } else if (handlers.onApproval !== undefined) {
        this.approvalCalls += 1;
        const outcome = await handlers.onApproval(approval);
        this.outcomes.push(outcome);
        decision = typeof outcome === "string" ? outcome : (outcome?.decision ?? "denied");
      }
      this.runs += 1;
      this.steps += 2;
      const approvals = [{ approvalId: approval.approvalId, decision, basis: "fake" }];
      if (decision === "denied") {
        return {
          runId: "fake-run",
          status: "failed",
          error: { message: "approval was denied" },
          steps: 2,
          approvalBlocked: true,
          stepsExceeded: false,
          approvals,
        };
      }
      return {
        runId: "fake-run",
        status: "completed",
        output: { decision },
        steps: 2,
        approvalBlocked: false,
        stepsExceeded: false,
        approvals,
      };
    }
    this.runs += 1;
    this.steps += 2;
    return {
      runId: "fake-run",
      status: "completed",
      output: { greeting: "Hello world" },
      steps: 2,
      approvalBlocked: false,
      stepsExceeded: false,
      approvals: [],
    };
  }
}

interface Rig {
  input: PassThrough;
  sessions: FakeSession[];
  behaviour: FakeBehaviour;
  /** Isolated AGENTSTORE_HOME for the rig's home trust store (D-04). */
  trustHome: string;
  events: () => AnyRecord[];
  text: () => string;
  send: (cmd: AnyRecord) => void;
  sendRaw: (line: string) => void;
  promise: Promise<number>;
  close: () => Promise<void>;
}

const rigs: Rig[] = [];
const children: ChildProcess[] = [];

function startRig(
  behaviour: FakeBehaviour,
  env?: Record<string, string | undefined>,
): Rig {
  const input = new PassThrough();
  const output = new PassThrough();
  let collected = "";
  output.on("data", (chunk: Buffer) => {
    collected += chunk.toString();
  });
  const sessions: FakeSession[] = [];
  const factory: SessionFactory = (opts: SessionStartOpts): HarnessSession => {
    const session = new FakeSession(opts, behaviour);
    sessions.push(session);
    return session;
  };
  // D-04: trust reads/writes resolve through AGENTSTORE_HOME; isolate
  // each rig in a tmp home so project approvals never touch the real
  // ~/.agentstore/trust store during tests.
  const trustHome = makeTmp("hs-trust-home-");
  let finished = false;
  const promise = runHarnessServer({
    input,
    output,
    createSessionFn: factory,
    env: { AGENTSTORE_HOME: trustHome, ...(env ?? {}) },
    stderr: () => undefined,
  }).then((code) => {
    finished = true;
    return code;
  });
  const rig: Rig = {
    input,
    sessions,
    behaviour,
    trustHome,
    events: () => parseLines(collected),
    text: () => collected,
    send: (cmd) => {
      input.write(`${JSON.stringify(cmd)}\n`);
    },
    sendRaw: (line) => {
      input.write(line);
    },
    promise,
    close: async () => {
      if (!finished) {
        input.write(`${JSON.stringify({ cmd: "shutdown" })}\n`);
      }
      await Promise.race([
        promise.catch(() => -1),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
      input.end();
    },
  };
  rigs.push(rig);
  return rig;
}

function fakeProject(): { cwd: string; entry: string; otherEntry: string } {
  const cwd = makeTmp("hs-proj-");
  const entry = path.join(cwd, "agent.ts");
  const otherEntry = path.join(cwd, "other.ts");
  writeFileSync(entry, "// fake entry\n", "utf8");
  writeFileSync(otherEntry, "// other fake entry\n", "utf8");
  return { cwd, entry, otherEntry };
}

afterEach(async () => {
  while (rigs.length > 0) {
    const rig = rigs.pop() as Rig;
    await rig.close().catch(() => undefined);
  }
  while (children.length > 0) {
    const child = children.pop() as ChildProcess;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

describe("harness-server (fake factory)", () => {
  it("pre-start errors, unknown cmd and bad json survive; start(null home) -> started; task -> sanitized lines + result; shutdown 0", async () => {
    const { cwd, entry } = fakeProject();
    const rig = startRig({});
    rig.send({ cmd: "task", text: "world" });
    const notStarted = await waitForEvent(rig.events, (e) => e["code"] === "not_started", "not_started");
    expect(notStarted["type"]).toBe("error");
    rig.sendRaw("{not json\n");
    await waitForEvent(rig.events, (e) => e["code"] === "bad_json", "bad_json");
    rig.send({ cmd: "bogus" });
    await waitForEvent(rig.events, (e) => e["code"] === "unknown_cmd", "unknown_cmd");

    rig.send({ cmd: "start", entry, cwd, mode: "ask" });
    const started = await waitForEvent(rig.events, (e) => e["type"] === "started", "started");
    expect(started["sessionId"]).toBeNull();
    expect(started["entry"]).toBe(entry);
    expect(started["mode"]).toBe("ask");
    expect(started["cwd"]).toBe(cwd);

    // "type" is accepted as an alias discriminator for "cmd".
    rig.send({ type: "mode", mode: "edit" });
    const aliasMode = await waitForEvent(rig.events, (e) => e["type"] === "mode", "alias mode event");
    expect(aliasMode["mode"]).toBe("edit");
    rig.send({ cmd: "mode", mode: "ask" });
    await waitForEventCount(rig.events, (e) => e["type"] === "mode", 2, "mode event 2");

    rig.send({ cmd: "task", text: "world" });
    const result = await waitForEvent(rig.events, (e) => e["type"] === "result", "result");
    expect(result["status"]).toBe("completed");
    expect(result["runId"]).toBe("fake-run");
    expect(result["steps"]).toBe(2);
    expect(result["sessionId"]).toBeNull();
    expect(result["journal"]).toBeNull();
    expect(result["output"]).toEqual({ greeting: "Hello world" });
    const lines = rig.events().filter((e) => e["type"] === "line").map((e) => e["text"]);
    expect(lines).toContain("greet now");
    expect(lines).toContain("fake notice");
    expect(rig.text()).not.toContain(ESC);

    rig.send({ cmd: "shutdown" });
    expect(await rig.promise).toBe(0);
    expect(rig.sessions[0]?.closed).toBe(true);
  }, 20_000);

  it("approval round-trip echoes scopes; once/deny/task/project map exactly like repl y/n/t/p", async () => {
    const { cwd, entry } = fakeProject();
    const rig = startRig({ approval: true });
    rig.send({ cmd: "start", entry, cwd, mode: "ask" });
    await waitForEvent(rig.events, (e) => e["type"] === "started", "started");

    const nextApproval = async (n: number): Promise<AnyRecord> => {
      rig.send({ cmd: "task", text: "send it" });
      const approval = await waitForEventCount(
        rig.events,
        (e) => e["type"] === "approval",
        n,
        "approval",
      );
      expect(approval["approvalId"]).toBe("ap-42");
      expect(approval["title"]).toBe("Send message");
      expect(String(approval["detail"])).toContain("hello body");
      expect(approval["risk"]).toBe("medium");
      expect(approval["scopes"]).toEqual([...HARNESS_SERVER_APPROVAL_SCOPES]);
      // D-03: wire detail is agent-supplied text and must be labelled.
      expect(approval["provenance"]).toBe("agent-supplied");
      return approval;
    };

    // once (with error paths first: unknown id, then unknown decision)
    await nextApproval(1);
    rig.send({ cmd: "approve", approvalId: "nope", decision: "once" });
    await waitForEvent(rig.events, (e) => e["code"] === "unknown_approval", "unknown_approval");
    rig.send({ cmd: "approve", approvalId: "ap-42", decision: "forever" });
    await waitForEvent(rig.events, (e) => e["code"] === "unknown_scope", "unknown_scope");
    rig.send({ cmd: "approve", approvalId: "ap-42", decision: "once" });
    const r1 = await waitForEventCount(rig.events, (e) => e["type"] === "result", 1, "result 1");
    expect(r1["status"]).toBe("completed");
    expect(r1["output"]).toEqual({ decision: "approved" });
    expect(rig.sessions[0]?.outcomes[0]).toEqual({ decision: "approved", scope: "once" });

    // deny
    await nextApproval(2);
    rig.send({ cmd: "approve", approvalId: "ap-42", decision: "deny" });
    const r2 = await waitForEventCount(rig.events, (e) => e["type"] === "result", 2, "result 2");
    expect(r2["status"]).toBe("failed");
    expect(r2["approvalBlocked"]).toBe(true);
    expect(rig.sessions[0]?.outcomes[1]).toBe("denied");

    // task scope
    await nextApproval(3);
    rig.send({ cmd: "approve", approvalId: "ap-42", decision: "task" });
    const r3 = await waitForEventCount(rig.events, (e) => e["type"] === "result", 3, "result 3");
    expect(r3["status"]).toBe("completed");
    expect(rig.sessions[0]?.outcomes[2]).toEqual({ decision: "approved", scope: "task" });

    // project scope (persisted via home trust store, repl parity — D-04)
    await nextApproval(4);
    rig.send({ cmd: "approve", approvalId: "ap-42", decision: "project" });
    const r4 = await waitForEventCount(rig.events, (e) => e["type"] === "result", 4, "result 4");
    expect(r4["status"]).toBe("completed");
    expect(rig.sessions[0]?.outcomes[3]).toEqual({ decision: "approved", scope: "project" });
    const trust = readTrust(cwd, { AGENTSTORE_HOME: rig.trustHome });
    expect(trust?.trusted).toBe(true);
    expect(trust?.approvals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scopeKey: "prompt:Send message", scope: "project" }),
      ]),
    );
    expect(typeof trust?.approvals[0]?.grantedAt).toBe("string");

    rig.send({ cmd: "shutdown" });
    expect(await rig.promise).toBe(0);
  }, 20_000);

  it("busy second task -> busy; mode works mid-task; stop emits stopped before result; agent switch re-emits started", async () => {
    const { cwd, entry, otherEntry } = fakeProject();
    const behaviour: FakeBehaviour = { hang: true };
    const rig = startRig(behaviour);
    rig.send({ cmd: "start", entry, cwd, mode: "ask" });
    await waitForEvent(rig.events, (e) => e["type"] === "started", "started");

    rig.send({ cmd: "task", text: "long task" });
    await waitForEvent(
      rig.events,
      (e) => e["type"] === "line" && e["text"] === "greet now",
      "greet line",
    );
    rig.send({ cmd: "task", text: "second" });
    await waitForEvent(rig.events, (e) => e["code"] === "busy", "busy");

    rig.send({ cmd: "mode", mode: "plan" });
    const modeEvent = await waitForEvent(rig.events, (e) => e["type"] === "mode", "mode event");
    expect(modeEvent["mode"]).toBe("plan");
    expect(rig.sessions[0]?.getMode()).toBe("plan");

    rig.send({ cmd: "stop" });
    await waitForEvent(rig.events, (e) => e["type"] === "stopped", "stopped");
    const result = await waitForEvent(rig.events, (e) => e["type"] === "result", "result");
    expect(result["status"]).toBe("cancelled");
    const events = rig.events();
    const stoppedIdx = events.findIndex((e) => e["type"] === "stopped");
    const resultIdx = events.findIndex((e) => e["type"] === "result");
    expect(stoppedIdx).toBeGreaterThanOrEqual(0);
    expect(stoppedIdx).toBeLessThan(resultIdx);

    behaviour.hang = false;
    rig.send({ cmd: "agent", entry: otherEntry });
    const started2 = await waitForEventCount(rig.events, (e) => e["type"] === "started", 2, "started 2");
    expect(started2["entry"]).toBe(otherEntry);
    expect(started2["mode"]).toBe("plan");
    expect(rig.sessions).toHaveLength(2);
    expect(rig.sessions[0]?.closed).toBe(true);

    rig.send({ cmd: "task", text: "hello" });
    const r2 = await waitForEventCount(rig.events, (e) => e["type"] === "result", 2, "result 2");
    expect(r2["status"]).toBe("completed");
    expect(rig.sessions[1]?.tasks).toEqual(["hello"]);

    rig.send({ cmd: "shutdown" });
    expect(await rig.promise).toBe(0);
  }, 20_000);

  it("home persists a uuid session with user+assistant messages; undo -> no_journal; no-home undo -> no_persist; EOF exits 0", async () => {
    const { cwd, entry } = fakeProject();
    const home = makeTmp("hs-home-");
    const rig = startRig({});
    rig.send({ cmd: "start", entry, cwd, mode: "ask", home });
    const started = await waitForEvent(rig.events, (e) => e["type"] === "started", "started");
    const sessionId = started["sessionId"] as string;
    expect(sessionId).toMatch(UUID_RE);

    rig.send({ cmd: "mode", mode: "bogus" });
    await waitForEvent(rig.events, (e) => e["code"] === "bad_request", "bad_request mode");
    rig.send({ cmd: "undo" });
    await waitForEvent(rig.events, (e) => e["code"] === "no_journal", "no_journal");

    rig.send({ cmd: "task", text: "persisted task" });
    const result = await waitForEvent(rig.events, (e) => e["type"] === "result", "result");
    expect(result["status"]).toBe("completed");
    expect(result["sessionId"]).toBe(sessionId);
    const loaded = await getSession(home, sessionId);
    expect(loaded?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(loaded?.messages[0]?.body).toBe("persisted task");
    expect(loaded?.messages[1]?.body).toContain("Hello world");
    expect(loaded?.messages[1]?.runId).toBe("fake-run");

    // EOF (no shutdown cmd) also resolves 0 and closes the session.
    rig.input.end();
    expect(await rig.promise).toBe(0);
    expect(rig.sessions[0]?.closed).toBe(true);

    const rig2 = startRig({});
    rig2.send({ cmd: "start", entry, cwd, mode: "ask" });
    await waitForEvent(rig2.events, (e) => e["type"] === "started", "started 2");
    rig2.send({ cmd: "undo" });
    await waitForEvent(rig2.events, (e) => e["code"] === "no_persist", "no_persist");
    rig2.send({ cmd: "shutdown" });
    expect(await rig2.promise).toBe(0);
  }, 20_000);
});

/* ------------------------- real subprocess rig -------------------------- */

interface ChildRig {
  child: ChildProcess;
  events: () => AnyRecord[];
  text: () => string;
  stderrText: () => string;
  send: (cmd: AnyRecord) => void;
  exit: Promise<{ code: number | null; signal: string | null }>;
}

function spawnServer(cwd: string): ChildRig {
  const child = spawn(
    process.execPath,
    [tsxCli as string, cliTs, "harness-server"],
    { cwd, stdio: ["pipe", "pipe", "pipe"], env: process.env },
  );
  children.push(child);
  let collected = "";
  let stderrCollected = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    collected += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrCollected += chunk.toString();
  });
  const exit = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return {
    child,
    events: () => parseLines(collected),
    text: () => collected,
    stderrText: () => stderrCollected,
    send: (cmd) => {
      child.stdin?.write(`${JSON.stringify(cmd)}\n`);
    },
    exit,
  };
}

describe("harness-server (real subprocess via tsx, spawned server session 1 of 2)", () => {
  it.runIf(canRunServer)(
    "hello task persists 2 messages; agent switch to approval-entry; deny -> failed/approvalBlocked; shutdown exit 0",
    async () => {
      const cwd = makeTmp("hs-int-proj-");
      const home = makeTmp("hs-int-home-");
      const rig = spawnServer(cwd);

      rig.send({ cmd: "start", entry: helloEntry, cwd, mode: "ask", home });
      const started = await waitForEvent(rig.events, (e) => e["type"] === "started", "started", 60_000);
      const sessionId = started["sessionId"] as string;
      expect(sessionId).toMatch(UUID_RE);
      expect(started["entry"]).toBe(helloEntry);
      expect(started["mode"]).toBe("ask");
      expect(started["cwd"]).toBe(cwd);

      rig.send({ cmd: "task", text: "world" });
      const result = await waitForEvent(rig.events, (e) => e["type"] === "result", "hello result", 90_000);
      expect(result["status"]).toBe("completed");
      expect(result["output"]).toEqual({ greeting: "Hello world", text: "world" });
      expect(result["sessionId"]).toBe(sessionId);
      expect(typeof result["runId"]).toBe("string");
      const journal = result["journal"] as AnyRecord | null;
      expect(journal).not.toBeNull();
      expect(typeof journal?.["runId"]).toBe("string");
      expect(rig.events().some((e) => e["type"] === "line")).toBe(true);

      const loaded = await getSession(home, sessionId);
      expect(loaded?.messages).toHaveLength(2);
      expect(loaded?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(loaded?.messages[0]?.body).toBe("world");
      expect(loaded?.messages[1]?.body).toContain("Hello world");
      expect(loaded?.messages[1]?.runId).toBe(result["runId"]);

      rig.send({ cmd: "agent", entry: approvalEntry });
      const started2 = await waitForEventCount(rig.events, (e) => e["type"] === "started", 2, "started 2", 60_000);
      expect(started2["entry"]).toBe(approvalEntry);
      expect(started2["sessionId"]).toBe(sessionId);

      rig.send({ cmd: "task", text: "send it" });
      const approval = await waitForEvent(rig.events, (e) => e["type"] === "approval", "approval", 90_000);
      expect(String(approval["title"])).toContain("Send message");
      expect(String(approval["detail"])).toContain("hello body");
      expect(String(approval["detail"])).toContain("Inbox: 1 message");
      expect(approval["risk"]).toBe("medium");
      expect(approval["scopes"]).toEqual(["once", "deny", "task", "project"]);

      rig.send({ cmd: "approve", approvalId: approval["approvalId"], decision: "deny" });
      const result2 = await waitForEventCount(rig.events, (e) => e["type"] === "result", 2, "approval result", 90_000);
      expect(result2["status"]).toBe("failed");
      expect(result2["approvalBlocked"]).toBe(true);

      rig.send({ cmd: "shutdown" });
      const exit = await rig.exit;
      expect(exit).toEqual({ code: 0, signal: null });
    },
    180_000,
  );
});

describe("harness-server (real subprocess via tsx, spawned server session 2 of 2)", () => {
  it.runIf(canRunServer)(
    "second chat in plan mode auto-denies approval with no approval event; shutdown exit 0",
    async () => {
      const cwd = makeTmp("hs-plan-proj-");
      const home = makeTmp("hs-plan-home-");
      const rig = spawnServer(cwd);

      rig.send({ cmd: "start", entry: approvalEntry, cwd, mode: "plan", home });
      const started = await waitForEvent(rig.events, (e) => e["type"] === "started", "started", 60_000);
      expect(String(started["sessionId"])).toMatch(UUID_RE);
      expect(started["mode"]).toBe("plan");

      rig.send({ cmd: "task", text: "send it" });
      const result = await waitForEvent(rig.events, (e) => e["type"] === "result", "plan result", 90_000);
      expect(result["status"]).toBe("failed");
      expect(result["approvalBlocked"]).toBe(true);
      expect(rig.events().filter((e) => e["type"] === "approval")).toHaveLength(0);
      expect(rig.text()).not.toContain(ESC);

      rig.send({ cmd: "shutdown" });
      const exit = await rig.exit;
      expect(exit).toEqual({ code: 0, signal: null });
    },
    180_000,
  );
});
