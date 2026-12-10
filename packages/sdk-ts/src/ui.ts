/**
 * S-UI component builders (agent-ui.schema.json, closed catalogue S-082).
 *
 * Components are FLAT schema objects (`{type, id?, ...props}`), not
 * `{type, props}` envelopes: every catalogue variant is
 * `additionalProperties:false`, so a props wrapper would be rejected by
 * hosts/renderers. Builders validate required fields, enums and basic
 * types light-weight and throw `InvalidArgumentError` before any wire
 * call; secret-branded values throw `SecretExposureError` (ADR-0014).
 * Rendering itself (`ctx.ui.render/patch/remove`) lives in context.ts
 * because it owns the session.
 */
import { canonicalize } from "@agentstore/arp-spec";
import { assertNoSecret } from "./brands.js";
import { InvalidArgumentError } from "./errors.js";

export type UiComponentType =
  | "Markdown" | "CodeBlock" | "CodeDiff" | "Callout" | "CitationList"
  | "MetricCard" | "DataTable" | "Chart" | "KeyValueList" | "StatusBadge"
  | "StepTimeline" | "ProgressBar" | "ArtifactPreview" | "CostSummary"
  | "ActionRow" | "ApprovalCard" | "InlineForm";

export type UiScalar = string | number | boolean | null;

export interface UiComponentBase {
  id?: string;
  type: UiComponentType;
  [key: string]: unknown;
}

export interface MarkdownComponent extends UiComponentBase { type: "Markdown"; text: string }
export interface CodeBlockComponent extends UiComponentBase { type: "CodeBlock"; code: string; language?: string }
export interface CodeDiffComponent extends UiComponentBase { type: "CodeDiff"; diff: string; language?: string }
export interface CalloutComponent extends UiComponentBase { type: "Callout"; text: string; tone?: "info" | "success" | "warning" | "error" }
export interface CitationInput {
  label: string;
  url?: string;
  /** Provenance bindings (S-057): exactly the source record a citation traces to. */
  artifactId?: string;
  memoryKey?: string;
  namespace?: string;
  stepPath?: string;
  [key: string]: unknown;
}
export interface CitationListComponent extends UiComponentBase { type: "CitationList"; items: Array<{ label: string; url?: string; [key: string]: unknown }> }
export interface MetricCardComponent extends UiComponentBase { type: "MetricCard"; label: string; value: string | number; unit?: string }
export interface DataTableComponent extends UiComponentBase { type: "DataTable"; columns: string[]; rows: UiScalar[][] }
export interface ChartComponent extends UiComponentBase { type: "Chart"; chart_type: "bar" | "line" | "pie"; data: Record<string, unknown>; title?: string }
export interface KeyValueListComponent extends UiComponentBase { type: "KeyValueList"; items: Array<{ key: string; value: UiScalar }> }
export interface StatusBadgeComponent extends UiComponentBase { type: "StatusBadge"; label: string; tone?: "info" | "success" | "warning" | "error" | "neutral" }
export interface StepTimelineComponent extends UiComponentBase {
  type: "StepTimeline";
  steps: Array<{ label: string; status: "pending" | "running" | "completed" | "failed" | "cancelled"; detail?: string }>;
}
export interface ProgressBarComponent extends UiComponentBase { type: "ProgressBar"; value: number; label?: string }
export interface ArtifactPreviewComponent extends UiComponentBase { type: "ArtifactPreview"; artifact_id: string; media_type?: string; name?: string }
export interface CostSummaryComponent extends UiComponentBase { type: "CostSummary"; amount_minor: number; currency: string; label?: string }
export interface ActionRowComponent extends UiComponentBase { type: "ActionRow"; actions: Array<{ id: string; label: string; style?: "primary" | "secondary" | "danger" }> }
export interface ApprovalCardComponent extends UiComponentBase { type: "ApprovalCard"; approval_id: string; prompt: string; scopes?: string[] }
export interface InlineFormComponent extends UiComponentBase {
  type: "InlineForm";
  form_id: string;
  fields: Array<{ name: string; label: string; type: "text" | "number" | "boolean" | "textarea"; required?: boolean }>;
}

export type UiComponent =
  | MarkdownComponent | CodeBlockComponent | CodeDiffComponent | CalloutComponent
  | CitationListComponent | MetricCardComponent | DataTableComponent | ChartComponent
  | KeyValueListComponent | StatusBadgeComponent | StepTimelineComponent
  | ProgressBarComponent | ArtifactPreviewComponent | CostSummaryComponent
  | ActionRowComponent | ApprovalCardComponent | InlineFormComponent;

/** Allowed wire fields per component type (agent-ui.schema.json, additionalProperties:false). */
export const COMPONENT_FIELDS: Record<UiComponentType, readonly string[]> = {
  Markdown: ["id", "type", "text"],
  CodeBlock: ["id", "type", "code", "language"],
  CodeDiff: ["id", "type", "diff", "language"],
  Callout: ["id", "type", "text", "tone"],
  CitationList: ["id", "type", "items"],
  MetricCard: ["id", "type", "label", "value", "unit"],
  DataTable: ["id", "type", "columns", "rows"],
  Chart: ["id", "type", "chart_type", "data", "title"],
  KeyValueList: ["id", "type", "items"],
  StatusBadge: ["id", "type", "label", "tone"],
  StepTimeline: ["id", "type", "steps"],
  ProgressBar: ["id", "type", "value", "label"],
  ArtifactPreview: ["id", "type", "artifact_id", "media_type", "name"],
  CostSummary: ["id", "type", "amount_minor", "currency", "label"],
  ActionRow: ["id", "type", "actions"],
  ApprovalCard: ["id", "type", "approval_id", "prompt", "scopes"],
  InlineForm: ["id", "type", "form_id", "fields"],
};

export const ALL_COMPONENT_FIELDS: readonly string[] = [
  ...new Set(Object.values(COMPONENT_FIELDS).flat()),
];

const REQUIRED_FIELDS: Record<UiComponentType, readonly string[]> = {
  Markdown: ["text"],
  CodeBlock: ["code"],
  CodeDiff: ["diff"],
  Callout: ["text"],
  CitationList: ["items"],
  MetricCard: ["label", "value"],
  DataTable: ["columns", "rows"],
  Chart: ["chart_type", "data"],
  KeyValueList: ["items"],
  StatusBadge: ["label"],
  StepTimeline: ["steps"],
  ProgressBar: ["value"],
  ArtifactPreview: ["artifact_id"],
  CostSummary: ["amount_minor", "currency"],
  ActionRow: ["actions"],
  ApprovalCard: ["approval_id", "prompt"],
  InlineForm: ["form_id", "fields"],
};

function invalid(message: string): InvalidArgumentError {
  return new InvalidArgumentError(message, { subcode: "validation_failed" });
}

function reqString(value: unknown, what: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value === "")) {
    throw invalid(`ui builder: ${what} must be a ${allowEmpty ? "" : "non-empty "}string`);
  }
  return value;
}

function optString(value: unknown, what: string): string | undefined {
  if (value === undefined) return undefined;
  return reqString(value, what, true);
}

function reqEnum<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw invalid(`ui builder: ${what} must be one of ${allowed.join("|")}`);
  }
  return value as T;
}

function assertJsonObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid(`ui builder: ${what} must be an object`);
  }
  try {
    canonicalize(value);
  } catch {
    throw invalid(`ui builder: ${what} is not JSON-serializable`);
  }
  return value as Record<string, unknown>;
}

function withId<T extends UiComponentBase>(component: T, id: string | undefined): T {
  if (id !== undefined) component.id = reqString(id, "id");
  return component;
}

interface IdOpt { id?: string }

// ------------------------------------------------------------ builders

export function markdown(text: string, opts?: IdOpt): MarkdownComponent {
  assertNoSecret(text, "ui.markdown");
  return withId({ type: "Markdown", text: reqString(text, "text", true) } as MarkdownComponent, opts?.id);
}

export function codeBlock(code: string, opts?: { language?: string; id?: string }): CodeBlockComponent {
  assertNoSecret(code, "ui.codeBlock");
  const language = optString(opts?.language, "language");
  return withId({ type: "CodeBlock", code: reqString(code, "code", true), ...(language !== undefined ? { language } : {}) } as CodeBlockComponent, opts?.id);
}

export function codeDiff(diff: string, opts?: { language?: string; id?: string }): CodeDiffComponent {
  assertNoSecret(diff, "ui.codeDiff");
  const language = optString(opts?.language, "language");
  return withId({ type: "CodeDiff", diff: reqString(diff, "diff", true), ...(language !== undefined ? { language } : {}) } as CodeDiffComponent, opts?.id);
}

export function callout(text: string, opts?: { tone?: "info" | "success" | "warning" | "error"; id?: string }): CalloutComponent {
  assertNoSecret(text, "ui.callout");
  const tone = opts?.tone !== undefined ? reqEnum(opts.tone, ["info", "success", "warning", "error"], "tone") : undefined;
  return withId({ type: "Callout", text: reqString(text, "text", true), ...(tone !== undefined ? { tone } : {}) } as CalloutComponent, opts?.id);
}

export function citationList(items: CitationInput[], opts?: IdOpt): CitationListComponent {
  assertNoSecret(items, "ui.citationList");
  if (!Array.isArray(items) || items.length === 0) throw invalid("ui builder: citationList items must be a non-empty array");
  const mapped = items.map((item, i) => {
    if (typeof item !== "object" || item === null) throw invalid(`ui builder: citationList items[${i}] must be an object`);
    const label = reqString(item.label, `items[${i}].label`);
    const out: Record<string, unknown> = { label };
    if (item.url !== undefined) out["url"] = reqString(item.url, `items[${i}].url`);
    // Provenance bindings (S-057): artifactId/memoryKey/stepPath (+ namespace).
    if (item.artifactId !== undefined) out["artifact_id"] = reqString(item.artifactId, `items[${i}].artifactId`);
    if (item.memoryKey !== undefined) out["memory_key"] = reqString(item.memoryKey, `items[${i}].memoryKey`);
    if (item.namespace !== undefined) out["namespace"] = reqString(item.namespace, `items[${i}].namespace`);
    if (item.stepPath !== undefined) out["step_path"] = reqString(item.stepPath, `items[${i}].stepPath`);
    for (const [k, v] of Object.entries(item)) {
      if (["label", "url", "artifactId", "memoryKey", "namespace", "stepPath"].includes(k)) continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
    }
    return out as { label: string; url?: string; [key: string]: unknown };
  });
  return withId({ type: "CitationList", items: mapped } as CitationListComponent, opts?.id);
}

export function metricCard(label: string, value: string | number, opts?: { unit?: string; id?: string }): MetricCardComponent {
  assertNoSecret([label, value], "ui.metricCard");
  if (typeof value !== "string" && typeof value !== "number") throw invalid("ui builder: metricCard value must be a string or number");
  const unit = optString(opts?.unit, "unit");
  return withId({ type: "MetricCard", label: reqString(label, "label"), value, ...(unit !== undefined ? { unit } : {}) } as MetricCardComponent, opts?.id);
}

export function dataTable(columns: string[], rows: Array<Array<UiScalar>>, opts?: IdOpt): DataTableComponent {
  assertNoSecret([columns, rows], "ui.dataTable");
  if (!Array.isArray(columns) || columns.length === 0) throw invalid("ui builder: dataTable columns must be a non-empty array");
  columns.forEach((c, i) => reqString(c, `columns[${i}]`, true));
  if (!Array.isArray(rows)) throw invalid("ui builder: dataTable rows must be an array");
  rows.forEach((row, i) => {
    if (!Array.isArray(row)) throw invalid(`ui builder: dataTable rows[${i}] must be an array`);
    row.forEach((cell, j) => {
      if (cell !== null && typeof cell !== "string" && typeof cell !== "number" && typeof cell !== "boolean") {
        throw invalid(`ui builder: dataTable rows[${i}][${j}] must be string|number|boolean|null`);
      }
    });
  });
  return withId({ type: "DataTable", columns: [...columns], rows: rows.map((r) => [...r]) } as DataTableComponent, opts?.id);
}

export function chart(chartType: "bar" | "line" | "pie", data: Record<string, unknown>, opts?: { title?: string; id?: string }): ChartComponent {
  assertNoSecret(data, "ui.chart");
  const kind = reqEnum(chartType, ["bar", "line", "pie"], "chartType");
  const title = optString(opts?.title, "title");
  return withId({ type: "Chart", chart_type: kind, data: assertJsonObject(data, "chart data"), ...(title !== undefined ? { title } : {}) } as ChartComponent, opts?.id);
}

export function keyValueList(items: Array<{ key: string; value: UiScalar }> | Record<string, UiScalar>, opts?: IdOpt): KeyValueListComponent {
  assertNoSecret(items, "ui.keyValueList");
  const pairs: Array<{ key: string; value: UiScalar }> = Array.isArray(items)
    ? items.map((item, i) => {
        if (typeof item !== "object" || item === null) throw invalid(`ui builder: keyValueList items[${i}] must be an object`);
        return { key: reqString(item.key, `items[${i}].key`), value: item.value };
      })
    : Object.entries(items as Record<string, UiScalar>).map(([key, value]) => ({ key, value }));
  if (pairs.length === 0) throw invalid("ui builder: keyValueList items must be non-empty");
  pairs.forEach((p, i) => {
    if (p.value !== null && typeof p.value !== "string" && typeof p.value !== "number" && typeof p.value !== "boolean") {
      throw invalid(`ui builder: keyValueList items[${i}].value must be string|number|boolean|null`);
    }
  });
  return withId({ type: "KeyValueList", items: pairs } as KeyValueListComponent, opts?.id);
}

export function statusBadge(label: string, opts?: { tone?: "info" | "success" | "warning" | "error" | "neutral"; id?: string }): StatusBadgeComponent {
  assertNoSecret(label, "ui.statusBadge");
  const tone = opts?.tone !== undefined ? reqEnum(opts.tone, ["info", "success", "warning", "error", "neutral"], "tone") : undefined;
  return withId({ type: "StatusBadge", label: reqString(label, "label"), ...(tone !== undefined ? { tone } : {}) } as StatusBadgeComponent, opts?.id);
}

export function stepTimeline(steps: Array<{ label: string; status: "pending" | "running" | "completed" | "failed" | "cancelled"; detail?: string }>, opts?: IdOpt): StepTimelineComponent {
  assertNoSecret(steps, "ui.stepTimeline");
  if (!Array.isArray(steps) || steps.length === 0) throw invalid("ui builder: stepTimeline steps must be a non-empty array");
  const mapped = steps.map((s, i) => {
    if (typeof s !== "object" || s === null) throw invalid(`ui builder: stepTimeline steps[${i}] must be an object`);
    const detail = s.detail !== undefined ? reqString(s.detail, `steps[${i}].detail`, true) : undefined;
    return {
      label: reqString(s.label, `steps[${i}].label`),
      status: reqEnum(s.status, ["pending", "running", "completed", "failed", "cancelled"], `steps[${i}].status`),
      ...(detail !== undefined ? { detail } : {}),
    };
  });
  return withId({ type: "StepTimeline", steps: mapped } as StepTimelineComponent, opts?.id);
}

export function progressBar(value: number, opts?: { label?: string; id?: string }): ProgressBarComponent {
  assertNoSecret(value, "ui.progressBar");
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
    throw invalid("ui builder: progressBar value must be a number in [0,100]");
  }
  const label = optString(opts?.label, "label");
  return withId({ type: "ProgressBar", value, ...(label !== undefined ? { label } : {}) } as ProgressBarComponent, opts?.id);
}

export type ArtifactPreviewInput =
  | string
  | { $artifact: string; sha256?: string; bytes?: number }
  | { artifact_id: string }
  | { artifactId: string }
  | { id: string };

export function artifactPreview(artifact: ArtifactPreviewInput, opts?: { mediaType?: string; name?: string; id?: string }): ArtifactPreviewComponent {
  assertNoSecret(artifact, "ui.artifactPreview");
  let artifactId: string;
  if (typeof artifact === "string") artifactId = artifact;
  else if (typeof artifact === "object" && artifact !== null && "$artifact" in artifact) artifactId = (artifact as { $artifact: string }).$artifact;
  else if (typeof artifact === "object" && artifact !== null && "artifact_id" in artifact) artifactId = (artifact as { artifact_id: string }).artifact_id;
  else if (typeof artifact === "object" && artifact !== null && "artifactId" in artifact) artifactId = (artifact as { artifactId: string }).artifactId;
  else if (typeof artifact === "object" && artifact !== null && "id" in artifact) artifactId = (artifact as { id: string }).id;
  else throw invalid("ui builder: artifactPreview requires an artifact id or ref");
  const mediaType = optString(opts?.mediaType, "mediaType");
  const name = optString(opts?.name, "name");
  return withId({
    type: "ArtifactPreview",
    artifact_id: reqString(artifactId, "artifact_id"),
    ...(mediaType !== undefined ? { media_type: mediaType } : {}),
    ...(name !== undefined ? { name } : {}),
  } as ArtifactPreviewComponent, opts?.id);
}

export function costSummary(amountMinor: number, currency: string, opts?: { label?: string; id?: string }): CostSummaryComponent {
  assertNoSecret([amountMinor, currency], "ui.costSummary");
  if (!Number.isInteger(amountMinor) || amountMinor < 0 || amountMinor > Number.MAX_SAFE_INTEGER) {
    throw invalid("ui builder: costSummary amountMinor must be an integer in [0, MAX_SAFE_INTEGER]");
  }
  const cur = typeof currency === "string" ? currency.toUpperCase() : "";
  if (!/^[A-Z]{3}$/.test(cur)) throw invalid("ui builder: costSummary currency must be a 3-letter code");
  const label = optString(opts?.label, "label");
  return withId({ type: "CostSummary", amount_minor: amountMinor, currency: cur, ...(label !== undefined ? { label } : {}) } as CostSummaryComponent, opts?.id);
}

export function actionRow(actions: Array<{ id: string; label: string; style?: "primary" | "secondary" | "danger" }>, opts?: IdOpt): ActionRowComponent {
  assertNoSecret(actions, "ui.actionRow");
  if (!Array.isArray(actions) || actions.length === 0) throw invalid("ui builder: actionRow actions must be a non-empty array");
  const mapped = actions.map((a, i) => {
    if (typeof a !== "object" || a === null) throw invalid(`ui builder: actionRow actions[${i}] must be an object`);
    const style = a.style !== undefined ? reqEnum(a.style, ["primary", "secondary", "danger"], `actions[${i}].style`) : undefined;
    return { id: reqString(a.id, `actions[${i}].id`), label: reqString(a.label, `actions[${i}].label`), ...(style !== undefined ? { style } : {}) };
  });
  return withId({ type: "ActionRow", actions: mapped } as ActionRowComponent, opts?.id);
}

export function approvalCard(approvalId: string, prompt: string, opts?: { scopes?: string[]; id?: string }): ApprovalCardComponent {
  assertNoSecret([approvalId, prompt, opts?.scopes], "ui.approvalCard");
  let scopes: string[] | undefined;
  if (opts?.scopes !== undefined) {
    if (!Array.isArray(opts.scopes)) throw invalid("ui builder: approvalCard scopes must be an array");
    opts.scopes.forEach((s, i) => reqString(s, `scopes[${i}]`));
    scopes = [...opts.scopes];
  }
  return withId({
    type: "ApprovalCard",
    approval_id: reqString(approvalId, "approvalId"),
    prompt: reqString(prompt, "prompt"),
    ...(scopes !== undefined ? { scopes } : {}),
  } as ApprovalCardComponent, opts?.id);
}

export function inlineForm(formId: string, fields: Array<{ name: string; label: string; type: "text" | "number" | "boolean" | "textarea"; required?: boolean }>, opts?: IdOpt): InlineFormComponent {
  assertNoSecret([formId, fields], "ui.inlineForm");
  if (!Array.isArray(fields) || fields.length === 0) throw invalid("ui builder: inlineForm fields must be a non-empty array");
  const mapped = fields.map((f, i) => {
    if (typeof f !== "object" || f === null) throw invalid(`ui builder: inlineForm fields[${i}] must be an object`);
    return {
      name: reqString(f.name, `fields[${i}].name`),
      label: reqString(f.label, `fields[${i}].label`),
      type: reqEnum(f.type, ["text", "number", "boolean", "textarea"], `fields[${i}].type`),
      ...(f.required !== undefined ? { required: f.required === true } : {}),
    };
  });
  return withId({ type: "InlineForm", form_id: reqString(formId, "formId"), fields: mapped } as InlineFormComponent, opts?.id);
}

/**
 * Light schema-shape validation for a (possibly hand-built) component:
 * known type, required fields present, no fields outside the catalogue
 * variant (additionalProperties:false), enum fields in range. Throws
 * InvalidArgumentError. Secret scan is the caller's job (render does it).
 */
export function assertUiComponentShape(component: unknown): asserts component is UiComponent {
  if (typeof component !== "object" || component === null || Array.isArray(component)) {
    throw invalid("ui component must be an object");
  }
  const c = component as Record<string, unknown>;
  const type = c["type"];
  if (typeof type !== "string" || !(type in COMPONENT_FIELDS)) {
    throw invalid(`ui component type must be one of the catalogue types, got ${JSON.stringify(type)}`);
  }
  const allowed = COMPONENT_FIELDS[type as UiComponentType];
  for (const key of Object.keys(c)) {
    if (!allowed.includes(key)) throw invalid(`ui component ${type} has unknown field "${key}" (catalogue is closed)`);
  }
  for (const req of REQUIRED_FIELDS[type as UiComponentType]) {
    if (!(req in c) || c[req] === undefined) throw invalid(`ui component ${type} requires field "${req}"`);
  }
  if (c["id"] !== undefined && (typeof c["id"] !== "string" || c["id"] === "")) throw invalid("ui component id must be a non-empty string");
  const checkEnum = (field: string, allowedValues: readonly string[]): void => {
    if (c[field] !== undefined && (typeof c[field] !== "string" || !allowedValues.includes(c[field] as string))) {
      throw invalid(`ui component ${type} field "${field}" must be one of ${allowedValues.join("|")}`);
    }
  };
  if (type === "Callout") checkEnum("tone", ["info", "success", "warning", "error"]);
  if (type === "Chart") checkEnum("chart_type", ["bar", "line", "pie"]);
  if (type === "StatusBadge") checkEnum("tone", ["info", "success", "warning", "error", "neutral"]);
  if (type === "ProgressBar") {
    const v = c["value"];
    if (typeof v !== "number" || v < 0 || v > 100) throw invalid("ui component ProgressBar value must be in [0,100]");
  }
  if (type === "CostSummary") {
    if (!Number.isInteger(c["amount_minor"]) || (c["amount_minor"] as number) < 0) throw invalid("ui component CostSummary amount_minor must be a non-negative integer");
    if (typeof c["currency"] !== "string" || !/^[A-Z]{3}$/.test(c["currency"] as string)) throw invalid("ui component CostSummary currency must match ^[A-Z]{3}$");
  }
  const checkNonEmptyArray = (field: string): void => {
    const v = c[field];
    if (!Array.isArray(v) || v.length === 0) throw invalid(`ui component ${type} field "${field}" must be a non-empty array`);
  };
  if (type === "CitationList" || type === "KeyValueList") checkNonEmptyArray("items");
  if (type === "DataTable") checkNonEmptyArray("columns");
  if (type === "StepTimeline") checkNonEmptyArray("steps");
  if (type === "ActionRow") checkNonEmptyArray("actions");
  if (type === "InlineForm") checkNonEmptyArray("fields");
}
