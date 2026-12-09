/**
 * Production-default adapters and the apps/api integration seam (M2).
 *
 * Honest defaults — no fake authority, no fake completions:
 *  - KernelPolicy: DenyByDefaultKernelPolicy unless constructed with a db
 *    via KernelPolicyAdapter (which wraps apps/api evaluateForWorkspace).
 *  - ToolGateway: UnavailableToolGateway unless ToolGatewayAdapter(db)
 *    wraps apps/api executeTool.
 *  - ModelGateway: UnavailableModelGateway unless a gateway is explicitly
 *    injected. DeterministicEchoModelGateway exists for tests/dev emulator
 *    ONLY and is never a default.
 *  - SandboxRunner: UnavailableSandboxRunner. The WSL2 adapter wrapping
 *    apps/api `runInWslSandbox(files, entrypointPath, task, wallSeconds)`
 *    is coordinator/M3 work (02 §9.4); per tasking there is deliberately no
 *    cross-package runtime coupling for the sandbox in this skeleton.
 *
 * apps/api dynamic-import seam: KernelPolicyAdapter / ToolGatewayAdapter
 * resolve the TypeScript sources under apps/api/src relative to this file
 * at call time and validate the exported function shapes before use. This
 * works under tsx/vitest (which execute TS sources); a built dist would need
 * the coordinator to repoint the candidates at compiled output — recorded
 * here rather than hidden. Any import/shape failure degrades to deny /
 * unavailable, never to allow. No apps/api code is imported statically.
 */
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ModelGatewayError,
  SandboxUnavailableError,
  ToolGatewayError,
  asRecord,
  isRecord,
  type KernelDecision,
  type KernelEvaluateRequest,
  type KernelPolicy,
  type ModelGateway,
  type ModelGenerateRequest,
  type ModelGenerateResult,
  type SandboxRunner,
  type SandboxRunRequest,
  type SandboxRunResult,
  type ToolCallRequest,
  type ToolCallResult,
  type ToolGateway,
} from "./ports.js";

// --------------------------------------------------------------- kernel default

/** Deny-by-default kernel used when no db-backed adapter was constructed. */
export class DenyByDefaultKernelPolicy implements KernelPolicy {
  async evaluate(_req: KernelEvaluateRequest): Promise<KernelDecision> {
    return {
      outcome: "deny",
      code: "policy_not_configured",
      reasons: ["No kernel policy is configured for this runtime host. Deny by default."],
    };
  }
}

// -------------------------------------------------------------- gateway defaults

export class UnavailableToolGateway implements ToolGateway {
  async call(_req: ToolCallRequest): Promise<ToolCallResult> {
    throw new ToolGatewayError("unavailable", "tool gateway is not configured for this runtime host", {
      retryable: true,
      subcode: "tool_gateway_not_configured",
    });
  }
}

export class UnavailableModelGateway implements ModelGateway {
  async generate(_req: ModelGenerateRequest): Promise<ModelGenerateResult> {
    throw new ModelGatewayError("model_failed", "model gateway is not configured for this runtime host", {
      retryable: false,
      subcode: "not_configured",
    });
  }
}

/**
 * Deterministic echo model gateway — TEST/DEV EMULATOR ONLY.
 * Never install as a production default: it fabricates completions by
 * design, labelled providerKind="deterministic-echo" so callers cannot
 * mistake it for a real provider.
 */
export class DeterministicEchoModelGateway implements ModelGateway {
  async generate(req: ModelGenerateRequest): Promise<ModelGenerateResult> {
    let text: string;
    if (typeof req.prompt === "string" && req.prompt !== "") {
      text = req.prompt;
    } else if (Array.isArray(req.messages)) {
      const last = req.messages[req.messages.length - 1];
      const rec = asRecord(last);
      const content = rec["content"];
      if (typeof content === "string") {
        text = content;
      } else if (Array.isArray(content)) {
        text = content
          .map((part) => (isRecord(part) && typeof part["text"] === "string" ? (part["text"] as string) : ""))
          .join("");
      } else {
        text = JSON.stringify(req.messages);
      }
    } else {
      text = req.prompt ?? "";
    }
    const content = `Echo: ${text}`;
    const tokens = Math.max(1, Math.ceil(content.length / 4));
    return {
      content,
      modelRef: req.model ?? "echo-test-model",
      providerKind: "deterministic-echo",
      costMinor: 0,
      usage: { input_tokens: tokens, output_tokens: tokens, total_tokens: tokens * 2 },
    };
  }
}

// --------------------------------------------------------------- sandbox default

/**
 * Honest M2 sandbox state: the port exists, execution does not.
 * Integration point (coordinator/M3): wrap apps/api
 * `runInWslSandbox({ files, entrypointPath, task, wallSeconds })`
 * (apps/api/src/runtime/sandbox.ts) behind SandboxRunner, preserving its
 * documented isolation properties; SandboxUnavailableError is already the
 * failure shape that runner throws when WSL2 is absent.
 */
export class UnavailableSandboxRunner implements SandboxRunner {
  async run(_req: SandboxRunRequest): Promise<SandboxRunResult> {
    throw new SandboxUnavailableError(
      "sandbox runner is not configured in this runtime-host build (WSL2 adapter wiring is M3)",
    );
  }
}

// ------------------------------------------------------------ dynamic import seam

type ModuleRecord = Record<string, unknown>;

async function loadAppsApiModule(candidates: readonly string[]): Promise<ModuleRecord | null> {
  for (const candidate of candidates) {
    try {
      const specifier = pathToFileURL(fileURLToPath(new URL(candidate, import.meta.url))).href;
      const mod = (await import(specifier)) as ModuleRecord;
      if (isRecord(mod)) return mod;
    } catch {
      // Try the next candidate (.js <-> .ts under tsx/vitest source execution).
    }
  }
  return null;
}

const KERNEL_SERVICE_CANDIDATES = [
  "../../../apps/api/src/kernel/service.js",
  "../../../apps/api/src/kernel/service.ts",
] as const;

const GATEWAY_SERVICE_CANDIDATES = [
  "../../../apps/api/src/gateway/service.js",
  "../../../apps/api/src/gateway/service.ts",
] as const;

function denyDecision(code: string, reason: string): KernelDecision {
  return { outcome: "deny", code, reasons: [reason] };
}

// ---------------------------------------------------------------- kernel adapter

/**
 * KernelPolicy over apps/api `evaluateForWorkspace(db, workspaceId, input,
 * agentSlug?)` (apps/api/src/kernel/service.ts). Workspace tenants only:
 * the platform kernel is workspace-scoped, so organization/local tenants
 * deny here rather than silently falling back (ADR-0010 no dual-read).
 * Fails closed (deny) on any import/shape/runtime failure.
 */
export class KernelPolicyAdapter implements KernelPolicy {
  private modulePromise: Promise<ModuleRecord | null> | null = null;

  constructor(
    private readonly db: unknown,
    private readonly opts: { actor?: string; importCandidates?: readonly string[] } = {},
  ) {}

  async evaluate(req: KernelEvaluateRequest): Promise<KernelDecision> {
    if (this.db === null || this.db === undefined) {
      return denyDecision("policy_not_configured", "kernel adapter constructed without a database");
    }
    if (req.tenant.tenantKind !== "workspace") {
      return denyDecision(
        "kernel_tenant_unsupported",
        `workspace kernel cannot evaluate ${req.tenant.tenantKind} tenants (no dual-read fallback)`,
      );
    }
    const mod = await this.loadModule();
    const evaluateForWorkspace = mod?.["evaluateForWorkspace"];
    if (typeof evaluateForWorkspace !== "function") {
      return denyDecision("policy_unavailable", "apps/api kernel service is unavailable to this host");
    }
    try {
      const result = (await evaluateForWorkspace(
        this.db,
        req.tenant.tenantId,
        {
          scope: req.scope,
          resourcePattern: req.resourcePattern,
          risk: req.risk,
          alwaysRequiresApproval: false,
          costMinor: req.costMinor,
          untrustedText: req.untrustedText,
        },
        // No agent-slug grant scoping in M2: ARP agent ids are not platform slugs.
        undefined,
      )) as unknown;
      if (result === null || result === undefined) {
        return denyDecision("workspace_not_found", "workspace not found");
      }
      const rec = asRecord(result);
      const outcome = rec["outcome"];
      if (outcome !== "allow" && outcome !== "deny" && outcome !== "needs_approval") {
        return denyDecision("policy_unavailable", "kernel returned an unrecognized decision shape");
      }
      const decision: KernelDecision = {
        outcome,
        code: typeof rec["code"] === "string" ? rec["code"] : outcome,
        reasons: Array.isArray(rec["reasons"])
          ? (rec["reasons"] as unknown[]).filter((r): r is string => typeof r === "string")
          : [],
      };
      if (typeof rec["matchedGrantId"] === "string") decision.matchedGrantId = rec["matchedGrantId"];
      return decision;
    } catch {
      return denyDecision("policy_unavailable", "kernel evaluation failed; denying by default");
    }
  }

  /**
   * Wrap apps/api `createApproval(db, input)` for callers that already hold
   * a platform runs.id. The coordinator does NOT call this in M2 (its
   * needs_approval outcome parks the step; binding kernel approvals to ARP
   * runs is coordinator/M3 integration). Returns null when the run is not
   * visible in the workspace or the module is unavailable.
   */
  async createApprovalForRun(input: {
    workspaceId: string;
    runId: string;
    actor?: string;
    title: string;
    preview: string;
    details: Record<string, unknown>;
    risk?: string;
    ttlMinutes?: number;
  }): Promise<{ approvalId: string } | null> {
    if (this.db === null || this.db === undefined) return null;
    const mod = await this.loadModule();
    const createApproval = mod?.["createApproval"];
    if (typeof createApproval !== "function") return null;
    try {
      const row = (await createApproval(this.db, {
        workspaceId: input.workspaceId,
        runId: input.runId,
        actor: input.actor ?? "runtime-host",
        title: input.title,
        preview: input.preview,
        details: input.details,
        risk: input.risk,
        ttlMinutes: input.ttlMinutes,
      })) as unknown;
      if (!isRecord(row) || typeof row["id"] !== "string") return null;
      return { approvalId: row["id"] };
    } catch {
      return null;
    }
  }

  private loadModule(): Promise<ModuleRecord | null> {
    this.modulePromise ??= loadAppsApiModule(this.opts.importCandidates ?? KERNEL_SERVICE_CANDIDATES);
    return this.modulePromise;
  }
}

// ----------------------------------------------------------------- tool adapter

/**
 * ToolGateway over apps/api `executeTool(db, input)`
 * (apps/api/src/gateway/service.ts). That gateway re-evaluates kernel policy
 * itself and executes stand-in tools with vault credentials server-side;
 * this adapter never sets riskTrusted or preApproved from agent input.
 * Workspace tenants only; non-object ARP args cannot be expressed in the
 * gateway's Record params and fail invalid_argument honestly.
 */
export class ToolGatewayAdapter implements ToolGateway {
  private modulePromise: Promise<ModuleRecord | null> | null = null;

  constructor(
    private readonly db: unknown,
    private readonly opts: { actor?: string; importCandidates?: readonly string[] } = {},
  ) {}

  async call(req: ToolCallRequest): Promise<ToolCallResult> {
    if (this.db === null || this.db === undefined) {
      throw new ToolGatewayError("unavailable", "tool gateway adapter constructed without a database", {
        retryable: false,
        subcode: "tool_gateway_not_configured",
      });
    }
    if (req.tenant.tenantKind !== "workspace") {
      throw new ToolGatewayError(
        "permission_denied",
        `apps/api tool gateway cannot serve ${req.tenant.tenantKind} tenants in M2`,
        { subcode: "tool_gateway_tenant_unsupported" },
      );
    }
    if (!isRecord(req.args)) {
      throw new ToolGatewayError("invalid_argument", "apps/api tool gateway requires object tool args", {
        subcode: "tool_args_not_object",
      });
    }
    const mod = await this.loadModule();
    const executeTool = mod?.["executeTool"];
    if (typeof executeTool !== "function") {
      throw new ToolGatewayError("unavailable", "apps/api tool gateway is unavailable to this host", {
        retryable: false,
        subcode: "tool_gateway_not_configured",
      });
    }
    let outcome: unknown;
    try {
      outcome = await executeTool(this.db, {
        workspaceId: req.tenant.tenantId,
        toolSlug: req.toolId,
        actor: this.opts.actor ?? "runtime-host",
        action: req.action ?? req.toolId,
        params: req.args,
        scope: req.scope,
        resourcePattern: req.resourcePattern,
        agentSlug: req.agentSlug,
      });
    } catch {
      throw new ToolGatewayError("unavailable", "tool gateway execution failed", {
        retryable: true,
        subcode: "tool_gateway_failed",
      });
    }
    const rec = asRecord(outcome);
    if (rec["outcome"] === "executed") {
      const result: ToolCallResult = { result: rec["result"] ?? null };
      if (typeof rec["provider"] === "string") result.provider = rec["provider"];
      return result;
    }
    if (rec["outcome"] === "needs_approval") {
      throw new ToolGatewayError("permission_denied", "tool call requires human approval", {
        subcode: "approval_required",
        details: {
          approval_id: typeof rec["approvalId"] === "string" ? rec["approvalId"] : null,
          kernel_code: typeof rec["code"] === "string" ? rec["code"] : null,
        },
      });
    }
    throw new ToolGatewayError("permission_denied", "tool call was denied by the gateway", {
      subcode: "tool_gateway_denied",
      details: {
        kernel_code: typeof rec["code"] === "string" ? rec["code"] : null,
        reasons: Array.isArray(rec["reasons"]) ? rec["reasons"] : [],
      },
    });
  }

  private loadModule(): Promise<ModuleRecord | null> {
    this.modulePromise ??= loadAppsApiModule(this.opts.importCandidates ?? GATEWAY_SERVICE_CANDIDATES);
    return this.modulePromise;
  }
}
