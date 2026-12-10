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
 *  - SandboxRunner: UnavailableSandboxRunner by default;
 *    WslSandboxRunner (M3) dynamically wraps apps/api `runInWslSandbox`
 *    behind the same port and fails closed with SandboxUnavailableError
 *    whenever WSL2/the module is unavailable — never a faked result.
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
  HostError,
  ModelGatewayError,
  SandboxUnavailableError,
  ToolGatewayError,
  asRecord,
  deepClone,
  isRecord,
  makeErrorBody,
  type AgentResolver,
  type ChildAgentRunner,
  type ChildRunRequest,
  type ChildRunResult,
  type KernelDecision,
  type KernelEvaluateRequest,
  type KernelPolicy,
  type ModelGateway,
  type ModelGenerateRequest,
  type ModelGenerateResult,
  type ResolvedAgent,
  type RevenueLedger,
  type RevenueSplitRecord,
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
 * Honest default sandbox state: the port exists, execution does not.
 * Production wiring injects WslSandboxRunner below (explicitly — like the
 * kernel/tool adapters, nothing here silently enables execution).
 */
export class UnavailableSandboxRunner implements SandboxRunner {
  async run(_req: SandboxRunRequest): Promise<SandboxRunResult> {
    throw new SandboxUnavailableError(
      "sandbox runner is not configured in this runtime-host build (inject WslSandboxRunner for WSL2 execution)",
    );
  }
}

const SANDBOX_SERVICE_CANDIDATES = [
  "../../../apps/api/src/runtime/sandbox.js",
  "../../../apps/api/src/runtime/sandbox.ts",
] as const;

/**
 * SandboxRunner over apps/api `runInWslSandbox({ files, entrypointPath,
 * task, wallSeconds })` (apps/api/src/runtime/sandbox.ts, ADR-0004 WSL2):
 * dropped privileges, mount/PID/network namespaces, scrubbed env, hard
 * wall-clock bound — all preserved by delegating execution wholesale.
 * Task text derivation: an object input's string `task` field wins; a
 * string input is the task; anything else is JSON-encoded. Fail-closed:
 * a missing module/function, an unrecognized result shape, or the
 * platform runner's own sandbox_unavailable all surface as THIS
 * package's SandboxUnavailableError — never a fabricated completion.
 */
export class WslSandboxRunner implements SandboxRunner {
  private modulePromise: Promise<ModuleRecord | null> | null = null;

  constructor(
    private readonly opts: {
      importCandidates?: readonly string[];
      defaultEntrypointPath?: string;
    } = {},
  ) {}

  private taskText(input: unknown): string {
    if (typeof input === "string") return input;
    if (isRecord(input) && typeof input["task"] === "string") return input["task"];
    return JSON.stringify(input ?? "");
  }

  async run(req: SandboxRunRequest): Promise<SandboxRunResult> {
    const mod = await this.loadModule();
    const runInWslSandbox = mod?.["runInWslSandbox"];
    if (typeof runInWslSandbox !== "function") {
      throw new SandboxUnavailableError("WSL sandbox runner is unavailable to this host (apps/api runtime module not found)");
    }
    const files = req.files ?? [];
    const entrypointPath =
      req.entrypointPath ??
      this.opts.defaultEntrypointPath ??
      files.find((f) => f.path.startsWith("entrypoint/"))?.path ??
      "entrypoint/main.js";
    let outcome: unknown;
    try {
      outcome = await runInWslSandbox({
        files,
        entrypointPath,
        task: this.taskText(req.input),
        wallSeconds: req.wallSeconds,
      });
    } catch (err) {
      // apps/api throws its own SandboxUnavailableError (code
      // "sandbox_unavailable") for WSL2 absence and unsafe paths; map by
      // code/name since class identity differs across the dynamic seam.
      const rec = err as { code?: unknown; name?: unknown; message?: unknown } | null;
      if (rec !== null && typeof rec === "object" && (rec.code === "sandbox_unavailable" || rec.name === "SandboxUnavailableError")) {
        throw new SandboxUnavailableError(typeof rec.message === "string" ? rec.message : "WSL sandbox is unavailable");
      }
      throw new SandboxUnavailableError("WSL sandbox execution failed; refusing to fabricate a result");
    }
    const rec = asRecord(outcome);
    const status = rec["status"];
    if (status !== "completed" && status !== "failed" && status !== "timeout") {
      throw new SandboxUnavailableError("WSL sandbox returned an unrecognized result shape");
    }
    return {
      status,
      stdout: typeof rec["stdout"] === "string" ? rec["stdout"] : "",
      stderr: typeof rec["stderr"] === "string" ? rec["stderr"] : "",
      outputText: typeof rec["outputText"] === "string" ? rec["outputText"] : "",
      durationMs: typeof rec["durationMs"] === "number" ? rec["durationMs"] : 0,
      truncated: rec["truncated"] === true,
    };
  }

  private loadModule(): Promise<ModuleRecord | null> {
    this.modulePromise ??= loadAppsApiModule(this.opts.importCandidates ?? SANDBOX_SERVICE_CANDIDATES);
    return this.modulePromise;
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

// ------------------------------------------------------------ children (M5)

/**
 * Honest default child runner: no child sessions execute until a runner
 * is explicitly injected (tests serve a real sdk-ts agent; production
 * wiring is coordinator M6+ sandbox work). Never fakes a completion.
 */
export class UnavailableChildRunner implements ChildAgentRunner {
  async run(_req: ChildRunRequest): Promise<ChildRunResult> {
    throw new HostError(
      makeErrorBody("unavailable", "child runner is not configured for this runtime host", {
        retryable: true,
        subcode: "child_runner_not_configured",
      }),
    );
  }
}

// ------------------------------------------------------------ agent resolver (M5)

/** In-memory AgentResolver for tests/dev fixtures. Keyed by agentId. */
export class InMemoryAgentResolver implements AgentResolver {
  private readonly entries = new Map<string, ResolvedAgent>();

  constructor(entries: ResolvedAgent[] = []) {
    for (const e of entries) this.register(e);
  }

  register(entry: ResolvedAgent): void {
    this.entries.set(entry.agentId, entry);
  }

  async resolve(agentId: string, exactVersion?: string, digest?: string): Promise<ResolvedAgent | null> {
    const entry = this.entries.get(agentId);
    if (entry === undefined) return null;
    if (exactVersion !== undefined && entry.exactVersion !== undefined && entry.exactVersion !== exactVersion) return null;
    if (digest !== undefined && entry.digest !== undefined && entry.digest !== digest) return null;
    return entry;
  }
}

const CATALOG_SERVICE_CANDIDATES = [
  "../../../apps/api/src/catalog/service.js",
  "../../../apps/api/src/catalog/service.ts",
] as const;

/**
 * AgentResolver over apps/api catalog `getAgentDetail(db, slug, version?)`
 * (apps/api/src/catalog/service.ts) via the same dynamic-import seam as the
 * kernel/tool adapters. Fail-closed: a missing module/db, an absent or
 * unpublished listing, or an unrecognized shape resolves null (not_found
 * at the call site). `composable` is only true when the detail/manifest
 * explicitly declares it — apps/api manifests declare no such flag today,
 * so catalog resolution fails closed to permission_denied until a
 * composable declaration exists (M6/finance). Execution itself is never
 * faked: the resolved runner is UnavailableChildRunner.
 */
export class CatalogAgentResolver implements AgentResolver {
  private modulePromise: Promise<ModuleRecord | null> | null = null;

  constructor(
    private readonly db: unknown,
    private readonly opts: { importCandidates?: readonly string[] } = {},
  ) {}

  async resolve(agentId: string, exactVersion?: string, digest?: string): Promise<ResolvedAgent | null> {
    if (this.db === null || this.db === undefined) return null;
    const mod = await this.loadModule();
    const getAgentDetail = mod?.["getAgentDetail"];
    if (typeof getAgentDetail !== "function") return null;
    let detail: unknown;
    try {
      detail = await getAgentDetail(this.db, agentId, exactVersion);
    } catch {
      return null;
    }
    if (detail === null || detail === undefined || !isRecord(detail)) return null;
    const manifest = isRecord(detail["manifest"]) ? (detail["manifest"] as Record<string, unknown>) : detail;
    const versions = Array.isArray(detail["versions"]) ? (detail["versions"] as unknown[]) : [];
    const current = versions.find((v) => isRecord(v) && v["current"] === true);
    const resolvedVersion =
      exactVersion ??
      (typeof detail["version"] === "string" ? (detail["version"] as string) : undefined) ??
      (isRecord(current) && typeof current["version"] === "string" ? (current["version"] as string) : undefined);
    const resolvedDigest =
      digest ??
      (typeof detail["digest"] === "string" ? (detail["digest"] as string) : undefined) ??
      (typeof detail["contentDigest"] === "string" ? (detail["contentDigest"] as string) : undefined) ??
      (typeof manifest["digest"] === "string" ? (manifest["digest"] as string) : undefined);
    void resolvedDigest;
    return {
      agentId,
      ...(resolvedVersion !== undefined ? { exactVersion: resolvedVersion } : {}),
      ...(resolvedDigest !== undefined ? { digest: resolvedDigest } : {}),
      composable: detail["composable"] === true || manifest["composable"] === true,
      ...(manifest["inputSchema"] !== undefined ? { inputSchema: manifest["inputSchema"] } : {}),
      runner: new UnavailableChildRunner(),
    };
  }

  private loadModule(): Promise<ModuleRecord | null> {
    this.modulePromise ??= loadAppsApiModule(this.opts.importCandidates ?? CATALOG_SERVICE_CANDIDATES);
    return this.modulePromise;
  }
}

// ------------------------------------------------------------ revenue hook (M5)

/**
 * In-memory revenue-split recorder (dev/test sink for the S-072 hook).
 * Records hook calls only — it never posts ledger entries or moves money.
 * Production settlement is an apps/api billing-ledger adapter (M6+).
 */
export class InMemoryRevenueRecorder implements RevenueLedger {
  readonly records: RevenueSplitRecord[] = [];

  async recordSplit(rec: RevenueSplitRecord): Promise<void> {
    this.records.push(deepClone(rec));
  }
}
