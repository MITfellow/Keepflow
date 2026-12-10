import { applyRenderOp, type Component } from "@agentstore/agent-ui";

/**
 * Pure S-UI derivation helpers for the Run Console (SDK M4).
 *
 * Raw run events arrive as unknown records (mock playback script in
 * mock mode; GET /v1/runs/:id/events polling in real mode). These
 * helpers tolerate the field-name variants a runtime host may emit
 * (snake_case wire names and camelCase) and never invent data: when a
 * field the S-UI needs (wake_at, signal name, step_path, budget cap,
 * child costs) is absent, the derived hint simply omits it and the UI
 * says so instead of fabricating a value.
 *
 * `ui.render` ops are folded through @agentstore/agent-ui's
 * applyRenderOp, so invalid agent components are dropped by the same
 * closed-catalogue validation that gates AgentUiRenderer.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, names: string[]): string | undefined {
  for (const name of names) {
    const value = record[name];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

function numberField(record: Record<string, unknown>, names: string[]): number | undefined {
  for (const name of names) {
    const value = record[name];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function boolField(record: Record<string, unknown>, names: string[]): boolean | undefined {
  for (const name of names) {
    const value = record[name];
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

/** Parse a wake timestamp: epoch ms, epoch s, or ISO string. */
function wakeTimeMs(record: Record<string, unknown>): number | undefined {
  const numeric = numberField(record, ["wake_at", "wakeAt", "wake_at_ms", "wakeAtMs", "eta_ms"]);
  if (numeric !== undefined) {
    // Seconds-since-epoch values are far below current ms epochs.
    return numeric < 100_000_000_000 ? Math.round(numeric * 1000) : Math.round(numeric);
  }
  const iso = stringField(record, ["wake_at", "wakeAt"]);
  if (iso) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

const WAIT_KINDS = ["sleeping", "waiting_input", "waiting_signal", "waiting_approval", "paused"] as const;
export type SuiWaitKind = (typeof WAIT_KINDS)[number];

function asWaitKind(value: string | undefined): SuiWaitKind | undefined {
  return WAIT_KINDS.includes(value as SuiWaitKind) ? (value as SuiWaitKind) : undefined;
}

export interface SuiChildCost {
  label: string;
  amountMinor: number;
}

export interface SuiHints {
  wakeAtMs?: number | undefined;
  waitKind?: SuiWaitKind | string | undefined;
  waitReason?: string | undefined;
  signalName?: string | undefined;
  canSendSignal?: boolean | undefined;
  paused: boolean;
  budgetCapMinor?: number | undefined;
  childCosts: SuiChildCost[];
  uiComponents: Component[];
}

function unwrapEvent(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const nested = raw["event"];
  return isRecord(nested) ? nested : raw;
}

/** Fold one ui.render-ish record's ops into the component list. */
function foldUiRender(record: Record<string, unknown>, current: Component[]): Component[] {
  const roots: Record<string, unknown>[] = [record];
  for (const key of ["params", "payload", "data", "result"]) {
    const nested = record[key];
    if (isRecord(nested)) roots.push(nested);
  }
  let components = current;
  for (const root of roots) {
    const opName = stringField(root, ["op", "render_op", "renderOp", "operation"]);
    const component = root["component"];
    if (opName === "replace" || opName === "append") {
      if (component !== undefined) components = applyRenderOp(components, { op: opName, component });
      continue;
    }
    if (opName === "update") {
      const id = stringField(root, ["id", "component_id", "componentId"]);
      const patch = root["patch"];
      if (id && isRecord(patch)) components = applyRenderOp(components, { op: "update", id, patch });
      continue;
    }
    const list = root["components"];
    if (Array.isArray(list)) {
      // A components list with no explicit op replaces the tree
      // (first component replaces, the rest append).
      list.forEach((entry, index) => {
        components = applyRenderOp(components, {
          op: index === 0 ? "replace" : "append",
          component: entry,
        });
      });
    }
  }
  return components;
}

/**
 * Derive S-UI hints (waiting state, wake time, signal, budget cap,
 * child costs, current agent-UI component tree) from raw events.
 * Last event wins for scalar hints; terminal/running statuses clear
 * waiting state.
 */
export function deriveSuiHints(rawEvents: readonly unknown[]): SuiHints {
  const hints: SuiHints = { paused: false, childCosts: [], uiComponents: [] };

  for (const raw of rawEvents) {
    const record = unwrapEvent(raw);
    if (!record) continue;
    const type = stringField(record, ["type", "kind"]) ?? "";
    const status = stringField(record, ["status", "state", "run_status", "runStatus"]);

    if (type === "ui.render" || type === "ui_render") {
      hints.uiComponents = foldUiRender(record, hints.uiComponents);
    }

    const wakeAt = wakeTimeMs(record);
    if (wakeAt !== undefined) hints.wakeAtMs = wakeAt;

    let waitKind =
      asWaitKind(stringField(record, ["wait_kind", "waiting_kind", "waitKind", "waitingKind"])) ??
      asWaitKind(status);
    if (!waitKind) {
      if (type.includes("sleep")) waitKind = "sleeping";
      else if (type.includes("waiting_input") || type.includes("input_requested")) waitKind = "waiting_input";
      else if (type.includes("waiting_signal") || type.includes("signal_wait")) waitKind = "waiting_signal";
      else if (type.includes("waiting_approval") || type === "approval.requested") waitKind = "waiting_approval";
      else if (type.includes("paused") || type === "run.paused") waitKind = "paused";
    }

    if (waitKind) {
      hints.waitKind = waitKind;
      const reason = stringField(record, ["wait_reason", "waitReason", "reason"]);
      if (reason) hints.waitReason = reason;
      if (waitKind === "sleeping" && wakeAt !== undefined) {
        // Sleeping with a derivable wake time is present in hints.wakeAtMs.
      }
    } else if (
      status === "running" ||
      status === "queued" ||
      status === "completed" ||
      status === "failed" ||
      status === "stopped" ||
      type === "run.completed" ||
      type === "run.failed" ||
      type === "run.stopped" ||
      type === "run.resumed"
    ) {
      hints.waitKind = undefined;
      hints.waitReason = undefined;
    }

    if (record["paused"] === true || waitKind === "paused") hints.paused = true;
    if (status === "running" || type === "run.resumed") hints.paused = false;

    const signal = stringField(record, ["signal_name", "signalName", "signal"]);
    if (signal && (waitKind === "waiting_signal" || signal !== status)) {
      hints.signalName = signal;
    }
    const canSignal = boolField(record, [
      "can_send_signal",
      "canSendSignal",
      "allow_manual_signal",
      "allowManualSignal",
    ]);
    if (canSignal !== undefined) hints.canSendSignal = canSignal;

    const cap = numberField(record, [
      "budget_cap_minor",
      "budgetCapMinor",
      "cap_minor",
      "spend_cap_minor",
      "spendCapMinor",
    ]);
    if (cap !== undefined && cap >= 0) hints.budgetCapMinor = Math.round(cap);

    const childCostsRaw = record["child_costs"] ?? record["childCosts"] ?? record["child_runs"];
    if (Array.isArray(childCostsRaw)) {
      for (const entry of childCostsRaw) {
        if (!isRecord(entry)) continue;
        const amount = numberField(entry, ["cost_minor", "costMinor", "amount_minor", "amountMinor"]);
        if (amount === undefined) continue;
        const label =
          stringField(entry, ["label", "run_id", "runId", "id", "child_run_id"]) ?? "Child run";
        hints.childCosts.push({ label, amountMinor: Math.round(amount) });
      }
    }
  }
  return hints;
}

/* ------------------------------------------------------------------ */
/* Step meta + tree                                                   */
/* ------------------------------------------------------------------ */

export interface SuiStepMeta {
  stepPath?: string | undefined;
  visibility?: "user" | "internal" | undefined;
}

/** stepId -> {stepPath, visibility} from raw step.started-style events. */
export function stepMetaFromEvents(rawEvents: readonly unknown[]): Map<string, SuiStepMeta> {
  const meta = new Map<string, SuiStepMeta>();
  for (const raw of rawEvents) {
    const record = unwrapEvent(raw);
    if (!record) continue;
    const stepId = stringField(record, ["stepId", "step_id", "id"]);
    if (!stepId) continue;
    const stepPath = stringField(record, ["step_path", "stepPath", "path"]);
    const visibilityRaw = stringField(record, ["visibility", "audience"]);
    const visibility =
      visibilityRaw === "internal" || visibilityRaw === "owner" || visibilityRaw === "hidden"
        ? ("internal" as const)
        : visibilityRaw === "user"
          ? ("user" as const)
          : undefined;
    if (!stepPath && !visibility) continue;
    const existing = meta.get(stepId) ?? {};
    meta.set(stepId, {
      stepPath: stepPath ?? existing.stepPath,
      visibility: visibility ?? existing.visibility,
    });
  }
  return meta;
}

export interface SuiStepInput {
  id: string;
  title: string;
  detail?: string | undefined;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  durationMs?: number | undefined;
  progress?: number | undefined;
  visibility: "user" | "internal";
  stepPath?: string | undefined;
  /** Redacted expandable detail lines (tool calls etc.). */
  details?: string[] | undefined;
}

export interface SuiStepNode extends SuiStepInput {
  children: SuiStepNode[];
}

function normalizedPath(stepPath: string | undefined): string | undefined {
  if (!stepPath) return undefined;
  const segments = stepPath.split(/[/.]/).filter(Boolean);
  return segments.length > 0 ? segments.join("/") : undefined;
}

/**
 * Nest steps by step_path: a step whose path is `a/b/c` becomes a
 * child of the step with path `a/b` when that parent step is present;
 * otherwise it is a root (its path is still shown by the UI via the
 * node itself). Steps without a path are roots, in input order.
 */
export function buildStepTree(steps: readonly SuiStepInput[]): SuiStepNode[] {
  const roots: SuiStepNode[] = [];
  const byPath = new Map<string, SuiStepNode>();
  for (const step of steps) {
    const node: SuiStepNode = { ...step, children: [] };
    const path = normalizedPath(step.stepPath);
    if (path) {
      const parentPath = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : undefined;
      const parent = parentPath ? byPath.get(parentPath) : undefined;
      if (parent) {
        parent.children.push(node);
        byPath.set(path, node);
        continue;
      }
      byPath.set(path, node);
    }
    roots.push(node);
  }
  return roots;
}

/**
 * Flatten visible nodes: internal nodes are dropped when
 * `showInternal` is false, but their visible children are promoted
 * into their place (never silently lose user-visible steps).
 */
export function flattenVisibleSteps(
  nodes: readonly SuiStepNode[],
  showInternal: boolean,
): SuiStepNode[] {
  const out: SuiStepNode[] = [];
  for (const node of nodes) {
    const visibleChildren = flattenVisibleSteps(node.children, showInternal);
    if (node.visibility === "internal" && !showInternal) {
      out.push(...visibleChildren);
    } else {
      out.push({ ...node, children: visibleChildren });
    }
  }
  return out;
}

export function countInternalSteps(steps: readonly SuiStepInput[]): number {
  return steps.filter((step) => step.visibility === "internal").length;
}

/** Per-step tool-call cost totals, for the budget child breakdown. */
export function toolCostsByStep(
  steps: readonly {
    title: string;
    toolCalls: readonly { costMinor?: number | undefined }[];
  }[],
): SuiChildCost[] {
  const out: SuiChildCost[] = [];
  for (const step of steps) {
    let total = 0;
    let seen = false;
    for (const call of step.toolCalls) {
      if (typeof call.costMinor === "number") {
        total += call.costMinor;
        seen = true;
      }
    }
    if (seen) out.push({ label: step.title, amountMinor: total });
  }
  return out;
}
