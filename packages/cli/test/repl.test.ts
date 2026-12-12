/**
 * REPL + headless tests with injected fake streams and a fake session
 * factory (policy delegated to the production decideApprovalPolicy).
 */
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
import { resolveTsxCli } from "../src/load-agent.js";
import {
  canonicalProjectPath,
  readTrust,
  runRepl,
  trustFilePath,
  writeTrust,
} from "../src/repl.js";
import { getSession, listSessions } from "../src/session-store.js";

const hereDir = path.dirname(fileURLToPath(import.meta.url));
const writeEntry = path.join(hereDir, "fixtures", "write-entry.ts");
const canRunWriteEntry =
  resolveTsxCli([path.join(hereDir, "fixtures"), process.cwd()]) !== null && existsSync(writeEntry);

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
  persist?: boolean;
  env?: Record<string, string | undefined>;
  resume?: string;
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
    env: opts.env ?? {},
    ...(opts.persist !== undefined ? { persist: opts.persist } : {}),
    ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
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
  const homeDir = makeTmp("repl-home-");
  // D-04: trust now lives in the HOME store (<home>/trust/<key>.json),
  // keyed by the canonical project path — an in-repo trust.json would
  // be ignored (plantable by a cloned repo), so seed the home record.
  writeTrust(
    cwd,
    {
      projectPath: canonicalProjectPath(cwd),
      trusted: true,
      approvals: [],
      updatedAt: "2026-12-11T00:00:00.000Z",
    },
    {},
    homeDir,
  );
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
    rig.input.write("/bogus\n/compact\n/quit\n");
    expect(await rig.promise).toBe(0);
    expect(rig.text()).toContain("unknown command /bogus");
    expect(rig.text()).toContain("/compact is not in harness v1");
  }, 20_000);
});

describe("REPL trust", () => {
  it("untrusted folder + answer n → restricted mode + persisted decision (home store, D-04)", async () => {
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
    // D-04 relocation: the decision is persisted in the home trust
    // store, NOT in the project tree.
    const homeTrustPath = trustFilePath(cwd, {}, homeDir);
    expect(existsSync(homeTrustPath)).toBe(true);
    const trust = JSON.parse(readFileSync(homeTrustPath, "utf8")) as {
      projectPath: string;
      trusted: boolean;
      approvals: unknown[];
      updatedAt: string;
    };
    expect(trust.trusted).toBe(false);
    expect(trust.projectPath).toBe(canonicalProjectPath(cwd));
    expect(trust.approvals).toEqual([]);
    expect(trust.updatedAt).toBe("2026-12-11T00:00:00.000Z");
    expect(existsSync(path.join(cwd, ".agentstore", "trust.json"))).toBe(false);
    expect(readTrust(cwd, {}, homeDir)?.trusted).toBe(false);
  }, 20_000);

  it("planted in-repo trust.json is ignored: boot note + prompt still fire, approvals not loaded (D-04)", async () => {
    const cwd = makeTmp("repl-planted-");
    const entry = path.join(cwd, "agent.ts");
    writeFileSync(entry, "// fake entry\n", "utf8");
    // Attacker-planted record a cloned repo would ship: trusted:true
    // plus a pre-approved scope. Pre-D-04 this skipped the prompt and
    // auto-approved matching scopes.
    mkdirSync(path.join(cwd, ".agentstore"), { recursive: true });
    writeFileSync(
      path.join(cwd, ".agentstore", "trust.json"),
      JSON.stringify({ trusted: true, ts: "2026-12-11T00:00:00.000Z", approvals: ["prompt:Send message"] }),
      "utf8",
    );
    const homeDir = makeTmp("repl-home-");
    const sessions: FakeSession[] = [];
    const rig = startRepl({ cwd, entry, homeDir, sessions, behaviour: {} });
    rig.input.write("n\n/quit\n");
    expect(await rig.promise).toBe(0);
    expect(rig.text()).toContain(
      "Note: in-repo .agentstore/trust.json ignored (security) — trust is stored in your home folder; answer the prompt to trust this project.",
    );
    expect(rig.text()).toContain("Trust this project? Agents here can read files in this folder");
    expect(rig.text()).toContain("restricted mode");
    expect(sessions[0]?.getMode()).toBe("restricted");
    // The planted approvals were not loaded into the home record.
    const homeTrust = readTrust(cwd, {}, homeDir);
    expect(homeTrust?.trusted).toBe(false);
    expect(homeTrust?.approvals).toEqual([]);
  }, 20_000);

  it("second session in same cwd reads home trust without prompting; a different cwd is isolated (D-04)", async () => {
    const cwd = makeTmp("repl-trust2-");
    const entry = path.join(cwd, "agent.ts");
    writeFileSync(entry, "// fake entry\n", "utf8");
    const homeDir = makeTmp("repl-home-");

    const firstSessions: FakeSession[] = [];
    const first = startRepl({ cwd, entry, homeDir, sessions: firstSessions, behaviour: {} });
    first.input.write("y\n/quit\n");
    expect(await first.promise).toBe(0);
    expect(first.text()).toContain("Trust this project?");
    expect(readTrust(cwd, {}, homeDir)?.trusted).toBe(true);
    expect(existsSync(path.join(homeDir, "trust"))).toBe(true);

    const secondSessions: FakeSession[] = [];
    const second = startRepl({ cwd, entry, homeDir, sessions: secondSessions, behaviour: {} });
    second.input.write("/quit\n");
    expect(await second.promise).toBe(0);
    expect(second.text()).not.toContain("Trust this project?");
    expect(secondSessions[0]?.getMode()).toBe("ask");

    // Different project path, same home: no record yet → prompt fires.
    const otherCwd = makeTmp("repl-trust-other-");
    const otherEntry = path.join(otherCwd, "agent.ts");
    writeFileSync(otherEntry, "// fake entry\n", "utf8");
    const otherSessions: FakeSession[] = [];
    const other = startRepl({ cwd: otherCwd, entry: otherEntry, homeDir, sessions: otherSessions, behaviour: {} });
    other.input.write("n\n/quit\n");
    expect(await other.promise).toBe(0);
    expect(other.text()).toContain("Trust this project?");
    expect(readTrust(otherCwd, {}, homeDir)?.trusted).toBe(false);
    expect(readTrust(cwd, {}, homeDir)?.trusted).toBe(true);
  }, 20_000);
});

function captureIO(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, out, err };
}

describe("headless -p via main()", () => {
  it("text mode exits 0 on completion", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const { io, out } = captureIO();
    const code = await main(
      ["-p", "do it", "--agent", entry, "--output", "text"],
      io,
      { cwd, env: { AGENTSTORE_HOME: homeDir }, isTTY: false, sessionFactory: fakeFactory(sessions, {}) },
    );
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("greet now");
    expect(sessions[0]?.tasks).toEqual(["do it"]);
  }, 20_000);

  it("approval-blocked exits 3", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const { io } = captureIO();
    const code = await main(
      ["-p", "do it", "--agent", entry],
      io,
      { cwd, env: { AGENTSTORE_HOME: homeDir }, isTTY: false, sessionFactory: fakeFactory(sessions, { approval: true, failOnDeny: true }) },
    );
    expect(code).toBe(3);
  }, 20_000);

  it("--output json prints only the final result JSON with available fields", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const { io, out } = captureIO();
    const code = await main(
      ["-p", "do it", "--agent", entry, "--output", "json"],
      io,
      { cwd, env: { AGENTSTORE_HOME: homeDir }, isTTY: false, sessionFactory: fakeFactory(sessions, {}) },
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
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const { io, out } = captureIO();
    await main(
      ["-p", "do it", "--agent", entry],
      io,
      { cwd, env: { AGENTSTORE_HOME: homeDir }, isTTY: false, sessionFactory: fakeFactory(sessions, {}) },
    );
    expect(out.join("\n")).not.toContain(ESC);
    expect(out.join("\n")).toContain("greet now");
  }, 20_000);
});

describe("REPL session persistence (ADR-0019)", () => {
  it("boot creates a session file; a task persists user + assistant messages (read back)", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const rig = startRepl({ cwd, entry, homeDir, sessions, behaviour: {} });
    rig.input.write("persisted task\n/quit\n");
    expect(await rig.promise).toBe(0);
    expect(existsSync(path.join(homeDir, "sessions"))).toBe(true);
    const metas = await listSessions(homeDir, { projectPath: cwd });
    expect(metas).toHaveLength(1);
    const meta = metas[0] as { id: string; title: string };
    expect(rig.text()).toContain(`New session ${meta.id.slice(0, 8)}`);
    const loaded = await getSession(homeDir, meta.id);
    expect(loaded?.meta.title).toBe("persisted task");
    expect(loaded?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(loaded?.messages[0]?.body).toBe("persisted task");
    expect(loaded?.messages[1]?.body).toContain("Hello world");
    expect(loaded?.messages[1]?.runId).toBe("fake-run");
  }, 20_000);

  it("/new rotates to a fresh saved session; /threads and /rename work on it", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const rig = startRepl({ cwd, entry, homeDir, sessions, behaviour: {} });
    rig.input.write("alpha task\n/threads\n/rename renamed title\n/new\nsecond task\n/quit\n");
    expect(await rig.promise).toBe(0);
    expect(rig.text()).toContain("sessions (newest first");
    expect(rig.text()).toContain("alpha task");
    expect(rig.text()).toContain('renamed to "renamed title"');
    const metas = await listSessions(homeDir, { projectPath: cwd });
    expect(metas).toHaveLength(2);
    const byTitle = new Map(metas.map((m) => [m.title, m.id]));
    expect(byTitle.has("renamed title")).toBe(true);
    const second = await getSession(homeDir, byTitle.get("second task") as string);
    expect(second?.messages.map((m) => m.body)).toEqual(["second task", expect.stringContaining("Hello world")]);
    const first = await getSession(homeDir, byTitle.get("renamed title") as string);
    expect(first?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  }, 20_000);

  it("/resume <prefix> switches; the next task lands in the resumed session", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const rig = startRepl({ cwd, entry, homeDir, sessions, behaviour: {} });
    rig.input.write("task one\n");
    await waitForOutput(rig.text, "Hello world");
    const bootMatch = /New session ([0-9a-f]{8})/.exec(rig.text());
    expect(bootMatch).not.toBeNull();
    const firstPrefix = (bootMatch as RegExpExecArray)[1] as string;
    rig.input.write("/new\n");
    await waitForOutput(rig.text, "fresh run context");
    rig.input.write(`task two\n/resume ${firstPrefix}\ntask three\n/quit\n`);
    expect(await rig.promise).toBe(0);
    expect(rig.text()).toContain("— resumed");
    const metas = await listSessions(homeDir, { projectPath: cwd });
    expect(metas).toHaveLength(2);
    const resumed = metas.find((m) => m.id.startsWith(firstPrefix));
    expect(resumed).toBeDefined();
    const resumedSession = await getSession(homeDir, (resumed as { id: string }).id);
    const userBodies = (resumedSession?.messages ?? []).filter((m) => m.role === "user").map((m) => m.body);
    expect(userBodies).toEqual(["task one", "task three"]);
    const other = metas.find((m) => !m.id.startsWith(firstPrefix)) as { id: string };
    const otherSession = await getSession(homeDir, other.id);
    expect((otherSession?.messages ?? []).filter((m) => m.role === "user").map((m) => m.body)).toEqual(["task two"]);
  }, 20_000);

  it("--no-persist prints the boot notice once and creates no sessions dir", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const rig = startRepl({ cwd, entry, homeDir, sessions, behaviour: {}, persist: false });
    rig.input.write("hello task\n/threads\n/quit\n");
    expect(await rig.promise).toBe(0);
    const notice = "Persistence off (--no-persist): this session will not be saved.";
    expect(rig.text()).toContain(notice);
    expect(rig.text().split(notice)).toHaveLength(2); // exactly once
    expect(rig.text()).toContain("persistence off (--no-persist)");
    expect(existsSync(path.join(homeDir, "sessions"))).toBe(false);
    expect(sessions[0]?.tasks).toEqual(["hello task"]); // run still happened
  }, 20_000);

  it("approval denial persists a system message", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const rig = startRepl({ cwd, entry, homeDir, sessions, behaviour: { approval: true, failOnDeny: true } });
    rig.input.write("do thing\n");
    await waitForOutput(rig.text, "approval required");
    rig.input.write("n\n");
    await waitForOutput(rig.text, "run failed");
    rig.input.write("/quit\n");
    expect(await rig.promise).toBe(0);
    const metas = await listSessions(homeDir, { projectPath: cwd });
    expect(metas).toHaveLength(1);
    const loaded = await getSession(homeDir, (metas[0] as { id: string }).id);
    const systemBodies = (loaded?.messages ?? []).filter((m) => m.role === "system").map((m) => m.body);
    expect(systemBodies.length).toBeGreaterThan(0);
    expect(systemBodies.join("\n")).toContain("approval denied");
  }, 20_000);
});

describe("headless session persistence via main() (ADR-0019)", () => {
  it("json output gains sessionId; user + assistant persisted", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const { io, out } = captureIO();
    const code = await main(
      ["-p", "do it", "--agent", entry, "--output", "json"],
      io,
      { cwd, env: { AGENTSTORE_HOME: homeDir }, isTTY: false, sessionFactory: fakeFactory(sessions, {}) },
    );
    expect(code).toBe(0);
    const body = JSON.parse(out.join("\n")) as Record<string, unknown>;
    expect(typeof body["sessionId"]).toBe("string");
    const loaded = await getSession(homeDir, body["sessionId"] as string);
    expect(loaded?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(loaded?.messages[0]?.body).toBe("do it");
    expect(loaded?.messages[1]?.runId).toBe("fake-run");
  }, 20_000);

  it("--no-persist → sessionId null and no sessions dir created", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const { io, out } = captureIO();
    const code = await main(
      ["-p", "do it", "--agent", entry, "--output", "json", "--no-persist"],
      io,
      { cwd, env: { AGENTSTORE_HOME: homeDir }, isTTY: false, sessionFactory: fakeFactory(sessions, {}) },
    );
    expect(code).toBe(0);
    const body = JSON.parse(out.join("\n")) as Record<string, unknown>;
    expect(body["sessionId"]).toBeNull();
    expect(existsSync(path.join(homeDir, "sessions"))).toBe(false);
  }, 20_000);

  it("--resume <prefix> appends to the same session", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const first = captureIO();
    await main(
      ["-p", "first task", "--agent", entry, "--output", "json"],
      first.io,
      { cwd, env: { AGENTSTORE_HOME: homeDir }, isTTY: false, sessionFactory: fakeFactory(sessions, {}) },
    );
    const firstBody = JSON.parse(first.out.join("\n")) as Record<string, unknown>;
    const sessionId = firstBody["sessionId"] as string;
    const second = captureIO();
    const code = await main(
      ["-p", "second task", "--agent", entry, "--output", "json", "--resume", sessionId.slice(0, 8)],
      second.io,
      { cwd, env: { AGENTSTORE_HOME: homeDir }, isTTY: false, sessionFactory: fakeFactory(sessions, {}) },
    );
    expect(code).toBe(0);
    const secondBody = JSON.parse(second.out.join("\n")) as Record<string, unknown>;
    expect(secondBody["sessionId"]).toBe(sessionId);
    const loaded = await getSession(homeDir, sessionId);
    expect(loaded?.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect((loaded?.messages ?? []).filter((m) => m.role === "user").map((m) => m.body)).toEqual([
      "first task",
      "second task",
    ]);
  }, 20_000);

  it("--resume with an unknown prefix exits 2 and starts no run", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const { io, err } = captureIO();
    const code = await main(
      ["-p", "do it", "--agent", entry, "--resume", "deadbeef"],
      io,
      { cwd, env: { AGENTSTORE_HOME: homeDir }, isTTY: false, sessionFactory: fakeFactory(sessions, {}) },
    );
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("not found");
    expect(sessions).toHaveLength(0);
  }, 20_000);
});

describe("REPL file journal (real harness session + write-entry fixture)", () => {
  it.runIf(canRunWriteEntry)(
    "task writes files -> /changes lists them -> /undo restores the tree",
    async () => {
      const cwd = makeTmp("journal-repl-proj-");
      const homeDir = makeTmp("journal-repl-home-");
      writeFileSync(path.join(cwd, "existing.txt"), "before\n", "utf8");
      writeFileSync(path.join(cwd, "remove-me.txt"), "bye\n", "utf8");
      // D-04: seed the home trust store (in-repo trust.json is ignored).
      writeTrust(
        cwd,
        { trusted: true, approvals: [], updatedAt: "2026-12-11T00:00:00.000Z" },
        {},
        homeDir,
      );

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
        cwd,
        entry: writeEntry,
        homeDir,
        // The emulator spawns the agent subprocess with cwd = entry dir,
        // so the fixture is pointed at the tmp project explicitly.
        env: { AGENTSTORE_WRITE_DIR: cwd },
        nowIso: () => "2026-12-11T00:00:00.000Z",
        interruptEmitter: interrupt as unknown as Parameters<typeof runRepl>[0]["interruptEmitter"],
      });
      const text = (): string => collected;

      input.write("hello-x\n");
      await waitForOutput(text, '"ok": true', 60_000);
      expect(readFileSync(path.join(cwd, "changed.txt"), "utf8")).toBe("hello-x");
      expect(readFileSync(path.join(cwd, "existing.txt"), "utf8")).toBe("before\nhello-x\n");
      expect(existsSync(path.join(cwd, "remove-me.txt"))).toBe(false);

      input.write("/changes\n");
      await waitForOutput(text, "added changed.txt", 20_000);
      expect(text()).toContain("3 changes (protected files untouched: 0)");
      expect(text()).toContain("modified existing.txt");
      expect(text()).toContain("deleted remove-me.txt");

      input.write("/undo\n");
      await waitForOutput(text, "restored 2, deleted 1, conflicts 0", 20_000);

      input.write("/quit\n");
      expect(await promise).toBe(0);
      expect(readFileSync(path.join(cwd, "existing.txt"), "utf8")).toBe("before\n");
      expect(readFileSync(path.join(cwd, "remove-me.txt"), "utf8")).toBe("bye\n");
      expect(existsSync(path.join(cwd, "changed.txt"))).toBe(false);
    },
    90_000,
  );

  it("/changes and /undo are honest when no journaled run exists (fake session)", async () => {
    const { cwd, entry, homeDir } = trustedProject();
    const sessions: FakeSession[] = [];
    const rig = startRepl({ cwd, entry, homeDir, sessions, behaviour: {} });
    rig.input.write("/changes\n/undo\n/quit\n");
    expect(await rig.promise).toBe(0);
    expect(rig.text()).toContain("No journaled changes yet");
    expect(rig.text()).toContain("No journaled changes to undo yet");
  }, 20_000);
});
