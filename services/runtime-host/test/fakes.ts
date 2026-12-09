/**
 * TEST DOUBLES ONLY — production defaults in src/adapters.ts deny or report
 * unavailable. Nothing in src/ imports this file. These fakes exist so the
 * coordinator's port wiring (not the ports' production behaviour) is tested.
 */
import {
  deepClone,
  type KernelDecision,
  type KernelEvaluateRequest,
  type KernelPolicy,
  type SandboxRunner,
  type SandboxRunRequest,
  type SandboxRunResult,
  type ToolCallRequest,
  type ToolCallResult,
  type ToolGateway,
} from "../src/ports.js";

/** Test-only kernel that allows everything. Production must use KernelPolicyAdapter(db). */
export class AllowAllKernelForTest implements KernelPolicy {
  async evaluate(_req: KernelEvaluateRequest): Promise<KernelDecision> {
    return { outcome: "allow", code: "granted_test", reasons: [] };
  }
}

export interface RecordedToolCall {
  toolId: string;
  args: unknown;
  idempotencyKey: string | null;
}

/**
 * Records every call (args as received server-side, after substitution) and
 * echoes args back in the result — deliberately, so tests can prove the
 * coordinator redacts secret values from agent-visible results.
 */
export class FakeToolGatewayForTest implements ToolGateway {
  readonly calls: RecordedToolCall[] = [];

  constructor(private readonly opts: { costMinor?: number } = {}) {}

  async call(req: ToolCallRequest): Promise<ToolCallResult> {
    this.calls.push({ toolId: req.toolId, args: deepClone(req.args), idempotencyKey: req.idempotencyKey });
    return {
      result: { ok: true, tool_id: req.toolId, args: deepClone(req.args) },
      costMinor: this.opts.costMinor ?? 0,
      provider: "fake-test-gateway",
    };
  }
}

/** Test-only sandbox fake. Production path is UnavailableSandboxRunner until the M3 WSL2 adapter. */
export class InMemorySandboxRunnerForTest implements SandboxRunner {
  readonly calls: SandboxRunRequest[] = [];

  async run(req: SandboxRunRequest): Promise<SandboxRunResult> {
    this.calls.push(deepClone(req));
    const task =
      req.input !== null && typeof req.input === "object" && "task" in (req.input as Record<string, unknown>)
        ? String((req.input as Record<string, unknown>)["task"] ?? "")
        : "";
    return {
      status: "completed",
      stdout: "",
      stderr: "",
      outputText: task === "" ? "fake sandbox output" : `fake sandbox ran: ${task}`,
      durationMs: 0,
      truncated: false,
    };
  }
}
