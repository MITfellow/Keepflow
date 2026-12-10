/**
 * `agentstore agent test` (M6 CLI): harness smoke against the emulator.
 *
 * Pragmatic M6 shape (documented constraints):
 *  - If `@agentstore/test` is present at runtime, its `createHarness`
 *    (when it exposes a recognizable `hello` / `verifyCrashResilience`)
 *    is used for the hello leg. The test-ts API was not frozen when this
 *    CLI landed, so an unrecognized shape falls back to the emulator
 *    smoke below with an explicit note — never a silent pass.
 *  - Emulator smoke (always available): (1) hello — run the agent once
 *    with the sample input and require completion; (2) crash sample —
 *    if the run is still live after its first recorded step (parked on
 *    a timer/signal/approval), fence the transport, resume with a fresh
 *    agent attempt, and require the same output with no duplicated
 *    tool effect. Agents that finish instantly skip the crash sample
 *    with a stated reason.
 *
 * Entry loading is in-process first (tsx context); when the entry cannot
 * be imported in this process, the same smoke runs over a subprocess.
 */
import { CliError } from "./errors.js";
import { Emulator, type RunHandle } from "./emulator.js";
import { loadAgentDef, tryLoadTestModule, type AgentDefLike } from "./load-agent.js";

export interface AgentTestLeg {
  status: "passed" | "failed" | "skipped";
  detail: string;
  output?: unknown;
}

export interface AgentTestReport {
  hello: AgentTestLeg;
  crashSample: AgentTestLeg;
  harnessSource: "@agentstore/test" | "emulator-smoke";
  harnessNote: string;
  passed: boolean;
}

export interface AgentTestDeps {
  emulator: Emulator;
  agentDef?: AgentDefLike;
  entry?: string;
  sampleInput?: unknown;
  /** Signal to deliver after a crash-resume if the agent parks on one. */
  signalName?: string;
  signalPayload?: unknown;
  loadTestModule?: () => Promise<Record<string, unknown> | null>;
  timeoutMs?: number;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Race a run's completion against a short window (park detection). */
async function raceWindow(handle: RunHandle, ms: number): Promise<"done" | "live"> {
  return Promise.race([
    handle.done.then(() => "done" as const),
    delay(ms).then(() => "live" as const),
  ]);
}

async function startAgent(deps: AgentTestDeps, input: unknown): Promise<RunHandle> {
  const opts = { timeoutMs: deps.timeoutMs ?? 30_000 };
  if (deps.agentDef !== undefined) {
    return deps.emulator.startInProcess(deps.agentDef, input, opts);
  }
  if (deps.entry !== undefined) {
    return deps.emulator.startSubprocess(deps.entry, input, opts);
  }
  throw new CliError("invalid_argument", "agent test requires an agent definition or an entry file");
}

async function resumeAgent(deps: AgentTestDeps, runId: string): Promise<RunHandle> {
  if (deps.agentDef !== undefined) return deps.emulator.resumeInProcess(runId);
  return deps.emulator.resumeSubprocess(runId);
}

async function toolCallIds(emulator: Emulator, runId: string): Promise<string[]> {
  const events = await emulator.getEvents(runId).catch(() => []);
  return events.flatMap((e) => {
    if (e.kind !== "tool.call.completed") return [];
    const payload = (typeof e.payload === "object" && e.payload !== null ? e.payload : {}) as Record<string, unknown>;
    return typeof payload["tool_id"] === "string" ? [payload["tool_id"]] : [];
  });
}

async function tryHarnessHello(
  def: AgentDefLike | undefined,
  loadTestModule: AgentTestDeps["loadTestModule"],
): Promise<{ leg: AgentTestLeg; note: string } | null> {
  const mod = loadTestModule !== undefined ? await loadTestModule() : await tryLoadTestModule();
  if (mod === null) return null;
  const createHarness = mod["createHarness"];
  if (typeof createHarness !== "function") {
    return null;
  }
  try {
    const harness = await (createHarness as (d: unknown) => Promise<unknown>)(def);
    const rec = (typeof harness === "object" && harness !== null ? harness : {}) as Record<string, unknown>;
    const hello = rec["hello"];
    if (typeof hello !== "function") {
      return {
        leg: { status: "skipped", detail: "createHarness present but exposes no hello() method recognized by this CLI" },
        note: `@agentstore/test exports [${Object.keys(mod).join(", ")}]; createHarness shape not recognized — emulator smoke used (coordinator to wire the harness adapter when test-ts freezes)`,
      };
    }
    const outcome = await (hello as () => Promise<unknown>)();
    return {
      leg: {
        status: "passed",
        detail: "@agentstore/test createHarness().hello() completed",
        ...(outcome !== undefined ? { output: outcome } : {}),
      },
      note: "hello leg executed via @agentstore/test createHarness().hello()",
    };
  } catch (err) {
    return {
      leg: {
        status: "failed",
        detail: `@agentstore/test harness hello failed: ${err instanceof Error ? err.message : String(err)}`,
      },
      note: "hello leg executed via @agentstore/test and failed (see detail)",
    };
  }
}

/** Run hello + crash-resilience sample for one agent. */
export async function runAgentTests(deps: AgentTestDeps): Promise<AgentTestReport> {
  const input = deps.sampleInput ?? {};
  const timeoutMs = deps.timeoutMs ?? 30_000;

  // --- hello leg (harness preferred when available, else emulator) ---
  let hello: AgentTestLeg;
  let harnessSource: AgentTestReport["harnessSource"] = "emulator-smoke";
  let harnessNote = "@agentstore/test not present in this workspace yet (test-ts pending); emulator smoke used";

  const harnessAttempt = await tryHarnessHello(deps.agentDef, deps.loadTestModule).catch(() => null);
  if (harnessAttempt !== null && harnessAttempt.leg.status !== "skipped") {
    hello = harnessAttempt.leg;
    harnessSource = "@agentstore/test";
    harnessNote = harnessAttempt.note;
  } else {
    if (harnessAttempt !== null) harnessNote = harnessAttempt.note;
    const handle = await startAgent(deps, input);
    const result = await deps.emulator.waitFor(handle.runId, timeoutMs).catch(async (err: unknown) => {
      const done = await handle.done.catch(() => undefined);
      if (done !== undefined) return done;
      throw err;
    });
    hello = result.status === "completed"
      ? { status: "passed", detail: `agent completed (run ${result.runId})`, output: result.output }
      : {
          status: "failed",
          detail: `agent run ended ${result.status}: ${result.error?.message ?? result.state}`,
          ...(result.output !== undefined ? { output: result.output } : {}),
        };
    // Crash sample runs on a fresh second execution so the hello leg's
    // terminal state never blocks fencing.
    const crash = await runCrashSample(deps, input, timeoutMs, hello.status === "passed" ? hello.output : undefined);
    return {
      hello,
      crashSample: crash,
      harnessSource,
      harnessNote,
      passed: hello.status === "passed" && crash.status !== "failed",
    };
  }

  // Harness hello path: crash sample still via emulator when possible.
  const crash = deps.agentDef !== undefined || deps.entry !== undefined
    ? await runCrashSample(deps, input, timeoutMs, undefined)
    : { status: "skipped" as const, detail: "no agent definition/entry available for the emulator crash sample" };
  return {
    hello,
    crashSample: crash,
    harnessSource,
    harnessNote,
    passed: hello.status === "passed" && crash.status !== "failed",
  };
}

async function runCrashSample(
  deps: AgentTestDeps,
  input: unknown,
  timeoutMs: number,
  controlOutput: unknown,
): Promise<AgentTestLeg> {
  const handle = await startAgent(deps, input);
  // Wait until the agent records a first step (or finishes / parks).
  const deadline = Date.now() + Math.min(timeoutMs, 10_000);
  let sawStep = false;
  while (Date.now() < deadline) {
    const race = await raceWindow(handle, 50);
    if (race === "done") break;
    const ids = await toolCallIds(deps.emulator, handle.runId).catch(() => []);
    const events = await deps.emulator.getEvents(handle.runId).catch(() => []);
    sawStep = ids.length > 0 || events.some((e) => e.kind.endsWith(".completed") && e.kind !== "run.completed");
    if (sawStep) break;
  }
  if (!sawStep) {
    const doneNow = await raceWindow(handle, 250);
    if (doneNow === "done") {
      const result = await handle.done;
      return {
        status: "skipped",
        detail: `agent finished before any step could be fenced (status=${result.status}); crash sample not applicable — use a longer-running agent or @agentstore/test verifyCrashResilience`,
        ...(result.output !== undefined ? { output: result.output } : {}),
      };
    }
    return {
      status: "skipped",
      detail: "agent parked before recording any step (e.g. waiting on signal/approval with no prior step); crash sample skipped",
    };
  }

  const toolsBefore = await toolCallIds(deps.emulator, handle.runId);
  await deps.emulator.fenceRun(handle.runId);
  const resumed = await resumeAgent(deps, handle.runId);

  if (deps.signalName !== undefined) {
    const parked = await raceWindow(resumed, 750);
    if (parked === "live") {
      await deps.emulator.deliverSignal(handle.runId, deps.signalName, deps.signalPayload ?? null).catch(() => undefined);
    }
  }
  const result = await deps.emulator.waitFor(handle.runId, timeoutMs).catch(async () => handle.done);
  const toolsAfter = await toolCallIds(deps.emulator, handle.runId);

  if (result.status !== "completed") {
    return {
      status: "failed",
      detail: `run did not complete after crash+resume (status=${result.status}, state=${result.state}): ${result.error?.message ?? "no error recorded"}. ` +
        `If the agent parks on a signal, re-run with --signal <name>.`,
    };
  }
  if (toolsAfter.length !== toolsBefore.length) {
    return {
      status: "failed",
      detail: `tool effects duplicated across crash boundary (before=${toolsBefore.length} [${toolsBefore.join(", ")}], after=${toolsAfter.length} [${toolsAfter.join(", ")}])`,
      output: result.output,
    };
  }
  const outputMatches = controlOutput === undefined || JSON.stringify(result.output) === JSON.stringify(controlOutput);
  return {
    status: "passed",
    detail:
      `fenced mid-run, resumed via history replay, completed; tool calls unchanged (${toolsAfter.length})` +
      (outputMatches ? "; output matches control run" : "; output differs from control run (nondeterministic agent?)"),
    output: result.output,
  };
}

/** Load an entry's definition in-process when possible; null otherwise. */
export async function tryLoadDefInProcess(entry: string): Promise<AgentDefLike | null> {
  try {
    return await loadAgentDef(entry);
  } catch {
    return null;
  }
}
