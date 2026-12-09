import { createHash, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  recordAudit,
} from "../audit.js";
import type { Db } from "../db/client.js";
import { toolConnections, tools } from "../db/schema.js";
import { createApproval, evaluateForWorkspace } from "../kernel/service.js";
import { runs } from "../db/schema.js";
import { assertPublicHttpsUrl } from "./egress.js";
import { redactSecrets, redactValues } from "./redact.js";
import { decryptSecret, encryptSecret } from "./vault.js";

/**
 * Tool gateway (M6): every tool call is policy-checked (kernel),
 * egress-guarded when it carries a URL, and executed by the stand-in
 * provider with vault-decrypted credentials that never leave the
 * server. Results are secret-redacted before returning/logging.
 */

export interface ToolOut {
  id: string;
  slug: string;
  name: string;
  type: string;
  tagline: string;
  description: string;
  scopes: string[];
  usedByCount: number;
  connectionState: "disconnected" | "connected" | "expired" | "revoked" | null;
}

export async function listTools(db: Db, workspaceId?: string): Promise<ToolOut[]> {
  const toolRows = await db.select().from(tools);
  const connRows = workspaceId
    ? await db.select().from(toolConnections).where(eq(toolConnections.workspaceId, workspaceId))
    : await db.select().from(toolConnections);
  const byTool = new Map<string, number>();
  for (const c of connRows) {
    if (c.state === "connected") byTool.set(c.toolId, (byTool.get(c.toolId) ?? 0) + 1);
  }
  const mine = new Map<string, string>();
  if (workspaceId) {
    for (const c of connRows) mine.set(c.toolId, c.state);
  }
  return toolRows
    .map((t) => ({
      id: t.id,
      slug: t.slug,
      name: t.name,
      type: t.type,
      tagline: t.tagline,
      description: t.description,
      scopes: (t.scopes as string[]) ?? [],
      usedByCount: byTool.get(t.id) ?? 0,
      connectionState: workspaceId
        ? ((mine.get(t.id) as ToolOut["connectionState"]) ?? "disconnected")
        : null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function getTool(db: Db, slug: string, workspaceId?: string): Promise<ToolOut | null> {
  const rows = await db.select().from(tools).where(eq(tools.slug, slug));
  const tool = rows[0];
  if (!tool) return null;
  const all = await listTools(db, workspaceId);
  return all.find((t) => t.id === tool.id) ?? null;
}

async function findTool(db: Db, slug: string) {
  const rows = await db.select().from(tools).where(eq(tools.slug, slug));
  return rows[0] ?? null;
}

export interface ConnectionOut {
  id: string;
  toolSlug: string;
  provider: string;
  state: string;
  scopes: string[];
}

export async function connectTool(
  db: Db,
  input: { workspaceId: string; toolSlug: string; actor: string },
): Promise<ConnectionOut | null> {
  const tool = await findTool(db, input.toolSlug);
  if (!tool) return null;

  const existing = await db
    .select()
    .from(toolConnections)
    .where(and(eq(toolConnections.workspaceId, input.workspaceId), eq(toolConnections.toolId, tool.id)));
  const token = `standin_${tool.slug}_${randomBytes(18).toString("hex")}`;
  const ciphertext = encryptSecret(token);
  const scopes = (tool.scopes as string[]) ?? [];

  let row: (typeof existing)[number] | null = existing[0] ?? null;
  if (row) {
    const updated = await db
      .update(toolConnections)
      .set({ state: "connected", vaultCiphertext: ciphertext, scopes, provider: "stand-in" })
      .where(eq(toolConnections.id, row.id))
      .returning();
    row = updated[0] ?? row;
  } else {
    const inserted = await db
      .insert(toolConnections)
      .values({
        workspaceId: input.workspaceId,
        toolId: tool.id,
        provider: "stand-in",
        state: "connected",
        scopes,
        vaultCiphertext: ciphertext,
      })
      .returning();
    row = inserted[0] ?? null;
  }
  if (!row) throw new Error("connection upsert returned nothing");

  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "tool.connected",
    target: "tool_connection",
    inputSummary: { toolSlug: tool.slug, provider: "stand-in" },
    result: "ok",
  });
  return { id: row.id, toolSlug: tool.slug, provider: row.provider, state: row.state, scopes };
}

export async function revokeTool(
  db: Db,
  input: { workspaceId: string; toolSlug: string; actor: string },
): Promise<boolean> {
  const tool = await findTool(db, input.toolSlug);
  if (!tool) return false;
  const rows = await db
    .select()
    .from(toolConnections)
    .where(and(eq(toolConnections.workspaceId, input.workspaceId), eq(toolConnections.toolId, tool.id)));
  const conn = rows[0];
  if (!conn) return false;
  await db
    .update(toolConnections)
    .set({ state: "revoked", vaultCiphertext: "" })
    .where(eq(toolConnections.id, conn.id));
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "tool.revoked",
    target: "tool_connection",
    inputSummary: { toolSlug: tool.slug },
    result: "ok",
  });
  return true;
}

export interface ExecuteInput {
  workspaceId: string;
  toolSlug: string;
  actor: string;
  action: string;
  params?: Record<string, unknown>;
  scope?: string;
  resourcePattern?: string;
  risk?: "low" | "medium" | "high";
  alwaysRequiresApproval?: boolean;
  untrustedText?: string;
  /** Internal: bind evaluation to one agent's grants (runtime sets this). */
  agentSlug?: string;
  /** Internal: caller risk/alwaysRequiresApproval come from a signed
   *  manifest (runtime executor), not the API client. Client-supplied
   *  values are otherwise ignored and risk is derived from the scope. */
  riskTrusted?: boolean;
  /** Internal only (never settable via API): a human already approved
   *  this exact call, so policy evaluation is satisfied. Egress and
   *  connection checks still run. Used by run resume (M7). */
  preApproved?: boolean;
  /** When set, approvals are recorded against this existing run
   *  instead of creating a synthetic tool run (runtime executor). */
  approvalRunId?: string;
}

export type ExecuteResult =
  | { outcome: "executed"; provider: string; action: string; result: unknown; tokenFingerprint: string }
  | { outcome: "needs_approval"; code: string; approvalId: string }
  | { outcome: "deny"; code: string; reasons: string[] };

/** Server-side risk derivation from scope shape (client claims ignored). */
function deriveRisk(scope: string): "low" | "medium" | "high" {
  if (scope.endsWith(".send") || scope.endsWith(".run") || scope.endsWith(".act")) return "high";
  if (scope.endsWith(".read")) return "low";
  return "medium";
}

/** Collect URL-shaped strings nested anywhere in params (depth ≤3). */
export function collectUrlStrings(value: unknown, depth = 0): string[] {
  if (depth > 3) return [];
  if (typeof value === "string") {
    return /^https?:\/\//i.test(value) ? [value] : [];
  }
  if (Array.isArray(value)) return value.flatMap((v) => collectUrlStrings(v, depth + 1));
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap((v) => collectUrlStrings(v, depth + 1));
  }
  return [];
}

function deepRedact(value: unknown, token: string, depth = 0): unknown {
  if (depth > 4) return value;
  if (typeof value === "string") return redactValues(value, [token]);
  if (Array.isArray(value)) return value.map((v) => deepRedact(v, token, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = deepRedact(v, token, depth + 1);
    return out;
  }
  return value;
}

export async function executeTool(db: Db, input: ExecuteInput): Promise<ExecuteResult> {
  const tool = await findTool(db, input.toolSlug);
  if (!tool) return { outcome: "deny", code: "tool_not_found", reasons: ["Tool is not registered."] };

  const connRows = await db
    .select()
    .from(toolConnections)
    .where(and(eq(toolConnections.workspaceId, input.workspaceId), eq(toolConnections.toolId, tool.id)));
  const conn = connRows[0];
  if (!conn || conn.state !== "connected" || !conn.vaultCiphertext) {
    return { outcome: "deny", code: "tool_not_connected", reasons: ["Tool is not connected in this workspace."] };
  }

  // Egress guard runs before policy/provider work — every URL-shaped
  // string anywhere in params, not just a top-level `url` field.
  for (const candidate of collectUrlStrings(input.params ?? {})) {
    await assertPublicHttpsUrl(candidate);
  }

  const scopes = (tool.scopes as string[]) ?? [];
  const scope = input.scope ?? scopes[0] ?? "tool.use";
  if (input.scope && scopes.length > 0 && !scopes.includes(scope)) {
    return {
      outcome: "deny",
      code: "scope_not_allowed",
      reasons: [`Scope ${scope} is not offered by ${tool.slug}. Offered: ${scopes.join(", ")}.`],
    };
  }
  const resourcePattern = input.resourcePattern ?? tool.slug;
  const derivedRisk = deriveRisk(scope);
  const risk: "low" | "medium" | "high" =
    input.riskTrusted && input.risk ? input.risk : derivedRisk;
  const alwaysRequiresApproval = input.riskTrusted
    ? input.alwaysRequiresApproval
    : risk === "high";

  if (!input.preApproved) {
    const decision = await evaluateForWorkspace(
      db,
      input.workspaceId,
      {
        scope,
        resourcePattern,
        risk,
        alwaysRequiresApproval,
        untrustedText: input.untrustedText,
      },
      input.agentSlug,
    );
    if (!decision) {
      return { outcome: "deny", code: "workspace_not_found", reasons: ["Workspace not found."] };
    }

    if (decision.outcome === "deny") {
    await recordAudit(db, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      action: "tool.execute_denied",
      target: "tool_call",
      inputSummary: { toolSlug: tool.slug, action: input.action, code: decision.code },
      result: "denied",
    });
    return { outcome: "deny", code: decision.code, reasons: decision.reasons };
  }

    if (decision.outcome === "needs_approval") {
      let approvalRunId = input.approvalRunId;
      if (!approvalRunId) {
        const [run] = await db
          .insert(runs)
          .values({
            workspaceId: input.workspaceId,
            task: `tool:${tool.slug}:${input.action}`,
            status: "waiting_approval",
          })
          .returning({ id: runs.id });
        if (!run) throw new Error("run insert failed");
        approvalRunId = run.id;
      }
      const approval = await createApproval(db, {
        workspaceId: input.workspaceId,
        runId: approvalRunId,
      actor: input.actor,
      title: `Approve: ${tool.name} ${input.action}`,
      preview: redactSecrets(`${tool.name} wants to run "${input.action}" (${scope} on ${resourcePattern}).`),
      details: { toolSlug: tool.slug, action: input.action, scope, resourcePattern, code: decision.code },
      risk,
    });
    if (!approval) throw new Error("approval insert failed");
    return { outcome: "needs_approval", code: decision.code, approvalId: approval.id };
    }
  }

  // Allowed (or pre-approved by a human decision): decrypt internally
  // (never returned), stand-in execution.
  const token = decryptSecret(conn.vaultCiphertext);
  const fingerprint = createHash("sha256").update(token).digest("hex").slice(0, 8);
  const echo: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input.params ?? {})) {
    echo[k] = deepRedact(v, token);
  }
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "tool.executed",
    target: "tool_call",
    inputSummary: { toolSlug: tool.slug, action: input.action, paramKeys: Object.keys(input.params ?? {}) },
    result: "ok",
  });
  return {
    outcome: "executed",
    provider: "stand-in",
    action: input.action,
    result: { echo, redacted: true },
    tokenFingerprint: fingerprint,
  };
}
