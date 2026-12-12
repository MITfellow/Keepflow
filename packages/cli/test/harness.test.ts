/**
 * Harness engine tests: terminal sanitisation, approval policy table,
 * entry resolution, and real-session integration over the emulator
 * subprocess fixtures (hello + approval agents).
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  createHarnessSession,
  decideApprovalPolicy,
  resolveHarnessEntry,
  sanitizeTerminal,
  type ApprovalRequestView,
} from "../src/harness.js";
import { resolveTsxCli } from "../src/load-agent.js";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

const here = path.dirname(fileURLToPath(import.meta.url));
const helloEntry = path.join(here, "fixtures", "hello-entry.ts");
const approvalEntry = path.join(here, "fixtures", "approval-entry.ts");
const approvalLowEntry = path.join(here, "fixtures", "approval-low-entry.ts");
const sleepyEntry = path.join(here, "fixtures", "sleepy-entry.ts");
const tsxCli = resolveTsxCli([path.join(here, "fixtures"), process.cwd()]);
const canSubprocess =
  tsxCli !== null &&
  existsSync(helloEntry) &&
  existsSync(approvalEntry) &&
  existsSync(approvalLowEntry) &&
  existsSync(sleepyEntry);

const tmpDirs: string[] = [];
const sessions: Array<{ close(): Promise<void> }> = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (sessions.length > 0) await (sessions.pop() as { close(): Promise<void> }).close().catch(() => undefined);
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

describe("sanitizeTerminal", () => {
  it("strips CSI colour/cursor sequences and keeps printable text", () => {
    expect(sanitizeTerminal(`${ESC}[31mred${ESC}[0m plain`)).toBe("red plain");
    expect(sanitizeTerminal(`${ESC}[2K${ESC}[1;1Hhi`)).toBe("hi");
    expect(sanitizeTerminal(`a${ESC}[?25lb`)).toBe("ab");
  });

  it("strips OSC (incl. OSC 52 clipboard) and unterminated OSC tail", () => {
    expect(sanitizeTerminal(`${ESC}]52;c;cGF5bG9hZA==${BEL}after`)).toBe("after");
    expect(sanitizeTerminal(`keep ${ESC}]8;;https://example.invalid`)).toBe("keep ");
  });

  it("strips DCS/APC string sequences", () => {
    expect(sanitizeTerminal(`${ESC}Pz${ESC}\\keep`)).toBe("keep");
    expect(sanitizeTerminal(`${ESC}_Gi=31${ESC}\\ok`)).toBe("ok");
  });

  it("strips bidi controls and C0/C1 except newline/tab; DEL stripped", () => {
    const bidi = String.fromCharCode(0x202e);
    const lrm = String.fromCharCode(0x200f);
    const isolate = String.fromCharCode(0x2066);
    expect(sanitizeTerminal(`a${bidi}b${lrm}c${isolate}d`)).toBe("abcd");
    const c0 = `x${String.fromCharCode(0)}y${String.fromCharCode(7)}z${String.fromCharCode(8)}w`;
    expect(sanitizeTerminal(c0)).toBe("xyzw");
    expect(sanitizeTerminal("line\n\ttabbed")).toBe("line\n\ttabbed");
    expect(sanitizeTerminal(`a${String.fromCharCode(0x7f)}b${String.fromCharCode(0x85)}c`)).toBe("abc");
  });

  it("leaves normal unicode text untouched", () => {
    const text = "héllo — ✓ 日本語 plain";
    expect(sanitizeTerminal(text)).toBe(text);
  });
});

function approval(partial: Partial<ApprovalRequestView> = {}): ApprovalRequestView {
  return {
    approvalId: "ap-1",
    kind: "approval.request",
    summary: "Send message",
    detail: "prompt: Send message",
    stepPath: "send",
    scopeKey: "prompt:Send message",
    ...partial,
  };
}

describe("decideApprovalPolicy (CLI-side policy v1)", () => {
  it("plan auto-denies without prompting; restricted denies as untrusted", () => {
    expect(decideApprovalPolicy("plan", approval(), { interactive: true }).action).toBe("deny");
    const restricted = decideApprovalPolicy("restricted", approval(), { interactive: true });
    expect(restricted.action).toBe("deny");
    expect(restricted.reason).toContain("untrusted");
  });

  it("ask prompts interactively and denies fail-closed headless", () => {
    expect(decideApprovalPolicy("ask", approval(), { interactive: true }).action).toBe("prompt");
    expect(decideApprovalPolicy("ask", approval(), { interactive: false }).action).toBe("deny");
  });

  it("edit prompts unless recorded risk is low/none; missing risk prompts (no invented risk)", () => {
    expect(decideApprovalPolicy("edit", approval({ risk: "low" }), { interactive: true }).action).toBe("approve");
    expect(decideApprovalPolicy("edit", approval({ risk: "none" }), { interactive: true }).action).toBe("approve");
    expect(decideApprovalPolicy("edit", approval({ risk: "medium" }), { interactive: true }).action).toBe("prompt");
    expect(decideApprovalPolicy("edit", approval(), { interactive: true }).action).toBe("prompt");
  });

  // D-03 intentional change: auto must never auto-approve from the
  // request's risk label — on the wire path that label is agent-authored.
  // (Previously: auto + non-high-risk auto-approved interactively.)
  it("auto never auto-approves from (agent-supplied) risk; prompts interactively", () => {
    expect(decideApprovalPolicy("auto", approval({ risk: "high" }), { interactive: true }).action).toBe("prompt");
    expect(decideApprovalPolicy("auto", approval({ risk: "low" }), { interactive: true }).action).toBe("prompt");
    expect(decideApprovalPolicy("auto", approval({ risk: "none" }), { interactive: true }).action).toBe("prompt");
    expect(decideApprovalPolicy("auto", approval(), { interactive: true }).action).toBe("prompt");
    expect(decideApprovalPolicy("auto", approval({ risk: "low" }), { interactive: false }).action).toBe("deny");
  });

  // D-03 intentional change: the headless `risk === "low"` auto-approve
  // branch is removed entirely — headless denies at the policy level in
  // every mode (a remembered scope in ask/edit/auto is applied by the
  // session before this policy's non-plan/restricted deny; see the
  // integration tests below).
  it("headless denies everything at policy level (no risk-based auto-approve)", () => {
    expect(decideApprovalPolicy("auto", approval({ risk: "low" }), { interactive: false, headless: true }).action).toBe("deny");
    expect(decideApprovalPolicy("auto", approval({ risk: "high" }), { interactive: false, headless: true }).action).toBe("deny");
    expect(decideApprovalPolicy("auto", approval(), { interactive: false, headless: true }).action).toBe("deny");
    expect(decideApprovalPolicy("edit", approval({ risk: "low" }), { interactive: false, headless: true }).action).toBe("deny");
    expect(decideApprovalPolicy("ask", approval({ risk: "low" }), { interactive: false, headless: true }).action).toBe("deny");
    expect(decideApprovalPolicy("plan", approval({ risk: "low" }), { interactive: false, headless: true }).action).toBe("deny");
  });
});

describe("resolveHarnessEntry", () => {
  it("prefers the first sorted flagship TS entry; explicit path wins; missing explicit is null", () => {
    const root = makeTmp("harness-entry-");
    const mk = (rel: string): string => {
      const p = path.join(root, rel);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, "// fixture\n", "utf8");
      return p;
    };
    const py = mk("agents/flagship/a-py/agent.py");
    const tsB = mk("agents/flagship/b-ts/src/agent.ts");
    const resolved = resolveHarnessEntry(undefined, root);
    expect(resolved.chosen).toBe(tsB);
    expect(resolved.candidates).toContain(py);
    expect(resolved.candidates).toContain(tsB);
    expect(resolveHarnessEntry(py, root).chosen).toBe(py);
    expect(resolveHarnessEntry(path.join(root, "nope.ts"), root).chosen).toBeNull();
  });
});

describe("real harness session (emulator subprocess)", () => {
  it.runIf(canSubprocess)("completes a hello task and reports totals", async () => {
    const cwd = makeTmp("harness-run-");
    const session = await createHarnessSession({ entry: helloEntry, cwd, mode: "ask" });
    sessions.push(session);
    const titles: string[] = [];
    const result = await session.sendTask("world", {
      onEvent: (e) => { if (e.title !== undefined) titles.push(e.title); },
    });
    expect(result.status).toBe("completed");
    expect(result.output).toEqual({ greeting: "Hello world", text: "world" });
    expect(titles.some((t) => t.includes("echo") || t.includes("step"))).toBe(true);
    const totals = session.totals();
    expect(totals.runs).toBe(1);
    expect(totals.steps).toBeGreaterThan(0);
  }, 60_000);

  it.runIf(canSubprocess)("surfaces the exact approval payload and honours deny (ask)", async () => {
    const cwd = makeTmp("harness-appr-");
    const session = await createHarnessSession({ entry: approvalEntry, cwd, mode: "ask" });
    sessions.push(session);
    const seen: ApprovalRequestView[] = [];
    const result = await session.sendTask("send it", {
      onApproval: async (ap) => {
        seen.push(ap);
        return "denied";
      },
    });
    // Denial throws inside the SDK (permission_denied), so the run fails
    // with the approval recorded as denied — the harness must surface
    // the exact payload before denying.
    expect(result.status).toBe("failed");
    expect(result.error?.message).toContain("approval was denied");
    expect(result.approvalBlocked).toBe(true);
    expect(result.approvals[0]?.decision).toBe("denied");
    expect(seen.length).toBe(1);
    const ap = seen[0] as ApprovalRequestView;
    expect(ap.summary).toContain("Send message");
    expect(ap.detail).toContain("hello body");
    expect(ap.detail).toContain("Inbox: 1 message");
    expect(ap.risk).toBe("medium");
  }, 60_000);

  it.runIf(canSubprocess)("plan mode auto-denies without invoking the approval callback", async () => {
    const cwd = makeTmp("harness-plan-");
    const session = await createHarnessSession({ entry: approvalEntry, cwd, mode: "plan" });
    sessions.push(session);
    let calls = 0;
    const result = await session.sendTask("send it", {
      onApproval: async () => {
        calls += 1;
        return "approved";
      },
    });
    expect(calls).toBe(0);
    expect(result.status).toBe("failed");
    expect(result.approvals[0]?.decision).toBe("denied");
  }, 60_000);

  // D-07: a remembered scope must never override plan mode. The
  // scopeKey below is the approval-entry's wire scopeKey
  // (`prompt:<prompt first line>`; the SDK sends prompt=title="Send
  // message" and no scopes array) — pinned by the ask-mode test above.
  it.runIf(canSubprocess)("plan mode denies even a remembered scope (D-07)", async () => {
    const cwd = makeTmp("harness-plan-remembered-");
    const session = await createHarnessSession({
      entry: approvalEntry,
      cwd,
      mode: "plan",
      rememberedScopes: ["prompt:Send message"],
    });
    sessions.push(session);
    let calls = 0;
    const result = await session.sendTask("send it", {
      onApproval: async () => {
        calls += 1;
        return "approved";
      },
    });
    expect(calls).toBe(0);
    expect(result.status).toBe("failed");
    expect(result.approvalBlocked).toBe(true);
    expect(result.approvals[0]?.decision).toBe("denied");
  }, 60_000);

  // D-07 counterpart: remembered scopes still work in ask mode (the
  // approval is auto-approved without invoking the callback).
  it.runIf(canSubprocess)("ask mode still honours a remembered scope without prompting (D-07)", async () => {
    const cwd = makeTmp("harness-ask-remembered-");
    const session = await createHarnessSession({
      entry: approvalEntry,
      cwd,
      mode: "ask",
      rememberedScopes: ["prompt:Send message"],
    });
    sessions.push(session);
    let calls = 0;
    const result = await session.sendTask("send it", {
      onApproval: async () => {
        calls += 1;
        return "denied";
      },
    });
    expect(calls).toBe(0);
    expect(result.status).toBe("completed");
    expect(result.approvalBlocked).toBe(false);
    expect(result.approvals[0]?.decision).toBe("approved");
    expect(result.approvals[0]?.basis).toContain("remembered scope");
    expect(result.output).toEqual({ decision: "approved" });
  }, 60_000);

  // D-03: headless auto must not approve because the agent labelled its
  // own request risk:"low" (approval-low-entry fixture). No approve
  // command is sent: the recorded decision is denied / approvalBlocked.
  it.runIf(canSubprocess)("headless auto denies a risk:low agent request (D-03)", async () => {
    const cwd = makeTmp("harness-headless-low-");
    const session = await createHarnessSession({ entry: approvalLowEntry, cwd, mode: "auto" });
    sessions.push(session);
    const result = await session.sendTask("send it", { headless: true });
    expect(result.status).toBe("failed");
    expect(result.approvalBlocked).toBe(true);
    expect(result.approvals[0]?.decision).toBe("denied");
  }, 60_000);

  it.runIf(canSubprocess)("max-steps stops the run and flags stepsExceeded", async () => {
    const cwd = makeTmp("harness-steps-");
    const session = await createHarnessSession({ entry: sleepyEntry, cwd, mode: "ask", pollIntervalMs: 20 });
    sessions.push(session);
    const result = await session.sendTask("world", { maxSteps: 1 });
    expect(result.stepsExceeded).toBe(true);
    expect(result.steps).toBeGreaterThanOrEqual(1);
  }, 60_000);
});
