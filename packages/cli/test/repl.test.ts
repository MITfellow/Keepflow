/**
 * REPL + headless tests with injected fake streams and a fake session
 * factory (policy delegated to the production decideApprovalPolicy).
 */
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { main, type CliIO } from "../src/cli.js";
import {
  decideApprovalPolicy,
  sanitizeTerminal,
  type ApprovalRequestView,
  type HarnessMode,
  type HarnessRunResult,
  type HarnessSession,
  type SendTaskHandlers,
  type SessionFactory,
  type SessionStartOpts,
  type SessionTotals,
} from "../src/harness.js";
import { runRepl, writeTrust } from "../src/repl.js";

const ESC = String.fromCharCode(27);

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

interface FakeBehaviour {
  approval?: boolean;
  failOnDeny?: boolean;
  hang?: boolean;
}

class FakeSession implements HarnessSession {
  readonly entry: string;
  readonly cwd: string;
  private mode: HarnessMode;
  tasks: string[] = [];
  decisions: string[] = [];
  approvalCalls = 0;
  stopped = false;
  closed = false;
  private runs = 0;
  private steps = 0;
  private cost: number | undefined;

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
    return { runs: this.runs, steps: this.steps, ...(this.cost !== undefined ? { costMinor: this.cost } : {}) };
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  async steer(text: string, handlers?: SendTaskHandlers): Promise<HarnessRunResult> {
    return this.sendTask(text, handlers);
  }

  async sendTask(text: string, handlers: SendTaskHandlers = {}): Promise<HarnessRunResult> {
    this.tasks.push(text);
    if (handlers.onEvent !== undefined) {
      handlers.onEvent({
        kind: "step.begin.completed",
        stepPath: "greet",
        title: `greet ${ESC}[31mnow${ESC}[0m`,
        payload: { name: "greet" },
        raw: { kind: "step.begin.completed", step_path: "greet", payload: { name: "greet" } },
      });
    }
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
    let output: unknown = { greeting: "Hello world" };
    let approvalBlocked = false;
    if (this.behaviour.approval === true) {
      const approval: ApprovalRequestView = {
        approvalId: "ap-1",
        kind: "approval.request",
        summary: "Send message",
        detail: "prompt: Send message\npreview: hello body",
        risk: "medium",
        stepPath: "send",
        scopeKey: "prompt:Send message",
      };
      const policy = decideApprovalPolicy(this.mode, approval, {
        interactive: handlers.onApproval !== undefined,
        headless: handlers.headless === true,
      });
      let decision: "approved" | "denied" = "denied";
      if (policy.action === "approve") {
        decision = "approved";
        handlers.onNotice?.(`approval auto-approved: ${policy.reason}`);
      } else if (policy.action === "deny") {
        decision = "denied";
        handlers.onNotice?.(`approval denied: ${policy.reason}`);
      } else if (handlers.onApproval !== undefined) {
        this.approvalCalls += 1;
        const outcome = await handlers.onApproval(approval);
        decision = typeof outcome === "string" ? outcome : (outcome?.decision ?? "denied");
      }
      this.decisions.push(decision);
      approvalBlocked = decision === "denied";
      output = { decision };
    }
    this.runs += 1;
    this.steps += 2;
    this.cost = (this.cost ?? 0) + 5;
    if (approvalBlocked && this.behaviour.failOnDeny === true) {
      return {
        runId: "fake-run",
        status: "failed",
        error: { message: "approval denied" },
        steps: 2,
        costMinor: 5,
        approvalBlocked: true,
        stepsExceeded: false,
        approvals: [],
      };
    }
    return {
      runId: "fake-run",
      status: "completed",
      output,
      steps: 2,
      costMinor: 5,
      approvalBlocked: false,
      stepsExceeded: false,
      approvals: [],
    };
  }
}

function fakeFactory(
  collected: FakeSession[],
  behaviour: FakeBehaviour,
): SessionFactory {
  return (opts: SessionStartOpts): HarnessSession => {
    const session = new FakeSession(opts, behaviour);
    collected.push(session);
    return session;
  };
}

interface Rig {
  input: PassThrough;
  text: () => string;
  promise: Promise<number>;
  interrupt: EventEmitter;
}

function startRepl(opts: {
  cwd: string;
  entry: string;
  homeDir: string;
  sessions: FakeSession[];
  behaviour: FakeBehaviour;
}): Rig {
  const input = new PassThrough();
  const output = new PassThrough();
  let collected = "";
  output.on("data", (chunk: Buffer) => {
    collected += chunk.toString();
  });
  const interrupt = new EventEmitter();
  const promise = runRepl({
    stdin: input,
    stdout: output,
    isTTY: false,
    cwd: opts.cwd,
    entry: opts.entry,
    homeDir: opts.homeDir,
    env: {},
    nowIso: () => "2026-12-11T00:00:00.000Z",
    sessionFactory: fakeFactory(opts.sessions, opts.behaviour),
    interruptEmitter: interrupt as unknown as Parameters<typeof runRepl>[0]["interruptEmitter"],
  });
  return { input, text: () => collected, promise, interrupt };
}

async function waitForOutput(get: () => string, needle: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (get().includes(needle)) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for output containing ${JSON.stringify(needle)}; got: ${get().slice(-800)}`);
}

function trustedProject(): { cwd: string; entry: string; homeDir: string } {
  const cwd = makeTmp("repl-proj-");
  const entry = path.join(cwd, "agent.ts");
  writeFileSync(entry, "// fake entry\n", "utf8");
  writeTrust(cwd, { trusted: true, ts: "2026-12-11T00:00:00.000Z", approvals: [] });
  const homeDir = makeTmp("repl-home-");
  return { cwd, entry, homeDir };
}

describe("REPL scripted session", () => {
  it("sends a task, streams sanitized lines, switches mode, quits 0; history appended", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const rig = startRepl({ cwd, entry, homeDir, sessions, behaviour: {} });
    rig.input.write("hello task\n/mode plan\n/quit\n");
    const code = await rig.promise;
    expect(code).toBe(0);
    expect(rig.text()).toContain("greet now");
    expect(rig.text()).not.toContain(ESC);
    expect(rig.text()).toContain("mode: plan");
    expect(rig.text()).toContain("Hello world");
    expect(sessions[0]?.tasks).toEqual(["hello task"]);
    expect(sessions[0]?.getMode()).toBe("plan");
    const history = readFileSync(path.join(homeDir, "history"), "utf8");
    expect(history).toContain("hello task");
  }, 20_000);

  it("approval: empty line denies, y approves once; exact payload shown", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const rig = startRepl({ cwd, entry, homeDir, sessions, behaviour: { approval: true } });
    rig.input.write("do thing\n");
    await waitForOutput(rig.text, "approval required");
    expect(rig.text()).toContain("hello body");
    rig.input.write("\n");
    await waitForOutput(rig.text, "denied (empty answer");
    rig.input.write("/quit\n");
    expect(await rig.promise).toBe(0);
    expect(sessions[0]?.decisions).toEqual(["denied"]);
  }, 20_000);

  it("approval: y approves once", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const rig = startRepl({ cwd, entry, homeDir, sessions, behaviour: { approval: true } });
    rig.input.write("do thing\n");
    await waitForOutput(rig.text, "approval required");
    rig.input.write("y\n");
    await waitForOutput(rig.text, "approved once");
    await waitForOutput(rig.text, '"decision": "approved"');
    rig.input.write("/quit\n");
    expect(await rig.promise).toBe(0);
    expect(sessions[0]?.decisions).toEqual(["approved"]);
  }, 20_000);

  it("mode plan auto-denies without an approval prompt", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const rig = startRepl({ cwd, entry, homeDir, sessions, behaviour: { approval: true } });
    rig.input.write("/mode plan\ndo thing\n/quit\n");
    expect(await rig.promise).toBe(0);
    expect(rig.text()).toContain("plan mode");
    expect(rig.text()).not.toContain("approve? [y/n/t/p]");
    expect(sessions[0]?.approvalCalls).toBe(0);
    expect(sessions[0]?.decisions).toEqual(["denied"]);
  }, 20_000);

  it("Ctrl-C during a run stops it, then /quit exits 0", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const rig = startRepl({ cwd, entry, homeDir, sessions, behaviour: { hang: true } });
    rig.input.write("long task\n");
    await waitForOutput(rig.text, "greet now");
    rig.interrupt.emit("SIGINT");
    await waitForOutput(rig.text, "Ctrl-C: stopping run");
    rig.input.write("/quit\n");
    expect(await rig.promise).toBe(0);
    expect(sessions[0]?.stopped).toBe(true);
  }, 20_000);

  it("unknown slash errors with a hint; not-in-v1 commands are honest", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const rig = startRepl({ cwd, entry, homeDir, sessions, behaviour: {} });
    rig.input.write("/bogus\n/resume\n/quit\n");
    expect(await rig.promise).toBe(0);
    expect(rig.text()).toContain("unknown command /bogus");
    expect(rig.text()).toContain("/resume is not in harness v1");
  }, 20_000);
});

describe("REPL trust", () => {
  it("untrusted folder + answer n → restricted mode + persisted decision", async () => {
    const cwd = makeTmp("repl-untrusted-");
    const entry = path.join(cwd, "agent.ts");
    writeFileSync(entry, "// fake entry\n", "utf8");
    const homeDir = makeTmp("repl-home-");
    const sessions: FakeSession[] = [];
    const rig = startRepl({ cwd, entry, homeDir, sessions, behaviour: {} });
    rig.input.write("n\n/quit\n");
    expect(await rig.promise).toBe(0);
    expect(rig.text()).toContain("Trust this project? Agents here can read files in this folder");
    expect(rig.text()).toContain("restricted mode");
    expect(sessions[0]?.getMode()).toBe("restricted");
    const trustPath = path.join(cwd, ".agentstore", "trust.json");
    expect(existsSync(trustPath)).toBe(true);
    const trust = JSON.parse(readFileSync(trustPath, "utf8")) as { trusted: boolean };
    expect(trust.trusted).toBe(false);
  }, 20_000);
});

function captureIO(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, out, err };
}

describe("headless -p via main()", () => {
  it("text mode exits 0 on completion", async () => {
    const { cwd, entry } = trustedProject();
    const sessions: FakeSession[] = [];
    const { io, out } = captureIO();
    const code = await main(
      ["-p", "do it", "--agent", entry, "--output", "text"],
      io,
      { cwd, env: {}, isTTY: false, sessionFactory: fakeFactory(sessions, {}) },
    );
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("greet now");
    expect(sessions[0]?.tasks).toEqual(["do it"]);
  }, 20_000);

  it("approval-blocked exits 3", async () => {
    const { cwd, entry } = trustedProject();
    const sessions: FakeSession[] = [];
    const { io } = captureIO();
    const code = await main(
      ["-p", "do it", "--agent", entry],
      io,
      { cwd, env: {}, isTTY: false, sessionFactory: fakeFactory(sessions, { approval: true, failOnDeny: true }) },
    );
    expect(code).toBe(3);
  }, 20_000);

  it("--output json prints only the final result JSON with available fields", async () => {
    const { cwd, entry } = trustedProject();
    const sessions: FakeSession[] = [];
    const { io, out } = captureIO();
    const code = await main(
      ["-p", "do it", "--agent", entry, "--output", "json"],
      io,
      { cwd, env: {}, isTTY: false, sessionFactory: fakeFactory(sessions, {}) },
    );
    expect(code).toBe(0);
    const body = JSON.parse(out.join("\n")) as Record<string, unknown>;
    expect(body["status"]).toBe("completed");
    expect(typeof body["steps"]).toBe("number");
    expect(body["costMinor"]).toBe(5);
    expect(body["runId"]).toBe("fake-run");
    expect(body["output"]).toEqual({ greeting: "Hello world" });
  }, 20_000);

  it("usage errors exit 2 (missing task, bad --output)", async () => {
    const { cwd } = trustedProject();
    const a = captureIO();
    expect(await main(["-p"], a.io, { cwd, env: {}, isTTY: false })).toBe(2);
    const b = captureIO();
    expect(await main(["-p", "x", "--output", "yaml"], b.io, { cwd, env: {}, isTTY: false })).toBe(2);
  }, 20_000);

  it("no-args non-TTY prints a hint and exits 2", async () => {
    const { io, out } = captureIO();
    expect(await main([], io, { env: {}, isTTY: false })).toBe(2);
    expect(out.join("\n")).toContain("-p");
  }, 20_000);

  it("no-args with TTY deps enters the REPL (/quit exits 0)", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const input = new PassThrough();
    const output = new PassThrough();
    let collected = "";
    output.on("data", (c: Buffer) => { collected += c.toString(); });
    const { io } = captureIO();
    input.write("/quit\n");
    const code = await main([], io, {
      cwd,
      env: {},
      isTTY: true,
      stdin: input,
      stdoutStream: output,
      replHomeDir: homeDir,
      sessionFactory: fakeFactory(sessions, {}),
    });
    expect(code).toBe(0);
    expect(collected).toContain("bye");
    expect(input.writableEnded === false).toBe(true);
    input.end();
    mkdirSync(cwd, { recursive: true });
  }, 20_000);

  it("sanitizeTerminal is applied to streamed titles (fake ANSI stripped)", async () => {
    const { cwd, entry } = trustedProject();
    const sessions: FakeSession[] = [];
    const { io, out } = captureIO();
    await main(
      ["-p", "do it", "--agent", entry],
      io,
      { cwd, env: {}, isTTY: false, sessionFactory: fakeFactory(sessions, {}) },
    );
    expect(out.join("\n")).not.toContain(ESC);
    expect(out.join("\n")).toContain("greet now");
  }, 20_000);
});
